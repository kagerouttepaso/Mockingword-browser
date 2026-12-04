// Native Messaging v1 の翻訳とモデル準備。ポート・権限・再接続は Service Worker が管理する。
import { MODEL_CHUNK_SIZE, MODELS } from '../shared/models.js';
import { createSlots } from '../shared/slots.js';
import { runaway } from '../shared/text.js';

const encoder = new TextEncoder();
const COPY_MS = 20 * 60_000;
const MODEL_TIMEOUT = { silence: 35_000, total: COPY_MS + 5000 };

export class NativeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function frameFits(frame) {
  return encoder.encode(JSON.stringify(frame)).byteLength < 1_000_000;
}

export function parseHello(data) {
  if (data?.v !== 1 || typeof data.helperVersion !== 'string' || !data.helperVersion
      || !Number.isInteger(data.maxParallel) || data.maxParallel < 1 || data.maxParallel > 16
      || (data.capabilities !== undefined && (!Array.isArray(data.capabilities)
          || data.capabilities.some((capability) => typeof capability !== 'string')))) {
    throw new NativeError('invalid_hello');
  }
  return { ...data, capabilities: new Set(data.capabilities) };
}

function progressFor(model, report) {
  let loaded = -1;
  let downloading = false;
  return (type, data) => {
    if (type !== 'progress' || !Number.isSafeInteger(data.loaded) || data.loaded < 0
        || data.loaded > model.size || data.total !== model.size
        || ![undefined, 'verify', 'download'].includes(data.stage)) return false;
    if (downloading && data.stage !== 'download') return null;
    if (!downloading && data.stage === 'download') {
      downloading = true;
      loaded = -1;
    }
    if (data.loaded <= loaded) return null;
    loaded = data.loaded;
    report(data);
    return true;
  };
}

function requireReady(result) {
  if (result.state !== 'ready') throw new NativeError('invalid_response');
}

export async function copyModel(request, model, read, report, signal) {
  const deadline = performance.now() + COPY_MS;
  const transfer = AbortSignal.any([signal, AbortSignal.timeout(COPY_MS)]);
  const send = (type, data, onProgress) => request(type, data, {
    signal: transfer, onProgress, silence: 35_000, total: Math.max(0, deadline - performance.now()),
  });
  const begin = await send('model.upload.begin', { model }, progressFor(model, report));
  if (begin.state === 'ready') return;
  const { uploadId } = begin;
  if (begin.state !== 'uploading' || typeof uploadId !== 'string' || !uploadId || begin.nextOffset !== 0) throw new NativeError('invalid_response');
  try {
    for (let offset = 0; offset < model.size;) {
      transfer.throwIfAborted();
      const size = Math.min(MODEL_CHUNK_SIZE, model.size - offset);
      const reading = AbortSignal.any([transfer, AbortSignal.timeout(35_000)]);
      const chunk = await waitFor(read(model.name, offset, size, reading), reading);
      transfer.throwIfAborted();
      if (!chunk?.ok || typeof chunk.bytes !== 'string' || chunk.bytes.length !== Math.ceil(size / 3) * 4) {
        throw new NativeError('model_unavailable');
      }
      const { nextOffset } = await send('model.upload.chunk', { uploadId, offset, bytes: chunk.bytes });
      if (nextOffset !== offset + size) throw new NativeError('invalid_response');
      offset = nextOffset;
      report({ stage: 'upload', loaded: offset, total: model.size });
    }
    requireReady(await send('model.upload.end', { uploadId }));
  } catch (e) {
    request('model.upload.abort', { uploadId }).catch(() => {});
    throw e;
  }
}

async function ensureModel(connection, model, files, report, signal) {
  const { request } = connection;
  const ensure = (source) => request('model.ensure', { model, source },
    { ...MODEL_TIMEOUT, signal, onProgress: progressFor(model, report) });
  const result = await ensure('opfs');
  if (result.state === 'ready') return;
  if (result.state !== 'uploadRequired') throw new NativeError('invalid_response');
  try {
    const copied = await files.withCopy(model.name, signal, async () => {
      if (!(await files.list()).models?.some((file) => file.name === model.name && file.complete)) return false;
      await copyModel(request, model, files.read, report, signal);
      return true;
    });
    if (copied) return;
  } catch (e) {
    if (signal.aborted || !['model_unavailable', 'hash_mismatch'].includes(e.code)) throw e;
  }
  requireReady(await ensure('download'));
}

function completionParams(options, runtimeId) {
  return {
    runtimeId, prompt: options.prompt, maxTokens: options.maxTokens, temperature: 0,
    stop: options.stop, cachePrompt: !options.noCache,
  };
}

export function createNativeEngine({ connect, files, withBrowserReleased, report, prepared }) {
  const runtimes = new WeakMap();
  let preparation = Promise.resolve();

  async function runtime(connection, options, signal) {
    const parallel = Math.min(options.parallel, connection.hello.maxParallel);
    const key = JSON.stringify([options.model, parallel, options.ubatch]);
    let entry = runtimes.get(connection);
    if (entry?.key !== key || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const replaced = new NativeError('runtime_changed');
      if (entry?.ready) entry.slots.close(replaced);
      else entry?.controller.abort(replaced);
      entry = { key, controller, users: 0, ready: false };
      const current = entry;
      const preparing = AbortSignal.any([controller.signal, connection.signal]);
      const job = preparation.then(async () => {
        preparing.throwIfAborted();
        const model = Object.hasOwn(MODELS, options.model) ? MODELS[options.model] : null;
        if (!model) throw new NativeError('model_unavailable');
        const notify = (progress) => report({ model: model.name, ...progress });
        await ensureModel(connection, model, files, notify, preparing);
        const data = await withBrowserReleased(preparing, () => {
          preparing.throwIfAborted();
          return connection.request('runtime.prepare', { sha256: model.sha256, parallel, ubatch: options.ubatch },
            { signal: preparing, total: 125_000, silence: 125_000 });
        });
        if (typeof data.runtimeId !== 'string' || !data.runtimeId || data.parallel !== parallel
            || !Number.isFinite(data.loadMs) || data.loadMs < 0
            || (data.gpuName !== undefined && typeof data.gpuName !== 'string')) {
          const error = new NativeError('invalid_response');
          connection.close(error);
          throw error;
        }
        current.slots = createSlots(parallel + 1);
        current.ready = true;
        prepared({ ...data, model: model.name, ubatch: options.ubatch });
        return { runtimeId: data.runtimeId, slots: current.slots };
      });
      current.job = job;
      preparation = job.catch(() => {});
      job.catch(() => {
        if (runtimes.get(connection) === current) runtimes.delete(connection);
      });
      runtimes.set(connection, current);
    }
    const waitStarted = entry.ready ? null : performance.now();
    entry.users++;
    try {
      const loaded = await waitFor(entry.job, signal);
      return { ...loaded, loadMs: waitStarted === null ? 0 : Math.round(performance.now() - waitStarted) };
    } finally {
      if (--entry.users === 0 && !entry.ready) entry.controller.abort();
    }
  }

  return async function completeNative(options, signal, partial) {
    signal.throwIfAborted();
    const connection = await waitFor(connect(), signal);
    for (const capability of options.requiredCapabilities ?? []) {
      if (!connection.hello.capabilities.has(capability)) throw new NativeError('capability_missing');
    }
    signal = AbortSignal.any([signal, connection.signal]);
    if (!frameFits({ v: 1, id: 1, type: 'complete', data: completionParams(options, '') })) {
      throw new NativeError('frame_limit');
    }
    const { runtimeId, slots, loadMs } = await runtime(connection, options, signal);
    const release = await slots.acquire(options.pageBatch, signal);
    if (!release) signal.throwIfAborted();
    const cut = new AbortController();
    let text = '';
    let tokens = null;
    let seq = 0;
    let keep = 0;
    try {
      signal.throwIfAborted();
      const result = await connection.request('complete', completionParams(options, runtimeId), {
        signal: AbortSignal.any([signal, cut.signal]), silence: 35_000, total: 185_000,
        onProgress(type, data) {
          if (type !== 'delta' || data.seq !== seq + 1 || typeof data.text !== 'string'
              || !(data.completionTokens === null || (Number.isSafeInteger(data.completionTokens)
                  && data.completionTokens >= (tokens ?? 0)))) return false;
          seq++;
          tokens = data.completionTokens ?? tokens;
          text += data.text;
          keep = runaway(text, options.lines, options.sourceChars);
          if (keep) cut.abort();
          else partial(text, tokens);
          return true;
        },
      });
      signal.throwIfAborted();
      if (!(result.completionTokens === null || (Number.isSafeInteger(result.completionTokens) && result.completionTokens >= 0))
          || !Number.isFinite(result.genMs) || result.genMs < 0) {
        const error = new NativeError('invalid_response');
        connection.close(error);
        throw error;
      }
      return { ok: true, text: text.trim(), cut: false, tokens: result.completionTokens, genMs: result.genMs, loadMs };
    } catch (e) {
      signal.throwIfAborted();
      if (keep) return { ok: true, text: text.slice(0, keep).trim(), cut: true, tokens, genMs: 0, loadMs };
      if (e.code === 'runtime_exited') {
        slots.close(e);
        if (runtimes.get(connection)?.slots === slots) runtimes.delete(connection);
      }
      throw e;
    } finally {
      release();
    }
  };
}

export async function waitFor(promise, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
