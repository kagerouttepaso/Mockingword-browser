import { MSG, TRANSLATION_PORT } from '../shared/messages.js';
import { cancel, CancelledError, forget, NativeFallback, unload } from '../core/engine.js';

const active = new Map();

function stop(entry) {
  entry.cancelled = true;
  return cancel(entry.key).catch(() => {});
}

export function listenForTranslations(run) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== TRANSLATION_PORT || port.sender?.id !== chrome.runtime.id) return;
    let entry;
    let disconnected = false;
    const send = (update) => {
      if (disconnected) return;
      try { port.postMessage({ ...update, operation: entry.operation }); } catch { /* 切断通知より先にポートが閉じた */ }
    };
    port.onDisconnect.addListener(() => {
      disconnected = true;
      if (!entry) return;
      entry.listeners.delete(send);
      if (entry.listeners.size === 0) {
        if (!entry.finished) void stop(entry);
        if (entry.finished) active.delete(entry.operationKey);
      }
    });
    port.onMessage.addListener((message) => {
      const { operation, type } = message;
      if (entry || disconnected || ![MSG.TRANSLATE_BATCH, MSG.TRANSLATE_ONE].includes(type)
          || !operation || typeof operation.documentId !== 'string' || typeof operation.id !== 'string'
          || ![1, 2].includes(operation.attempt)) return;
      // ページの調査用ログは、リクエスト ID 末尾のバッチ番号でページ側の時系列と照合する。
      const operationKey = JSON.stringify([port.sender.documentId, operation.documentId, operation.id, operation.attempt]);
      entry = active.get(operationKey);
      if (entry) {
        entry.listeners.add(send);
        if (entry.finished) send(entry.result);
        else if (entry.accepted) send(entry.accepted);
        return;
      }
      const key = operationKey + (Number.isSafeInteger(message.id) ? ':' + message.id : '');
      entry = { key, operationKey, operation, listeners: new Set([send]) };
      active.set(operationKey, entry);
      void execute(entry, message, port.sender);
    });
  });

  async function execute(entry, message, sender) {
    const publish = (update) => {
      if (entry.cancelled) return;
      if (update.type === MSG.TRANSLATION_ACCEPTED) entry.accepted = update;
      for (const send of entry.listeners) send(update);
    };
    let result;
    try {
      result = await run(message, sender, entry.key, publish, (reason) => {
        if (entry.cancelled || entry.finished) return;
        entry.result = { type: MSG.TRANSLATION_RETRY, reason };
        entry.finished = true;
        publish(entry.result);
        void stop(entry);
      });
    } catch (error) {
      result = error instanceof CancelledError ? { ok: false, cancelled: true }
        : error instanceof NativeFallback ? { type: MSG.TRANSLATION_RETRY, reason: error.message }
          : { ok: false, error: error.message };
    } finally {
      forget(entry.key);
    }
    if (!entry.finished) {
      entry.finished = true;
      entry.result = result;
      publish(result);
    }
    if (active.get(entry.operationKey) === entry && entry.listeners.size === 0) active.delete(entry.operationKey);
  }
}

export async function unloadTranslations() {
  await Promise.all([...active.values()].filter((entry) => !entry.finished).map(async (entry) => {
    const stopped = stop(entry);
    entry.finished = true;
    entry.result = { ok: false, cancelled: true };
    for (const send of entry.listeners) send(entry.result);
    await stopped;
  }));
  await unload({ immediate: true });
}
