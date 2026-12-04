// Service Worker から呼ばれ、ブラウザー内とネイティブの実行経路を選ぶ。訳す文章の分割とキャッシュは core/translator.js が管理する。

import { buildPrompt, maxTokensFor, STOP } from '../shared/prompt.js';
import { createPartialReporter } from '../shared/generation.js';
import { modelFileLock } from '../shared/models.js';
import { MSG, OFFSCREEN } from '../shared/messages.js';

export class TranslateError extends Error {}
export class NativeFallback extends Error {}
let native;
const browserWork = new Set();
const deletions = new Set();
const generations = new Set();
const controllers = new Map();
let closing;
let browserRelease;
let copyCount = 0;

export function configureNative(engine) { native = engine; }

async function releaseBrowser(signal) {
  signal.throwIfAborted();
  while (browserWork.size) {
    let abort;
    const aborted = new Promise((resolve) => {
      abort = resolve;
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([Promise.allSettled(browserWork), aborted]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
  await closeOffscreen();
}

export async function withBrowserReleased(signal, prepare) {
  const previous = browserRelease;
  const task = Promise.resolve(previous).then(async () => {
    await releaseBrowser(signal);
    return prepare();
  });
  const barrier = browserRelease = task.catch(() => {});
  try {
    return await task;
  } finally {
    if (browserRelease === barrier) browserRelease = undefined;
  }
}

export async function modelFiles() {
  return modelOperation({ type: MSG.MODEL_FILES });
}

export async function deleteModel(model) {
  const task = modelOperation({ type: MSG.MODEL_DELETE, model });
  deletions.add(task);
  try {
    return await task;
  } finally {
    deletions.delete(task);
  }
}

export const nativeModelFiles = {
  list: modelFiles,
  read(model, offset, size, signal) { return send({ type: MSG.MODEL_READ, model, offset, size }, signal); },
  async withCopy(model, signal, copy) {
    copyCount++;
    try {
      return await navigator.locks.request(modelFileLock(model), { mode: 'shared', signal }, copy);
    } finally {
      copyCount--;
    }
  },
};

async function trackBrowser(run) {
  while (browserRelease) await browserRelease;
  const task = run();
  browserWork.add(task);
  const remove = () => browserWork.delete(task);
  task.then(remove, remove);
  return task;
}

function modelOperation(message) {
  return trackBrowser(() => ensureOffscreen().then(() => send(message)));
}
/** 古くなって取り消したリクエスト。ページへは失敗ではなく「取り消し済み」と返す。 */
export class CancelledError extends Error {}

/**
 * 取り消したリクエストの番号。まとめ訳しの訳し直しなど、後に続くリクエストも送らない。
 * 番号はページを読み込むたびに1から振り直すので、そのリクエストを訳し終えたら forget で消す（Service Workerの main.js）。
 * 消さずにいると、同じタブで次に開いたページの同じ番号のリクエストまで即座に取り消され、画面の上の段落が訳されずに残っていた（2026-11-12、0.8.5 まで）。
 */
const cancelled = new Set();

/** 訳し終えたリクエストの取り消しの記憶を消す。 */
export function forget(requestId) {
  cancelled.delete(requestId);
}

function throwIfCancelled(requestId) {
  if (cancelled.has(requestId)) throw new CancelledError();
}

let creating = null;

/** Offscreen Documentを、まだ無ければ作る（拡張機能につき1つ）。 */
async function ensureOffscreen() {
  await closing;
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen
    .createDocument({ url: 'offscreen/offscreen.html', reasons: ['WORKERS'], justification: 'ブラウザー内の翻訳モデル（WebGPU/WASM）を読み込んだまま保持して訳すため' })
    .finally(() => (creating = null));
  await creating;
}

/**
 * Offscreen Documentへリクエストを送る。作った直後はスクリプトがまだ読み込み中で受け付けないので、
 * 受け付けるまで0.1秒おきに送り直す（最大5秒）。2026-11-09、作った直後に同時に送った4本のうち3本が届かず失敗した。
 */
async function send(message, signal) {
  for (let i = 0; i < 50; i++) {
    signal?.throwIfAborted();
    if (message.type === MSG.COMPLETE) throwIfCancelled(message.requestId);
    try {
      const r = await chrome.runtime.sendMessage({ target: OFFSCREEN, ...message });
      if (r !== undefined) return r;
    } catch (e) {
      if (!/Receiving end does not exist|message port closed/i.test(e?.message ?? '')) throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

/**
 * 生成の途中を受け取るリクエスト（テキスト翻訳の逐次表示）。番号 → { onPartial, onTokens, tokens }。
 * Offscreen Documentは stream のリクエストの途中を0.1秒おきに送ってくる（offscreen.js）。Service Workerの main.js が streamPartial へ渡す。
 */
const streams = new Map();
let streamSeq = 0;
const previews = new Map();

/** 生成する行の順を、キャッシュにあった行も含むバッチの行番号に戻す。 */
export function previewRows({ text, pageRows }) {
  const lines = text.split('\n');
  return lines.slice(0, pageRows.length).map((text, k) => ({ i: pageRows[k], text, complete: k < lines.length - 1 }));
}

/** Offscreen Documentから届いた途中経過が、生成の途中を受け取るリクエストのものなら渡して true を返す。 */
export function streamPartial(message) {
  if (message.generationId && !generations.has(message.generationId)) return true;
  if (message.previewId != null) {
    const onPreview = previews.get(message.previewId);
    if (onPreview && !cancelled.has(message.requestId)) onPreview(previewRows(message));
    return true;
  }
  const s = streams.get(message.generationId ?? message.requestId);
  if (!s) return false;
  if (message.tokens > s.tokens) {
    s.onTokens?.(message.tokens - s.tokens);
    s.tokens = message.tokens;
  }
  s.onPartial?.(message.text);
  return true;
}

/**
 * 1回の生成。pageBatch はページ・PDFの翻訳に使い、Offscreen Documentでスロットを1本空ける。
 * text の行数を lines として渡し、まとめ訳しで送った行数より多く出し始めたらOffscreen Documentが打ち切る。
 * onPartial(訳文の途中)・onTokens(増えたトークン数) を渡すと、生成の途中を受け取る（ページの翻訳の requestId とは併用しない）。
 */
export async function complete(text, options) {
  const generationId = options.operation ? crypto.randomUUID() : undefined;
  if (generationId) generations.add(generationId);
  try {
    return await completeStream(text, { ...options, generationId });
  } finally {
    generations.delete(generationId);
  }
}

async function completeStream(text, options) {
  // PDFでは、取り消し用のバッチ番号とは別に生成ごとの番号を持つ。訳し直しの開始後に古い途中経過を受け取らない。
  if (options.onPreview && options.pageRows) {
    const previewId = `${options.requestId}:${++streamSeq}`;
    previews.set(previewId, options.onPreview);
    try {
      return await completeOnce(text, { ...options, previewId });
    } finally {
      previews.delete(previewId);
    }
  }
  const streamId = (options.generationId || !options.requestId) && (options.onPartial || options.onTokens)
    ? options.generationId ?? `stream:${++streamSeq}` : null;
  if (!streamId) return completeOnce(text, options);
  const s = { onPartial: options.onPartial, onTokens: options.onTokens, tokens: 0 };
  streams.set(streamId, s);
  try {
    const r = await completeOnce(text, { ...options, requestId: options.requestId ?? streamId, stream: true });
    if (r.tokens > s.tokens) options.onTokens?.(r.tokens - s.tokens); // 最後の途中経過より後の分
    return r;
  } finally {
    streams.delete(streamId);
  }
}

async function completeOnce(text, options) {
  throwIfCancelled(options.requestId);
  const message = {
    type: MSG.COMPLETE,
    operation: options.operation,
    generationId: options.generationId,
    requestId: options.requestId,
    debugLog: options.debugLog,
    model: options.model,
    device: options.device,
    threads: options.threads,
    parallel: options.parallel,
    ubatch: options.ubatch,
    prompt: buildPrompt(text, options),
    maxTokens: maxTokensFor(text),
    lines: text.split('\n').length,
    pageBatch: !!options.pageBatch,
    sourceChars: text.length, // 訳文が原文よりずっと長くなるまでは、繰り返しで打ち切らない
    pageRows: options.pageRows, // 生成する行 → キャッシュにあった行も含むページ側の行
    previewId: options.previewId,
    stream: !!options.stream, // 行の区切りを待たず、0.1秒おきに途中を知らせてもらう（テキスト翻訳）
    noCache: !!options.noCache, // 速さの調整だけ：前のリクエストの読み込み済み原文を使わせない（background/tune.js）
    stop: STOP,
  };
  let r;
  if (native && options.nativeHelper && options.device !== 'cpu' && !options.noCache && options.operation?.attempt === 1 && await native.available()) {
    throwIfCancelled(options.requestId);
    const controller = new AbortController();
    if (!controllers.has(options.requestId)) controllers.set(options.requestId, new Set());
    const group = controllers.get(options.requestId);
    group.add(controller);
    try {
      r = await native.complete({ ...options, ...message }, controller.signal, createPartialReporter(message, streamPartial));
    } catch (e) {
      throwIfCancelled(options.requestId);
      if (controller.signal.aborted) throw new CancelledError();
      const reason = native.reason(e);
      options.onFallback?.(reason);
      throw new NativeFallback(reason);
    } finally {
      group.delete(controller);
      if (!group.size) controllers.delete(options.requestId);
    }
  } else {
    r = await trackBrowser(() => {
      throwIfCancelled(options.requestId);
      return ensureOffscreen().then(() => send(message));
    });
  }
  throwIfCancelled(options.requestId);
  if (r?.cancelled) throw new CancelledError();
  if (!r?.ok) throw new TranslateError(`翻訳に失敗しました：${r?.error ?? '返事がありません'}`);
  return r;
}

/** リクエストを取り消す。生成中ならOffscreen Document側で止める。 */
export async function cancel(requestId) {
  cancelled.add(requestId);
  for (const controller of controllers.get(requestId) ?? []) controller.abort();
  if (cancelled.size > 500) cancelled.delete(cancelled.values().next().value);
  if (await chrome.offscreen.hasDocument()) await send({ type: MSG.MODEL_CANCEL, requestId });
}

/** モデルの状態。Offscreen Documentが無ければ何も読み込んでいない。 */
export async function status() {
  if (!(await chrome.offscreen.hasDocument())) return { loaded: null };
  return (await send({ type: MSG.MODEL_STATUS })) ?? { loaded: null };
}

/** 使う GPU を確かめる（offscreen.js の checkGpu）。Offscreen Documentが無ければ作る（モデルは読み込まない）。 */
export async function checkGpu() {
  return (await modelOperation({ type: MSG.MODEL_GPU_CHECK })) ?? { ok: false, error: '返事がありません' };
}

/** モデルを解放する。Offscreen Documentごと閉じるので、WASM・WebGPU のメモリーもすべて返る。 */
export function browserBusy() { return browserWork.size > 0 || copyCount > 0; }

async function closeOffscreen() {
  closing ??= (async () => {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  })().finally(() => (closing = null));
  await closing;
}

export async function unload({ onlyBrowser = false, immediate = false } = {}) {
  if (!onlyBrowser) native?.close();
  if (immediate) {
    while (deletions.size) await Promise.allSettled(deletions);
    await closeOffscreen();
  } else if (!browserBusy()) {
    await closeOffscreen();
  }
}
