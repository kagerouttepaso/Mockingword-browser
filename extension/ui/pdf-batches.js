import { MSG } from '../shared/messages.js';
import { requestTranslation } from '../shared/translation-request.js';

export function createPdfBatchRequests(connect) {
  const inflight = new Set();
  return {
    async translate(texts, target, onPartial, onRetry) {
      const request = requestTranslation(connect, { type: MSG.TRANSLATE_BATCH, texts, target }, {
        onProgress: ({ lines }) => onPartial?.(lines),
        onRetry(reason) {
          onPartial?.(texts.map((_, i) => ({ i, text: '', complete: false })));
          onRetry?.(reason);
        },
      });
      inflight.add(request);
      try {
        const result = await request.result;
        if (result.ok) return result.results;
        throw new Error(result.cancelled ? '翻訳が取り消されました' : result.error ?? '翻訳に失敗しました。');
      } finally {
        inflight.delete(request);
      }
    },
    cancel() {
      for (const request of inflight) request.cancel();
    },
  };
}
