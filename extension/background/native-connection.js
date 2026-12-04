// Native Messaging ポートと、その世代の要求 ID・期限・取消を管理する。
import { frameFits, NativeError } from '../core/native.js';

export function openNativeConnection(port, onClose) {
  const pending = new Map();
  let sequence = 0;
  let closed = null;
  const lifetime = new AbortController();

  function close(error = new NativeError('disconnected'), disconnect = true) {
    if (closed) return;
    closed = error;
    for (const request of pending.values()) request.finish(error);
    lifetime.abort(error);
    if (disconnect) {
      try { port.disconnect(); } catch { /* ポートは既に閉じている */ }
    }
    onClose(error);
  }

  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    close(new NativeError('disconnected'), false);
  });
  port.onMessage.addListener((message) => {
    if (closed) return;
    if (message?.v !== 1 || !Number.isSafeInteger(message.id) || !frameFits(message)) {
      close(new NativeError('invalid_response'));
      return;
    }
    const { id, type, data } = message;
    if (id === 0 && (type === 'idle' || type === 'fatal')) {
      close(new NativeError(type));
      return;
    }
    const request = pending.get(id);
    if (!request) return; // 取消済みの要求の遅延応答
    try {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new NativeError('invalid_response');
      if (type === 'result') request.finish(null, data);
      else if (type === 'error' && typeof data.code === 'string') request.finish(new NativeError(data.code));
      else {
        const advanced = request.onProgress?.(type, data);
        if (advanced === true) request.refresh();
        else if (advanced !== null) throw new NativeError('invalid_response');
      }
    } catch (e) {
      close(e);
    }
  });

  function request(type, data, { signal, onProgress, silence = 5000, total = silence } = {}) {
    if (closed) return Promise.reject(closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = sequence + 1;
    const message = { v: 1, id, type, data };
    if (!frameFits(message)) return Promise.reject(new NativeError('frame_limit'));
    sequence = id;
    return new Promise((resolve, reject) => {
      const timeout = () => close(new NativeError('timeout'));
      const deadline = setTimeout(timeout, total);
      let timer;
      const refresh = () => {
        clearTimeout(timer);
        timer = setTimeout(timeout, silence);
      };
      const finish = (error, result) => {
        if (!pending.delete(id)) return;
        clearTimeout(deadline);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => {
        finish(signal.reason);
        request('cancel', { targetId: id }).catch(() => {});
      };
      pending.set(id, { finish, onProgress, refresh });
      signal?.addEventListener('abort', abort, { once: true });
      refresh();
      try { port.postMessage(message); } catch { close(new NativeError('disconnected')); }
    });
  }

  return { request, close, signal: lifetime.signal, get pending() { return pending.size; } };
}
