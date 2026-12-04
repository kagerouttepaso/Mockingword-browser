// 拡張機能の部品の間でやり取りするメッセージの種類（chrome.runtime.sendMessage・chrome.tabs.sendMessage の type）。
// 送る側と受ける側はこの一覧で名前をそろえる。部品とメッセージの流れは docs/02_アーキテクチャ.md「メッセージの一覧」。
// page/watch.js（すべてのページに入る通常のスクリプト）だけは import できないので、同じ文字列を直接書いている。

export const MSG = {
  // ページ（page/）→ Service Worker
  TRANSLATE_BATCH: 'translate-batch', // { texts, id, target? }（target：訳文の言語。無ければ設定の値） → { ok, results, stats: { requests, fallback, tokens, loadMs }, model } | { ok:false, cancelled }
  CACHE_LOOKUP: 'cache-lookup', // { texts, target? } → { results: (訳|null)[], model }
  CANCEL: 'cancel', // { id }：古くなったバッチを取り消す
  PAGE_STATE: 'page-state', // { mode, host }：同じサイト内の自動翻訳のために表示を知らせる
  PROGRESS: 'progress', // { pending }：ボタンのバッジ
  LOG: 'log', // { event, data, source? }：調査用のログ
  TRANSLATE_ONE: 'translate-one', // { text, source?, target?（訳文の言語。無ければ設定の値）, lines?, stream? } → { ok, text, model, target, tokens, genMs }（選択範囲・テキスト翻訳。stream を渡すと途中を TEXT_PARTIAL で知らせる）
  OPEN_TEXT_WITH: 'open-text-with', // { text }：選んだ文章を入れてテキスト翻訳を開く

  // page/watch.js → Service Worker
  PAGE_LOADED: 'page-loaded', // { host, contentType }
  SELECTION_ICON: 'selection-icon', // { text }

  // 画面（ui/）→ Service Worker
  STATUS: 'status', // → { loaded, loading, device, threads, adapter, gpu, fallback, parallel, ubatch, model, idleMinutes, lastUse }
  UNLOAD: 'unload',
  MODEL_FILES: 'model-files',
  MODEL_DELETE: 'model-delete',
  MODEL_READ: 'model-read', // Offscreen Document 宛て。{ model, offset, size }
  NATIVE_STATUS: 'native-status',
  NATIVE_CHECK: 'native-check',
  NATIVE_UPDATE: 'native-update',
  TRANSLATION_ACCEPTED: 'translation-accepted',
  TRANSLATION_RETRY: 'translation-retry',
  PAGE_ACTION: 'page-action', // { tabId, action: 'toggle'|'trans'|'orig'|'both'|'stop' }
  SWITCH_MODEL: 'switch-model', // { model, tabId }
  OPEN_TEXT: 'open-text',
  PAGE_KIND: 'page-kind', // { tabId } → { viewer, pdf }：内蔵ビューアで表示している文書（PDF など）か、そのうち PDF か
  CACHE_CLEAR: 'cache-clear',
  CACHE_STATS: 'cache-stats', // → { count, bytes, limit, usage }
  FONT_CATALOG: 'font-catalog', // { refresh? } → { ok, fonts, cached, offline }
  FONT_LOAD: 'font-load', // { fontId } → { ok, id, faces: [{ weight, data }] }
  FONT_CACHE_STATS: 'font-cache-stats', // → { ok, count, bytes }
  FONT_CACHE_CLEAR: 'font-cache-clear',
  LOGS_GET: 'logs-get',
  LOGS_CLEAR: 'logs-clear',
  SPEED_TEST: 'speed-test', // → { ok, result }：今の設定で速さを測る（結果は TUNE と同じ形）
  TUNE: 'tune', // → { ok, result }：このPCに合わせる（設定を変えて測り、いちばん速い設定を保存する）
  TUNE_STOP: 'tune-stop',
  GPU_CHECK: 'gpu-check', // → { ok, ready, adapter, distinct, error, crashed, at, source }：使う GPU を確かめる（モデルを読み込み済みならその報告、無ければモデルなしで推論エンジンを起動して確かめる）

  // Offscreen Document（offscreen/）→ Service Worker
  MODEL_PROGRESS: 'local-progress', // { model, loaded, total }
  PARTIAL: 'partial', // { requestId, previewId?, text, pageRows?, tokens }：生成の途中（Web・PDFは文末まで、テキスト翻訳は全文）

  // Service Worker → 設定画面
  TUNE_PROGRESS: 'tune-progress', // { text?, rows? }：速さの調整の途中経過

  // Service Worker → ページ
  TOGGLE: 'toggle', // { mode, target }：未翻訳なら訳す、訳した後は原文⇄訳文（訳文の言語が変わっていたら訳し直す）
  START: 'start', // { mode, target }
  STOP: 'stop', // 翻訳をやめて元のページに戻す
  RETRANSLATE: 'retranslate', // { model }
  NOTICE: 'notice', // { text }：モデルの準備の進み具合
  TRANSLATE_SELECTION: 'translate-selection', // { text }：選択範囲の訳を吹き出しで出す
  TRANSLATE_SELECTED_PARAGRAPHS: 'translate-selected-paragraphs', // { mode, target }：選択した段落を訳文に置き換える
  GET_STATE: 'get-state', // → { translating }
  SHOW_PARTIAL: 'show-partial', // { id, lines: [{ i, text, complete }] }：訳し終わった行、または生成中の行の文末まで

  // Service Worker → テキスト翻訳（ui/translate.js）
  TAKE_TEXT: 'take-text',
  TEXT_PARTIAL: 'text-partial', // { stream, text, tokens, genMs }：テキスト翻訳の訳文の途中（0.1秒おき）

  // Service Worker → Offscreen Document（{ target: 'offscreen' } を付ける）
  COMPLETE: 'complete', // { requestId, model, device, threads, parallel, ubatch, prompt, maxTokens, lines, stop, debugLog } → { ok, text, cut, tokens, genMs, loadMs } | { ok:false, cancelled }
  MODEL_STATUS: 'status',
  MODEL_GPU_CHECK: 'gpu-check',
  MODEL_CANCEL: 'cancel', // { requestId }
};

export const OFFSCREEN = 'offscreen';
export const TRANSLATION_PORT = 'translation'; // 翻訳の依頼・途中表示・結果。切断で取り消す

/** ページ側の調査用のログの頭。計測ツール（tools/page-replay.mjs・tools/bench.mjs）もこれで行を拾う（名前を変えたときにツールが黙って行を拾えなくなった。2026-11-16）。 */
export const LOG_TAG = '[Mockingword]';

/** 調査用のログの出どころ（logs-get の source）。拡張と計測ツール（tools/profile/replay-quality.mjs など）が同じ名前で照合する。 */
export const LOG_SOURCE = { page: 'page', background: 'background', model: 'model' };
