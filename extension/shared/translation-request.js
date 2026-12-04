import { MSG, TRANSLATION_PORT } from './messages.js';

const randomId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('');
const documentId = randomId();
const disconnected = '翻訳の接続が切れました。';
export const BROWSER_RETRY_NOTICE = 'ブラウザー内の翻訳に切り替えました。';

export function requestTranslation(connect, message, { onProgress, onRetry } = {}) {
  const id = randomId();
  let attempt = 1;
  let model;
  let current;
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });

  function end(value) {
    if (!finish) return;
    const resolve = finish;
    finish = null;
    current?.disconnect();
    resolve(value);
  }

  function retry(reason) {
    if (!finish) return;
    if (attempt === 2) return end({ ok: false, error: disconnected });
    attempt++;
    const previous = current;
    current = null;
    previous?.disconnect();
    onRetry?.(reason);
    if (finish) send();
  }

  function send() {
    const operation = { documentId, id, attempt };
    try {
      const port = connect({ name: TRANSLATION_PORT });
      current = port;
      port.onDisconnect.addListener(() => {
        if (finish && current === port) retry(disconnected);
      });
      port.onMessage.addListener(({ operation: reply, ...update }) => {
        if (!finish || current !== port || !reply || reply.documentId !== documentId
            || reply.id !== id || reply.attempt !== attempt) return;
        if (update.type === MSG.TRANSLATION_ACCEPTED) model = update.model;
        else if (update.type === MSG.TRANSLATION_RETRY) retry(update.reason);
        else if (update.type === MSG.SHOW_PARTIAL || update.type === MSG.TEXT_PARTIAL) onProgress?.(update);
        else end(update);
      });
      port.postMessage({ ...message, operation, ...(attempt === 2 && model ? { model } : {}) });
    } catch {
      retry(disconnected);
    }
  }

  send();
  return { result, cancel: () => end({ ok: false, cancelled: true }) };
}
