import { previewLine } from './markup.js';

// ページ・PDFでは文末まで、テキスト翻訳では生成した全文を間引いて通知する。
export function createPartialReporter(message, report) {
  let last = -Infinity;
  let sent = '';
  return (text, tokens) => {
    if (!message.stream && !message.pageRows) return;
    const now = performance.now();
    if (now - last < (message.stream ? 100 : 250)) return;
    last = now;
    if (!message.stream) {
      const lines = text.split('\n');
      text = lines.slice(0, message.pageRows.length + 1).map((line, i) =>
        i < message.pageRows.length ? previewLine(line, i < lines.length - 1).text : '').join('\n');
      if (text === sent) return;
    }
    sent = text;
    const { requestId, pageRows, previewId, operation, generationId } = message;
    report({ requestId, pageRows, previewId, operation, generationId, text, tokens });
  };
}
