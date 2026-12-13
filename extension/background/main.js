// 拡張機能のService Workerの入口。起動時の準備と、ほかの部品からのメッセージの振り分けだけを行う。
// 部品の全体像とメッセージの流れは docs/02_アーキテクチャ.md。

import { LOG_SOURCE, LOG_TAG, MSG, OFFSCREEN } from '../shared/messages.js';
import { CancelledError, cancel, checkGpu, deleteModel, forget, modelFiles, previewRows, status, streamPartial } from '../core/engine.js';
import { lookupCached, translateBatch, translateLines, translateText } from '../core/translator.js';
import { clear as clearCache, stats as cacheStats } from '../core/cache.js';
import { clearFontCache, fontCacheStats, getFontCatalog, loadPageFont } from '../core/fonts.js';
import { migrate, settings } from './config.js';
import { listenForTranslations, unloadTranslations } from './translation-ports.js';
import { checkNative, nativeModelStatus, nativeStatus, openNativeUpdate, setUpNative } from './native.js';
import { normalizeTarget } from '../shared/languages.js';
import { MODELS } from '../shared/models.js';
import { addLog, clearLogs, logs } from './logs.js';
import { lastUse, markUse, startIdleCheck } from './idle.js';
import { buildMenus, fitMenus } from './menus.js';
import { autoTune, speedTest, stopTune, tuning } from './tune.js';
import { isPdf, isViewer, onPageLoaded, openTextPage, pageAction, rememberDocument, rememberPageState, sendToPage, setBadge, switchModel } from './pages.js';

setUpNative(noticeToTab);

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await migrate(reason);
  await setUp();
});
chrome.runtime.onStartup.addListener(setUp);

async function setUp() {
  await buildMenus();
  startIdleCheck();
}

// ショートカット（Alt+T）：未翻訳なら訳す、訳した後は原文⇄訳文を切り替える。
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'translate-page' && tab?.id) await pageAction(tab.id, 'toggle');
});

/** 直近に翻訳を頼んだタブ。モデルの準備の進み具合を、そのタブに出す。 */
let lastTabId = null;
function noticeToTab(text) {
  if (lastTabId != null) chrome.tabs.sendMessage(lastTabId, { type: MSG.NOTICE, text }).catch(() => {});
}

/** ページのバッチの番号（タブ・枠・バッチ）。取り消しで同じ番号を作る。 */
const requestIdOf = (sender, id, pdf = false) => pdf
  ? `pdf:${sender.documentId}:${id}`
  : `page:${sender.tab?.id}:${sender.frameId}:${id}`;

/**
 * 依頼に訳文の言語（target）があれば、設定の訳文の言語の代わりに使う。ページは訳し始めたときの言語を、PDF翻訳のページは
 * 画面で選んだ言語を、訳し終えるまで送り続ける（途中で設定を変えても、1つのページの中で言語が混ざらない）。
 */
function withTarget(options, message) {
  if (message.target) options.target = normalizeTarget(message.target);
  return options;
}

/** 訳しているページのバッチのリクエスト番号（取り消しを、訳している間だけ効かせる）。 */
const batches = new Set();

/** メッセージの種類ごとの受け持ち。返した値をそのまま返事にする。 */
const handlers = {
  async [MSG.TRANSLATE_BATCH](message, sender, onPreview) {
    lastTabId = sender.tab?.id ?? lastTabId;
    const requestId = requestIdOf(sender, message.id, !!onPreview);
    const t0 = Date.now();
    batches.add(requestId);
    try {
      const options = withTarget(await settings(), message);
      await markUse();
      const r = await translateBatch(message.texts, { ...options, requestId, onPreview, pageBatch: true, preserveLogFields: message.preserveLogFields });
      addLog(LOG_SOURCE.background, '完了', { requestId, ms: Date.now() - t0, requests: r.stats.requests, fallback: r.stats.fallback });
      await markUse();
      return { ok: true, model: options.model, ...r };
    } catch (e) {
      if (!(e instanceof CancelledError)) throw e;
      addLog(LOG_SOURCE.background, '取り消し済み', { requestId, ms: Date.now() - t0 });
      return { ok: false, cancelled: true };
    } finally {
      batches.delete(requestId);
      forget(requestId); // 番号はページごとに1から振り直すので、次のページの同じ番号を取り消さない
    }
  },
  async [MSG.TRANSLATE_ONE](message, sender, options, publish) {
    lastTabId = sender.tab?.id ?? lastTabId;
    await markUse();
    // テキスト翻訳のページは原文と訳文の言語を自分で選び、行ごとに訳す（lines）。ほかは設定の訳文の言語へ訳す。
    if (message.source !== undefined) options.source = message.source || null;
    withTarget(options, message);
    // stream：テキスト翻訳のページへ、訳文の途中と生成したトークン数を0.1秒おきに知らせる（待たずに読めるように）。
    // 速さは最初のトークンからの時間で割る（モデルの読み込み・原文の読み込みの待ちを入れない）。
    let tokens = 0;
    let firstAt = 0;
    if ((message.stream || publish) && message.lines) {
      let last = 0;
      options.onTokens = (n) => {
        tokens += n;
        firstAt ||= Date.now();
      };
      options.onUpdate = (text) => {
        if (Date.now() - last < 100) return;
        last = Date.now();
        const update = { type: MSG.TEXT_PARTIAL, stream: message.stream, text, tokens, genMs: firstAt ? last - firstAt : 0 };
        if (publish) publish(update);
        else chrome.runtime.sendMessage(update).catch(() => {});
      };
    }
    const text = message.lines ? await translateLines(message.text, options) : await translateText(message.text, options);
    await markUse();
    return { ok: true, model: options.model, target: options.target, text, tokens, genMs: firstAt ? Date.now() - firstAt : 0 };
  },
  async [MSG.CACHE_LOOKUP](message, _sender, options) {
    const results = await lookupCached(message.texts, { ...withTarget(options, message), preserveLogFields: message.preserveLogFields });
    addLog(LOG_SOURCE.background, 'キャッシュ', { asked: message.texts.length, hits: results.filter((r) => r !== null).length });
    return { ok: true, results, model: options.model };
  },
  async [MSG.CANCEL](message, sender) {
    // 訳しているリクエストだけを取り消す。返事の後に届いた取り消しを覚えると、次のページの同じ番号を取り消してしまう。
    const id = requestIdOf(sender, message.id);
    if (batches.has(id)) await cancel(id);
    return { ok: true };
  },
  async [MSG.CACHE_STATS]() {
    return { ok: true, ...(await cacheStats()) };
  },
  async [MSG.CACHE_CLEAR]() {
    await clearCache();
    return { ok: true };
  },
  async [MSG.FONT_CATALOG](message) {
    return getFontCatalog(!!message.refresh);
  },
  async [MSG.FONT_LOAD](message) {
    return loadPageFont(message.fontId);
  },
  async [MSG.FONT_CACHE_STATS]() {
    return { ok: true, ...(await fontCacheStats()) };
  },
  async [MSG.FONT_CACHE_CLEAR]() {
    await clearFontCache();
    return { ok: true };
  },
  async [MSG.LOG](message, sender) {
    addLog(message.source ?? LOG_SOURCE.page, message.event, { ...message.data, tab: sender.tab?.id });
    return { ok: true };
  },
  async [MSG.LOGS_GET]() {
    return { ok: true, logs };
  },
  async [MSG.LOGS_CLEAR]() {
    clearLogs();
    return { ok: true };
  },
  async [MSG.STATUS](_message, _sender, options) {
    return { ok: true, ...(await status()), ...nativeModelStatus(), model: options.model, idleMinutes: options.idleMinutes, lastUse: await lastUse() };
  },
  async [MSG.GPU_CHECK]() {
    // 速さの調整の途中は、推論エンジンをもう1つ起動して測定に混ざらないよう、確かめない。
    if (tuning()) return { ok: false, error: '速さの調整の途中です。終わってから確かめてください。' };
    const result = await checkGpu();
    addLog(LOG_SOURCE.background, 'GPUの確認', result);
    return result;
  },
  async [MSG.UNLOAD]() {
    if (tuning()) return { ok: false, error: '速さの調整の途中です。' };
    await unloadTranslations();
    return { ok: true };
  },
  [MSG.NATIVE_STATUS]: nativeStatus,
  [MSG.NATIVE_CHECK](message, sender) {
    if (isOptionsPage(sender)) return checkNative(message.checkUpdates !== false);
    return { ok: false };
  },
  [MSG.NATIVE_UPDATE](_message, sender) {
    if (isOptionsPage(sender)) return openNativeUpdate();
    return { ok: false };
  },
  [MSG.MODEL_FILES](_message, sender) {
    return isOptionsPage(sender) ? modelFiles() : { ok: false };
  },
  [MSG.MODEL_DELETE](message, sender) {
    return isOptionsPage(sender) ? deleteModel(message.model) : { ok: false };
  },
  async [MSG.SPEED_TEST](_message, _sender, options) {
    return speedTest(options);
  },
  async [MSG.TUNE](_message, _sender, options) {
    return autoTune(options);
  },
  async [MSG.TUNE_STOP]() {
    stopTune();
    return { ok: true };
  },
  async [MSG.PAGE_ACTION](message) {
    await pageAction(message.tabId, message.action);
    return { ok: true };
  },
  async [MSG.SWITCH_MODEL](message) {
    await switchModel(message.model, message.tabId);
    return { ok: true };
  },
  async [MSG.OPEN_TEXT]() {
    await openTextPage();
    return { ok: true };
  },
  async [MSG.OPEN_TEXT_WITH](message) {
    await openTextPage(message.text);
    return { ok: true };
  },
  async [MSG.PAGE_KIND](message) {
    return { viewer: await isViewer(message.tabId), pdf: await isPdf(message.tabId) };
  },
  async [MSG.PAGE_STATE](message, sender) {
    await rememberPageState(sender.tab?.id, sender.frameId, message.host, message.mode);
    return { ok: true };
  },
  async [MSG.PAGE_LOADED](message, sender) {
    await rememberDocument(sender.tab?.id, sender.frameId, message.contentType);
    if (sender.tab?.active && sender.frameId === 0) await fitMenus(sender.tab.id);
    if (await isViewer(sender.tab?.id)) return { ok: true }; // 内蔵ビューアの文書は自動で訳さない（訳せない）
    await onPageLoaded(sender.tab?.id, sender.frameId, message.host);
    return { ok: true };
  },
  async [MSG.SELECTION_ICON](message, sender) {
    // 選択範囲の「訳」アイコンを押した：その枠へ部品を差し込み、選択範囲の訳を吹き出しで出す。
    if (sender.tab?.id == null) return { ok: false };
    await sendToPage(sender.tab.id, { type: MSG.TRANSLATE_SELECTION, text: message.text }, sender.frameId ?? 0);
    return { ok: true };
  },
  async [MSG.PROGRESS](message, sender) {
    setBadge(sender.tab?.id, message.pending);
    return { ok: true };
  },
  async [MSG.PARTIAL](message) {
    if (streamPartial(message)) return { ok: true }; // テキスト翻訳とPDFの途中（core/engine.js）
    // Offscreen Documentで切り出した行を、ページのバッチの行へ戻して渡す。
    const rows = message.pageRows;
    const m = /^page:(\d+):(\d+):(\d+)$/.exec(message.requestId ?? '');
    if (!rows || !m || !batches.has(message.requestId)) return { ok: true };
    const lines = previewRows(message);
    chrome.tabs.sendMessage(Number(m[1]), { type: MSG.SHOW_PARTIAL, id: Number(m[3]), lines }, { frameId: Number(m[2]) }).catch(() => {});
    return { ok: true };
  },
  async [MSG.MODEL_PROGRESS](message) {
    const pct = Math.floor((message.loaded / message.total) * 100);
    const mb = Math.round(message.total / 1e6);
    noticeToTab(pct < 100
      ? `翻訳モデル（${message.model}、約${mb}MB）を準備しています… ${pct}%（初回だけダウンロードします）`
      : `翻訳モデル（${message.model}）を読み込んでいます…`);
    return { ok: true };
  },
};

function isOptionsPage(sender) {
  return sender.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL('ui/options.html');
}

listenForTranslations(async (message, sender, requestId, publish, onFallback) => {
  lastTabId = sender.tab?.id ?? lastTabId;
  const options = withTarget(await settings(), message);
  options.requestId = requestId;
  options.operation = message.operation;
  options.onFallback = onFallback;
  if (options.operation.attempt === 2 && Object.hasOwn(MODELS, message.model)) options.model = message.model;
  publish({ type: MSG.TRANSLATION_ACCEPTED, model: options.model });
  if (message.type === MSG.TRANSLATE_ONE) return handlers[MSG.TRANSLATE_ONE](message, sender, options, publish);
  await markUse();
  const onPreview = (lines) => publish({ type: MSG.SHOW_PARTIAL, lines });
  const started = Date.now();
  const result = await translateBatch(message.texts, { ...options, onPreview, pageBatch: true, preserveLogFields: message.preserveLogFields });
  addLog(LOG_SOURCE.background, '完了', { requestId, ms: Date.now() - started, requests: result.stats.requests, fallback: result.stats.fallback });
  await markUse();
  return { ok: true, model: options.model, ...result };
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Offscreen Document宛てのメッセージは、そちらが答える。ここで答えると、そちらの返事より先に届いてしまう。
  if (message?.target === OFFSCREEN) return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  const response = [MSG.TRANSLATE_BATCH, MSG.CANCEL, MSG.PARTIAL].includes(message.type)
    ? handler(message, sender)
    : settings().then((options) => handler(message, sender, options));
  response.then(sendResponse)
    .catch((e) => {
      console.error(`${LOG_TAG} Service Worker で失敗`, message.type, e?.stack ?? e);
      sendResponse({ ok: false, error: e.message });
    });
  return true; // 非同期で答える
});
