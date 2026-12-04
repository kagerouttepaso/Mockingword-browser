// 拡張機能のOffscreen Document。ブラウザーの中で PLaMo を動かす（wllama＝llama.cpp の WASM 版）。
// Service Worker（core/engine.js）から { target: 'offscreen' } のリクエストを受けて訳す。モデルは一度読み込んだら、このページが閉じるまで保持する。
// メモリーを空けるときは、Service Workerがこのページごと閉じる（未使用が続いたとき・「モデルを解放」）。設計は docs/03_翻訳コア.md。
import { LogLevel, Wllama } from '../vendor/wllama/index.js';
import { runaway } from '../shared/text.js';
import { LOG_SOURCE, MSG, OFFSCREEN } from '../shared/messages.js';
import { LOCAL_DEFAULTS } from '../shared/settings.js';
import { adapterLabel, chosenAdapter, gpuView, isEngineCrash, parseGpuReport, reportSummary } from './gpu.js';
import { createSlots } from '../shared/slots.js';
import { MODELS, modelFileLock } from '../shared/models.js';
import { modelFiles } from './model-files.js';
import { createPartialReporter } from '../shared/generation.js';

/** 推論エンジン（wllama の WASM）。 */
const WASM_URL = chrome.runtime.getURL('vendor/wllama/wasm/wllama.wasm');

/** 1スロット（同時に訳す1本）あたりの文脈の長さ（トークン）。 */
const cache = new Wllama({ default: WASM_URL }).cacheManager;
const files = modelFiles(cache);

const CTX_PER_SLOT = 4096;

// ---------------- モデルの読み込み ----------------

/** 今読み込んでいるモデル。{ key, name, device, threads, parallel, ubatch, adapter, gpu, gpuAt, fallback, native, wllama, ready: Promise }。gpu は GPU で読み込んだときの推論エンジンの報告 */
let current = null;

/**
 * GPU の計算が止まった記録。{ reason, error }。自動のモードは、このOffscreen Documentが閉じるまで GPU を使わない
 * （同じ GPU で読み込み直しても同じ所で止まるため）。閉じると（未使用が続いたとき・「モデルを解放」）消え、次は GPU を試す。
 */
let gpuFailure = null;

/** 推論エンジンのログのうち、調査用のログに添える警告・エラーの行数。 */
const NATIVE_LINES = 20;

/**
 * 推論エンジンのログの受け取り口。GPU の報告（./gpu.js）と、警告・エラーの最後の数行だけを残す。
 * GPU の選択・検算の結果も、計算が止まったときの理由も、ここで受け取ったものしか使わない。
 */
function nativeLog() {
  const native = { report: null, lines: [], crashed: false };
  const keep = (level) => (...args) => {
    const line = args.map(String).join(' ');
    const report = parseGpuReport(line);
    if (report) {
      native.report = report;
      return;
    }
    if (level === 'debug') return;
    if (line.includes('Stack trace (abort)')) native.crashed = true; // wllama が WASM の停止を知らせる行
    native.lines.push(line.slice(0, 300));
    if (native.lines.length > NATIVE_LINES) native.lines.shift();
  };
  native.logger = { debug: keep('debug'), log: keep('log'), info: keep('log'), warn: keep('warn'), error: keep('error') };
  return native;
}

/** CPU のスレッド数。0（自動）なら論理コア数の半分（wllama の既定と同じ。残りを画面の処理に空ける）。 */
function threadsFor(requested) {
  const cores = navigator.hardwareConcurrency || 1;
  return requested > 0 ? Math.min(requested, cores) : Math.max(1, Math.floor(cores / 2));
}

/**
 * slots：同時に計算できる同時実行数（ページの同時送信数＋1。1本を選択範囲・テキスト翻訳に空ける）。
 * ubatch：原文の読み込みで GPU へ一度に渡すトークン数。n_batch はそれ以上にする必要がある。
 */
async function load(name, device, threads, slots, ubatch) {
  const native = nativeLog();
  const wllama = new Wllama({ default: WASM_URL }, { logger: native.logger, cacheManager: cache });
  let lastReport = 0;
  try {
    await navigator.locks.request(modelFileLock(name), () => loadInto(wllama, name, device, threads, slots, ubatch, (now) => {
      if (now - lastReport < 500) return false;
      lastReport = now;
      return true;
    }));
  } catch (e) {
    // 読み込みに失敗した分の GPU メモリーを空けてから、呼び出し元が同時実行数を下げて試し直す。
    await wllama.exit().catch(() => {});
    e.native = native;
    throw e;
  }
  return { wllama, native };
}

async function loadInto(wllama, name, device, threads, slots, ubatch, due) {
  await wllama.loadModelFromUrl(MODELS[name].url, {
    useCache: true,
    // GPU の報告は推論エンジンの起動時に出るので、この値に関わらず届く。読み込み後は警告・エラーだけを受け取る。
    log_level: LogLevel.WARN,
    n_gpu_layers: device === 'gpu' ? 99 : 0, // 0 にすると WebGPU を使わず CPU（WASM）で動く
    n_threads: threads,
    n_ctx: CTX_PER_SLOT * slots,
    n_batch: Math.max(2048, ubatch),
    n_ubatch: ubatch,
    n_parallel: slots,
    // PLaMo 3 の SWA（窓2048）の層の KV を、窓の大きさに切り詰めず全長で持つ。見える範囲は変わらない（1回のリクエストは窓に収まる）が、
    // 原文の読み込みが速くなる。sakutto（同じ PLaMo＋wllama の拡張機能）の知見で、この検証環境A（RTX 4060）でも
    // 8バッチが2.65→2.35秒、最初の1バッチが1.07→0.94秒になった（2026-11-09、2巡とも同じ傾向）。
    swa_full: true,
    progressCallback: ({ loaded, total }) => {
      if (!due(Date.now()) && loaded < total) return;
      chrome.runtime.sendMessage({ type: MSG.MODEL_PROGRESS, model: name, loaded, total: total || MODELS[name].size }).catch(() => {});
    },
  });
}

/** GPU で試す同時実行数の順。指定の同時実行数から4本・1本へ下げる（指定より多くはしない）。 */
function degradeSteps(parallel) {
  return [...new Set([parallel, 4, 1])].filter((n) => n <= parallel);
}

/** モデルの切り替え・異常終了で、空き待ちのリクエストに終了を知らせる。 */
function retire(entry, error) {
  entry.retired ??= error;
  entry.slotPool?.close(entry.retired);
}

/** 指定のモデル・動作モードで読み込んだものを返す。違うものを読み込んでいたら、空けてから読み込み直す。 */
async function ensure(message) {
  const { model, device = LOCAL_DEFAULTS.device, threads = LOCAL_DEFAULTS.threads, parallel = LOCAL_DEFAULTS.parallel, ubatch = LOCAL_DEFAULTS.ubatch } = message;
  const key = `${model}|${device}|${threads}|${parallel}|${ubatch}`;
  if (current?.key === key && !current.retired) {
    const same = current;
    return same.ready.then(() => same);
  }
  const previous = current;
  const entry = { key, name: model, device: null, threads: null, parallel, ubatch, adapter: null, gpu: null, gpuAt: null, fallback: null, native: null, wllama: null, ready: null };
  current = entry;
  entry.ready = (async () => {
    // 別のモデル・設定に切り替えるときは、メモリー（2Bで約2GB）を空けてから読み込む。
    if (previous) {
      retire(previous, new Error('翻訳モデルの設定が切り替わりました。'));
      await previous.ready.catch(() => {}).then(() => previous.exiting ?? previous.wllama?.exit()).catch(() => {});
    }
    // どの GPU を使うか・使えるかは推論エンジンが決めて報告する（./gpu.js）。ここでは GPU を求めない。
    const useGpu = device === 'gpu' || (device === 'auto' && !gpuFailure);
    entry.threads = threadsFor(threads);
    let error = null;
    if (useGpu) {
      // GPU で読み込めないとき（内蔵GPUのメモリー不足など）は、すぐ CPU へ落とさず同時実行数を下げて試す。
      // GPU の4本・1本でも CPU より約2〜7倍速い（docs/03「動作モード」）。sakutto の段階的な降格と同じ考え方（docs/09 S4）。
      for (const n of degradeSteps(parallel)) {
        try {
          const loaded = await load(model, 'gpu', entry.threads, n + 1, ubatch);
          const report = loaded.native.report;
          trace(message, 'GPU', { ...reportSummary(report), parallel: n, native: loaded.native.lines.slice(-8) });
          entry.wllama = loaded.wllama;
          entry.native = loaded.native;
          entry.gpu = report;
          entry.gpuAt = Date.now();
          entry.slots = n + 1;
          if (report && !report.ready) {
            // 推論エンジンが GPU を使えないと判断した（検算の不一致・shader-f16 なし・デバイスを取れない）。
            // モデルは CPU に載っており、同時実行数も CPU と同じなので、自動ならこのまま CPU として使う。
            if (device !== 'auto') {
              await loaded.wllama.exit().catch(() => {});
              entry.wllama = null;
              error = new Error(`GPU を使えません（${report.error ?? '理由不明'}）。動作モードを自動か CPU にしてください。`);
              break;
            }
            entry.device = 'cpu';
            entry.fallback = `GPU を使えないため（${report.error ?? '理由不明'}）`;
            break;
          }
          entry.device = 'gpu';
          entry.adapter = adapterLabel(chosenAdapter(report));
          if (n !== parallel) console.warn(`[Mockingword] GPUで同時${parallel}本を読み込めないため、${n}本で読み込みました`, error);
          break;
        } catch (e) {
          trace(message, 'GPU読み込み失敗', { ...reportSummary(e.native?.report), parallel: n, error: e?.message ?? String(e), native: e.native?.lines.slice(-8) ?? [] });
          entry.gpu = e.native?.report ?? entry.gpu;
          entry.gpuAt = Date.now();
          error = e;
        }
      }
    }
    if (!entry.wllama) {
      // GPU を明示した設定なら CPU へは落とさない。自動なら CPU で読み込み直す（WebGPU の不具合に備える）。
      if (useGpu && device !== 'auto') throw error;
      if (useGpu) console.warn('[Mockingword] GPUで読み込めないためCPUで読み込みます', error);
      const loaded = await load(model, 'cpu', entry.threads, parallel + 1, ubatch);
      entry.wllama = loaded.wllama;
      entry.native = loaded.native;
      entry.device = 'cpu';
      entry.slots = parallel + 1;
      entry.fallback = device !== 'auto' ? null : gpuFailure?.reason ?? (useGpu ? 'GPU で読み込めないため' : null);
    }
  })();
  entry.ready.catch(() => {
    if (current === entry) current = null; // 失敗したら次のリクエストで読み込み直す
  });
  await entry.ready;
  return entry;
}

/** 読み込みの状態。読み込みの途中なら loading。 */
async function status() {
  const entry = current;
  if (!entry || entry.retired) return { ok: true, loaded: null };
  const done = await Promise.race([entry.ready.then(() => true, () => false), new Promise((r) => setTimeout(() => r(null), 0))]);
  if (done === null) return { ok: true, loaded: null, loading: entry.name };
  if (!done || entry.retired || !entry.wllama) return { ok: true, loaded: null };
  return {
    ok: true,
    loaded: entry.name,
    device: entry.device,
    threads: entry.device === 'cpu' ? (entry.wllama.isMultithread() ? entry.threads : 1) : null,
    adapter: entry.adapter,
    gpu: entry.gpu ? { ...gpuView(entry.gpu), at: entry.gpuAt, source: 'loaded', crashed: gpuFailure?.reason ?? null } : null,
    fallback: entry.fallback, // 自動のモードで CPU になった理由（GPU を使えない・計算が止まった）。無ければ null
    parallel: entry.slots - 1, // GPU で同時実行数を下げて読み込んだときは、実際に読み込めた同時実行数
    ubatch: entry.ubatch,
  };
}

/**
 * 使う GPU を確かめる（設定画面を開いたとき・「確かめ直す」）。
 * モデルを読み込み済みなら、読み込んだときの報告を返す（そのモデルが実際に使っている GPU）。
 * 読み込んでいなければ、モデルなしで推論エンジンを起動して報告を受け取る（wllama の probeBackend。数秒で、何も取得しない）。
 * どちらも推論エンジンの同じ起動の処理の報告で、拡張機能は GPU を自分で求めない。
 */
async function checkGpu() {
  const entry = current;
  if (entry) await entry.ready.catch(() => {});
  if (current === entry && entry?.gpu) {
    return { ok: true, ...gpuView(entry.gpu), at: entry.gpuAt, source: 'loaded', crashed: gpuFailure?.reason ?? null, native: entry.native?.lines.slice(-8) ?? [] };
  }
  const native = nativeLog();
  const wllama = new Wllama({ default: WASM_URL }, { logger: native.logger });
  try {
    await wllama.probeBackend();
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e), ...gpuView(native.report), at: Date.now(), source: 'probe', native: native.lines.slice(-8) };
  }
  return { ok: true, ...gpuView(native.report), at: Date.now(), source: 'probe', crashed: gpuFailure?.reason ?? null, report: reportSummary(native.report), native: native.lines.slice(-8) };
}

// ---------------- 生成 ----------------

/** 生成中のリクエスト。番号 → 中止の仕掛け。Service Workerからの取り消しで止める。 */
const running = new Map();
const attempts = new Map();
const active = new Set();
let deletion = Promise.resolve();

function translate(message) {
  const key = message.generationId;
  if (key && attempts.has(key)) return attempts.get(key);
  const result = complete(message);
  active.add(result);
  if (key) attempts.set(key, result);
  const clean = () => { active.delete(result); attempts.delete(key); };
  result.then(clean, clean);
  return result;
}

function deleteModel(name) {
  const pending = [...active];
  const result = deletion.then(async () => {
    await Promise.allSettled(pending);
    return navigator.locks.request(modelFileLock(name), async () => {
      if (current?.name === name) {
        await (current.exiting ?? current.wllama?.exit());
        current = null;
      }
      return files.remove(name);
    });
  });
  deletion = result.catch(() => {});
  return result;
}

/** 調査用のログをService Workerへ送る（設定の「調査用のログ」がオンのときだけ）。 */
function trace(message, event, data) {
  if (message.debugLog) chrome.runtime.sendMessage({ type: MSG.LOG, source: LOG_SOURCE.model, event, data }).catch(() => {});
}

/**
 * 1回の生成。少しずつ受け取り、止まらなくなったら（shared/text.js の runaway）打ち切って、繰り返した部分を捨てる。
 * 取り消されたら { ok:false, cancelled:true }。打ち切りも取り消しも、wllama の中止ですぐに計算が止まる。
 */
async function complete(message) {
  const controller = new AbortController();
  const key = message.requestId ?? Symbol();
  if (!running.has(key)) running.set(key, new Set());
  running.get(key).add(controller);
  try {
    await deletion;
    if (controller.signal.aborted) return { ok: false, cancelled: true };
    return await generate(message, controller);
  } catch (e) {
    // GPU の計算が止まったら、自動のモードでは CPU で読み込み直して1回だけ訳し直す（ensure が gpuFailure を見て CPU を選ぶ）。
    if (e?.gpuCrash && (message.device ?? LOCAL_DEFAULTS.device) === 'auto' && !controller.signal.aborted) return await generate(message, controller);
    throw e;
  } finally {
    running.get(key)?.delete(controller);
    if (running.get(key)?.size === 0) running.delete(key);
  }
}

/**
 * GPU で計算中に推論エンジンが止まったとき（WASM ごと止まり、そのモデルは使えない）。原因を調査用のログに残し、
 * 読み込み直せるように今のモデルを外す。返すエラーは gpuCrash の印を持ち、complete が自動のモードなら CPU で訳し直す。
 */
function gpuCrashed(entry, error, message) {
  if (!gpuFailure) {
    gpuFailure = { reason: `GPU（${entry.adapter ?? '名前不明'}）の計算が止まったため`, error: error?.message ?? String(error) };
    trace(message, 'GPU失敗', { adapter: entry.adapter, error: gpuFailure.error, native: entry.native?.lines.slice(-8) ?? [] });
    console.warn('[Mockingword] GPUの計算が止まりました', gpuFailure.error, entry.native?.lines ?? []);
  }
  const e = new Error(`GPU の計算が止まりました（${entry.adapter ?? '名前不明'}）。動作モードを自動か CPU にしてください。`);
  e.gpuCrash = true;
  retire(entry, e);
  if (!entry.exiting) entry.exiting = entry.wllama?.exit().catch(() => {});
  return e;
}

async function generate(message, controller) {
  const t0 = performance.now();
  const entry = await ensure(message);
  if (controller.signal.aborted) return { ok: false, cancelled: true };
  if (entry.retired) throw entry.retired;
  const wllama = entry.wllama;
  const loaded = performance.now();
  let text = '';
  let keep = 0;
  let usage = null;
  let first = 0;
  let pieces = 0;
  const partial = createPartialReporter(message, (update) => {
    chrome.runtime.sendMessage({ type: MSG.PARTIAL, ...update }).catch(() => {});
  });
  // 先行送信した分や、同時実行数を下げて読み込んだときの超過分はここで空きを待つ。
  entry.slotPool ??= createSlots(entry.slots);
  const release = await entry.slotPool.acquire(message.pageBatch, controller.signal);
  if (!release) return { ok: false, cancelled: true };
  const acquired = performance.now();
  try {
    if (controller.signal.aborted) throw new Error('取り消し済み');
    if (entry.retired) throw entry.retired;
    await wllama.createCompletion({
      // この経路は温度0固定の翻訳だけ。token-only は自前ビルドの sampling パッチが受け持つ。
      backend_sampling: true,
      backend_sampling_token_only: true,
      samplers: ['temperature'],
      // 速さの調整は同じ文章を繰り返し訳すので、キャッシュ（読み込み済みの原文）を使うと原文の読み込みが省かれ、実際のページより速く出る。
      // 調整のときだけ切る。ページの翻訳は毎回違う文なので、既定（キャッシュあり）のまま。
      ...(message.noCache ? { cache_prompt: false } : {}),
      prompt: message.prompt,
      max_tokens: message.maxTokens,
      temperature: 0,
      stop: message.stop,
      stream: true,
      abortSignal: controller.signal,
      onData: (chunk) => {
        first ||= performance.now();
        pieces++;
        text += chunk.choices?.[0]?.text ?? chunk.content ?? '';
        usage = chunk.usage ?? usage;
        if (!keep && (keep = runaway(text, message.lines, message.sourceChars))) controller.abort();
        else partial(text, pieces);
      },
    });
  } catch (e) {
    if (!keep && !controller.signal.aborted) {
      if (entry.device === 'gpu' && (entry.native?.crashed || isEngineCrash(e))) throw gpuCrashed(entry, e, message);
      throw e;
    }
  } finally {
    release();
  }
  const data = {
    requestId: message.requestId,
    // 読み込み待ち・最初の1字までの待ち（ほかのリクエストの順番待ちを含む）・生成の時間（ミリ秒）
    // 時間軸に並べるための開始時刻（エポックからのミリ秒）と、スロットの空き待ち
    startAt: Math.round(performance.timeOrigin + t0),
    waitMs: Math.round(acquired - loaded),
    promptTokens: usage?.prompt_tokens,
    loadMs: Math.round(loaded - t0),
    firstMs: first ? Math.round(first - loaded) : null,
    genMs: Math.round(performance.now() - (first || loaded)),
    chars: text.length,
    tokens: usage?.completion_tokens,
    cut: !!keep,
    cancelled: controller.signal.aborted && !keep,
  };
  trace(message, data.cancelled ? '取り消し' : '生成', data);
  if (data.cancelled) return { ok: false, cancelled: true };
  if (keep) {
    // 拡張機能のエラーの一覧に出さないよう info にする（調査用のログには cut として残る）。
    console.info('[Mockingword] 繰り返しが止まらないので打ち切りました', text.slice(-200));
    text = text.slice(0, keep);
  }
  // tokens・genMs は速さの調整（background/tune.js）が、tokens・loadMs はページのバーの速さが使う。
  return { ok: true, text: text.trim(), cut: !!keep, tokens: data.tokens ?? null, genMs: data.genMs, loadMs: data.loadMs };
}

// ---------------- Service Workerからのリクエスト ----------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // ページ側からService Workerへのリクエストもここに届くので、自分宛て以外は返事をしない。
  if (message?.target !== OFFSCREEN) return false;
  const handle = async () => {
    switch (message.type) {
      case MSG.COMPLETE:
        return translate(message);
      case MSG.MODEL_FILES:
        return files.list();
      case MSG.MODEL_DELETE:
        return deleteModel(message.model);
      case MSG.MODEL_READ:
        return files.read(message.model, message.offset, message.size);
      case MSG.MODEL_STATUS:
        return status();
      case MSG.MODEL_GPU_CHECK:
        return checkGpu();
      case MSG.MODEL_CANCEL:
        for (const c of running.get(message.requestId) ?? []) c.abort();
        return { ok: true };
    }
    return { ok: false, error: '不明な依頼です。' };
  };
  handle().then(sendResponse, (e) => sendResponse({ ok: false, error: e?.message ?? String(e) }));
  return true;
});
