// 壊れても普段の利用では気づけないまま訳文が欠ける・誤るものだけを確かめる（docs/06「試験」）。実行：node --test tools/unit.test.mjs
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { pageReadable, runaway, splitLong, untranslated, worthSelection, worthTranslating } from '../extension/shared/text.js';
import { layout } from '../extension/pdf/layout.js';
import { classifyFontFamily, DEFAULT_PAGE_FONTS, fontFileSpec, normalizePageFonts, pickFontWeights } from '../extension/shared/fonts.js';
import { lookupCached, translateBatch } from '../extension/core/translator.js';
import { logParts } from '../extension/shared/log-text.js';
import { cancel, CancelledError, complete, configureNative, forget, NativeFallback, streamPartial, withBrowserReleased } from '../extension/core/engine.js';
import { decode, encode, previewLine, remainingSource } from '../extension/shared/markup.js';

import { LOG_SOURCE, MSG, TRANSLATION_PORT } from '../extension/shared/messages.js';
import { paragraphGeometry, planParagraph } from '../extension/pdf/plan.js';
import { createPdfQueue } from '../extension/pdf/queue.js';
import { createPdfBatchRequests } from '../extension/ui/pdf-batches.js';
import { createPages } from '../extension/ui/pdf-pages.js';
import { createStore } from '../extension/ui/pdf-state.js';
import { analyzeUx, dispatchDiagnostics, median } from './profile/replay-ux-analysis.mjs';
import { adapterLabel, chosenAdapter, distinctAdapters, isEngineCrash, parseGpuReport } from '../extension/offscreen/gpu.js';
import { createSlots } from '../extension/shared/slots.js';
import { copyModel, createNativeEngine, frameFits, parseHello } from '../extension/core/native.js';
import { openNativeConnection } from '../extension/background/native-connection.js';
import { listenForTranslations } from '../extension/background/translation-ports.js';
import { checkNativeUpdate } from '../extension/background/native-updates.js';
import {
  buildAllowOriginCmdScript,
  buildAllowOriginCommand,
  buildResetOriginsCommand,
  HELPER_RELEASES,
  isLocalExtensionId,
  STORE_EXTENSION_ID,
} from '../extension/shared/native-settings.js';
import { canUnloadModel, describeStatus } from '../extension/shared/settings.js';
import { MODEL_CHUNK_SIZE, MODELS } from '../extension/shared/models.js';
import { modelFiles } from '../extension/offscreen/model-files.js';
import { requestTranslation } from '../extension/shared/translation-request.js';

const pdfParas = (...texts) => texts.map((text) => ({ text, plain: text, size: 12, lines: 1 }));

test('ログの値・繰り返す日時・書式を原文順で復元し、説明文は翻訳に渡す', () => {
  const stamp = '[2026-01-23T12:30:41Z] [INFO]';
  const id = 'b3aaed21-9b56-4be8-90bf-7a4daa03abbc';
  const source = '<a1>Events</a1><v2/> ' + stamp + ' Connected {"count":2,...,"previous":1} '
    + stamp + ' Selected ' + id + ' ' + stamp + ' Report {"message":"Try another input"}';
  const parts = logParts(source);
  assert.equal(parts.map((p) => p.text ?? p.literal).join(''), source);
  assert.deepEqual(parts.filter((p) => p.text).map((p) => p.text),
    ['<a1>Events</a1><v2/>', 'Connected', 'Selected', 'Report {"message":"Try another input"}']);
  assert.equal(logParts('<c1>' + source + '</c1>'), null);
  assert.equal(logParts('A report dated 2026-01-23 refers to ' + id), null);
  const note = stamp + ' Sync started {"attempt":1} <- user ran a rescan';
  const annotated = logParts(note);
  assert.deepEqual(annotated.filter((part) => part.text).map((part) => part.text), ['Sync started', '<- user ran a rescan']);
  assert.equal(annotated.map((part) => part.text ?? part.literal).join(''), note);
});

test('ページのログは以前のキャッシュと区別し、同じメッセージを一度生成して各記録に戻す', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prompts = [];
  globalThis.chrome = {
    offscreen: { hasDocument: async () => true },
    runtime: { sendMessage: async ({ prompt }) => {
      prompts.push(prompt);
      return { ok: true, text: prompt.includes('[INFO]') ? '以前の訳' : '接続しました。' };
    } },
  };
  const options = { model: 'unit-log', pageBatch: true };
  const page = { ...options, preserveLogFields: true };
  const text = '[2026-01-20T10:00:00Z] [INFO] Connected {"n":0} [2026-01-20T11:00:00Z] [INFO] Connected {"n":1}';
  await translateBatch([text], options);
  assert.deepEqual(await lookupCached([text], page), [null]);
  const expected = text.replaceAll('Connected', '接続しました。');
  assert.deepEqual((await translateBatch([text], page)).results, [expected]);
  assert.deepEqual(await lookupCached([text], page), [expected]);
  assert.deepEqual((await translateBatch([text], page)).results, [expected]);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /2026|"n"|INFO/);
});

test('PDFの途中表示は原文の残りを足しても、狭い段落に収めた訳文の配置を保つ', () => {
  const paragraph = { x0: 10, y: 50, bottom: 50, right: 59, size: 10, lead: 12, lines: 1, objs: ['0'],
    chars: [{ tr: true, l: 10, r: 40, b: 48, t: 58 }] };
  const geometry = paragraphGeometry(paragraph, [paragraph]);
  const measure = (text, _bold, size) => text.length * size;
  const translation = [{ text: 'ファームウェア', bold: true, link: null }];
  const result = planParagraph(geometry, translation, measure);
  const preview = planParagraph(geometry, [...translation, { text: ' Remaining source', bold: true, source: true }], measure);
  assert.equal(result.size, 7);
  assert.equal(result.lines[0].runs[0].s, 'ファームウェア');
  assert.deepEqual(preview, result);
});

test('PDFのバッチの返事が逆順でも、段落がそろったページは1回だけ書く', async () => {
  const queue = createPdfQueue(new Map([
    [0, pdfParas('First paragraph.', 'Shared paragraph.')],
    [1, pdfParas('Shared paragraph.', 'Last paragraph.')],
  ]));
  const replies = new Map();
  const written = [];
  const running = queue.run({
    parallel: 3, focus: () => 0, signal: new AbortController().signal,
    translate([text]) {
      const reply = Promise.withResolvers();
      replies.set(text, reply);
      return reply.promise;
    },
    onResult(_part, _results, pages) { written.push(...pages); },
  });
  await new Promise(setImmediate);
  assert.deepEqual([...replies.keys()], ['First paragraph.', 'Shared paragraph.', 'Last paragraph.']);
  replies.get('Last paragraph.').resolve(['最後の段落。']);
  await new Promise(setImmediate);
  assert.deepEqual(written, []);
  replies.get('Shared paragraph.').resolve(['共通の段落。']);
  await new Promise(setImmediate);
  assert.deepEqual(written, [1]);
  replies.get('First paragraph.').resolve(['最初の段落。']);
  assert.equal(await running, false);
  assert.deepEqual(written, [1, 0]);
});

test('PDFの確定訳文は版の到着や拡大縮小では消えず、表示中の新しいページを描き終えたときに消える', async () => {
  const store = createStore();
  const events = new Map();
  const eventBus = { on(event, fn) { events.set(event, fn); } };
  const views = Array.from({ length: 2 }, () => ({
    renderingState: 0,
    setPdfPage(page) { this.pdfPage = page; },
  }));
  const viewer = {
    pagesCount: views.length,
    getPageView: (pi) => views[pi],
    _getVisiblePages: () => ({ ids: new Set([1]) }),
    update() {},
  };
  createPages(store, viewer, eventBus);
  store.open({}, [], []);
  const pieces = [{ text: '確定した訳文。' }];
  const marks = views.map((_, page) => ({ page, id: page, pieces }));
  store.setMarks(marks, 'done');
  store.setPreview([{ id: 0, pieces: [] }]);
  const translated = { pageNumber: 1 };
  const firstPage = Promise.withResolvers();
  const version = { getPage: (pageNumber) => pageNumber === 1 ? firstPage.promise : Promise.resolve({ pageNumber }) };
  store.addVersion(version, [0, 1]);
  assert.deepEqual(store.state.marks.get(0)?.pieces, pieces);
  assert.equal(store.state.marks.has(1), false);

  const rendered = (data) => events.get('pagerendered')({ source: views[0], pageNumber: 1, ...data });
  rendered({ cssTransform: false }); // 差し替え前のページの描画
  assert.equal(store.state.marks.has(0), true);
  firstPage.resolve(translated);
  await new Promise(setImmediate);
  assert.equal(views[0].pdfPage, translated);
  rendered({ cssTransform: true });
  assert.equal(store.state.marks.has(0), true);

  const changes = [];
  store.subscribe((change) => changes.push(change));
  rendered({ cssTransform: false });
  assert.equal(store.state.marks.has(0), false);
  assert.deepEqual(changes, [{ type: 'marks', pages: new Set([0]), fade: true }]);
});

test('PDFの中止は未完了の全バッチを切断し、古い途中経過と返事を捨てて続きから訳す', async () => {
  const queue = createPdfQueue(new Map([[0, pdfParas('First paragraph.', 'Second paragraph.', 'Third paragraph.')]]));
  const requests = new Map();
  const cancelled = [];
  let sequence = 0;
  const batches = createPdfBatchRequests(({ name }) => {
    assert.equal(name, TRANSLATION_PORT);
    let listener, requestId;
    return {
      onMessage: { addListener(fn) { listener = fn; } },
      onDisconnect: { addListener() {} },
      disconnect() { cancelled.push(requestId); },
      postMessage({ type, operation, texts }) {
        assert.equal(type, MSG.TRANSLATE_BATCH);
        requestId = ++sequence;
        requests.set(requestId, { texts, receive: (message) => listener({ ...message, operation }) });
      },
    };
  });
  const previews = [];
  const preview = (id, text) => requests.get(id).receive({ type: MSG.SHOW_PARTIAL, lines: [{ i: 0, text }] });
  const reply = (id, text) => requests.get(id).receive({ ok: true, results: [text] });
  const done = [];
  const options = {
    parallel: 3, focus: () => 0,
    translate: (texts) => batches.translate(texts, 'ja', (lines) => previews.push({ texts, lines })),
    onResult(part, _results, pages) { done.push({ part, pages }); },
  };
  const controller = new AbortController();
  const first = queue.run({ ...options, signal: controller.signal });
  await new Promise(setImmediate);
  reply(1, '最初の段落。');
  await new Promise(setImmediate);
  cancelled.length = 0;
  controller.abort();
  batches.cancel();
  assert.equal(await first, true);
  assert.deepEqual(cancelled, [2, 3]);
  const resumed = queue.run({ ...options, signal: new AbortController().signal });
  await new Promise(setImmediate);
  assert.deepEqual([requests.get(4).texts, requests.get(5).texts], [['Second paragraph.'], ['Third paragraph.']]);
  for (const id of cancelled) {
    preview(id, '古い途中経過。');
    reply(id, '古い返事。');
  }
  await new Promise(setImmediate);
  assert.deepEqual(done, [{ part: ['First paragraph.'], pages: [] }]);
  preview(5, '新しい途中経過。');
  for (const id of [4, 5]) reply(id, '再開後の訳文。');
  assert.equal(await resumed, false);
  assert.deepEqual(previews, [{ texts: ['Third paragraph.'], lines: [{ i: 0, text: '新しい途中経過。' }] }]);
  assert.deepEqual(done.flatMap(({ pages }) => pages), [0]);
});

test('UX の完了時刻と網羅率は非表示とスクロール時の対象を分けて数える', () => {
  const inventory = [
    { id: 1, initial: 'viewport', source: 'Heading', rendered: '見出し', lead: true, completeAt: 110, displayChanges: [] },
    { id: 2, initial: 'viewport', source: 'Lead. Keep reading.', rendered: '最初の文です。続きです。', lead: true, paragraph: true, completeAt: 125,
      displayChanges: [{ at: 109, text: '最初の文です。 Keep reading.', position: 'viewport' }] },
    { id: 3, initial: 'shown', source: 'Next', rendered: '次の段落', afterScroll: true, paragraph: true, completeAt: 147,
      displayChanges: [{ at: 144, text: '次の段落', position: 'viewport' }], evidence: { output: true } },
    { id: 4, initial: 'hidden', source: 'Menu', rendered: 'Menu', collapsed: true, completeAt: null, displayChanges: [] },
    { id: 5, initial: 'viewport', source: 'Another.', rendered: '別の段落です。', paragraph: true, completeAt: 125,
      displayChanges: [{ at: 106, text: 'Another.', position: 'viewport' }, { at: 124, text: '別の段落です。', position: 'viewport' }] },
  ];
  const result = analyzeUx({ startAt: 100, observedAt: 180, scroll: { at: 127 }, inventory,
    events: [{ at: 110, complete: true }, { at: 125, complete: true }, { at: 125, complete: true }, { at: 147, complete: true }] });
  assert.equal(result.initialViewportMs, 25);
  assert.equal(result.headingsAndLeadMs, 25);
  assert.equal(result.firstViewportSentenceMs, 9);
  assert.equal(result.initialParagraphReadMs, 24);
  assert.equal(result.readingWaitMs, 44);
  assert.equal(result.scrolledParagraphReadMs, 20);
  assert.equal(result.scrollFollowMs, 20);
  assert.equal(result.shownMs, 47);
  assert.equal(result.totalMs, null);
  assert.deepEqual(result.counts.collapsed, { translated: 0, total: 1 });
  assert.deepEqual(result.coverage, [
    { ms: 0, translated: 0 }, { ms: 10, translated: 1 }, { ms: 25, translated: 3 },
    { ms: 47, translated: 4 }, { ms: 80, translated: 4 },
  ]);
  assert.deepEqual(result.incomplete, [4]);
  assert.equal(median([10, null, 20]), 15);
});

test('生成枠の占有は枠の取得・解放で数え、受信待ち時間とは分ける', () => {
  const traces = [
    { source: LOG_SOURCE.model, event: '生成', startAt: 101, acquiredAt: 104, releasedAt: 110 },
    { source: LOG_SOURCE.model, event: '生成', requestId: 'page:3', startAt: 105, acquiredAt: 108, releasedAt: 114, genMs: 4 },
    { event: '受信', id: 1, pageAt: 111, pagePending: 2 },
    { event: '送信対象選択', selectedAt: 112, ms: 0.25, pending: 2, selected: 1 },
    { event: '送信', id: 3, pageAt: 105, lines: 5, screen: 4 },
    { event: '送信', id: 4, pageAt: 113 },
    { event: '受信', id: 2, pageAt: 115, pagePending: 1 },
    { event: '受信', id: 3, pageAt: 116, ms: 11, pagePending: 0 },
  ];
  const result = dispatchDiagnostics(traces, 100, 120, 2);
  assert.deepEqual(result.occupancy, [[0, 0], [4, 1], [8, 2], [10, 1], [14, 0]]);
  assert.deepEqual(result.byCount, { 0: 10, 1: 8, 2: 2 });
  assert.deepEqual(result.requests[0], { id: 3, sentMs: 5, lines: 5, screen: 4,
    replies: [{ atMs: 16, elapsedMs: 11, outcome: '受信' }],
    generations: [{ acquiredMs: 8, releasedMs: 14, genMs: 4, outcome: '生成' }] });
  assert.deepEqual(result.replyToNextSend.map((reply) => reply.gapMs), [2, null]);
  assert.deepEqual(result.selection, [{ at: 12, ms: 0.25, pending: 2, selected: 1 }]);
});

test('splitLong：長い段落を文の切れ目で分ける', () => {
  const text = 'This is a sentence. '.repeat(100);
  const parts = splitLong(text, 300);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 300));
  assert.equal(parts.join(''), text);
  assert.deepEqual(splitLong('short', 300), ['short']);
});

test('runaway：正常な訳文と原文にある繰り返しは打ち切らない', () => {
  assert.equal(runaway('この路線は唐峠駅を出発し、五一島駅まで運行しています。', 1), 0);
  assert.equal(runaway('一行目です。\n二行目です。', 2), 0);
  assert.equal(runaway('ーーーーーーーー', 1), 0, '短い記号の連続は見ない');
  assert.equal(runaway('分 分 分 分 分 min min min min min min', 1, 'min min min min min min'.length), 0, '原文にある繰り返しは止めない');
  assert.equal(runaway('コピー済み コピー済み コピー済み コピー済み コピー済み コピー済み', 1, 'Copied Copied Copied Copied Copied Copied'.length), 0, '原文の並びと同じ長さなら止めない');
});

test('translateBatch：行がずれたバッチを並行して訳し直し、行番号とキャッシュを保つ', async (t) => {
  // 訳文のキャッシュは IndexedDB の無い Node ではメモリーだけで動き、開けない旨を警告する。試験の出力に混ぜない。
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] }); // IndexedDB への書き込みはこの試験の対象外。
  const texts = ['Alpha paragraph.', 'Beta has three sentences. One. Two.', 'Gamma paragraph.', 'Delta paragraph.'];
  const want = ['アルファの段落。', 'ベータは3文ある。\nその1。\nその2。', 'ガンマの段落。', 'デルタの段落。'];
  const previews = [];
  const retries = new Map();
  let old;
  // Offscreen Documentの代わり。原文の各行を訳し（Beta だけ3行に分ける）、offscreen.js と同じく1字ずつ runaway に通して打ち切る。
  globalThis.chrome = {
    offscreen: { hasDocument: async () => true },
    runtime: {
      sendMessage: async (m) => {
        if (m.pageRows.length > 1) {
          old = { requestId: m.requestId, previewId: m.previewId, pageRows: m.pageRows, text: '古い訳。\nずれた訳。' };
          streamPartial(old);
        } else {
          assert.equal(m.pageBatch, true);
          const reply = Promise.withResolvers();
          retries.set(m.pageRows[0], reply);
          await reply.promise;
          streamPartial(old); // 訳し直しの最中に遅れて届いた、やり直し前の生成の途中経過。
          streamPartial({ requestId: m.requestId, previewId: m.previewId, pageRows: m.pageRows, text: '新しい訳。' });
        }
        const full = texts.filter((t) => m.prompt.includes(t)).map((t) => want[texts.indexOf(t)]).join('\n');
        let text = '';
        let keep = 0;
        for (const ch of full) if ((keep = runaway((text += ch), m.lines, m.sourceChars))) break;
        return { ok: true, text: keep ? text.slice(0, keep) : text, cut: !!keep, tokens: 10, loadMs: 3 };
      },
    },
  };
  const options = { model: 'unit-test', form: 'polite', requestId: 'pdf:unit:1', pageBatch: true, onPreview: (lines) => previews.push(lines) };
  const batch = translateBatch(texts, options);
  await new Promise(setImmediate);
  assert.deepEqual([...retries.keys()], [0, 1, 2, 3], '返事を待たず、訳し直す行をすべて送る');
  const reversed = [3, 2, 1, 0];
  for (const i of reversed) retries.get(i).resolve();
  const { results, stats } = await batch;
  assert.deepEqual(results, want);
  assert.deepEqual(stats, { requests: 5, fallback: true, tokens: 50, loadMs: 3 });
  assert.deepEqual(previews, [
    [{ i: 0, text: '古い訳。', complete: true }, { i: 1, text: 'ずれた訳。', complete: false }],
    texts.map((_, i) => ({ i, text: '', complete: false })),
    ...reversed.map((i) => [{ i, text: '新しい訳。', complete: false }]),
  ]);
  const hasDocument = t.mock.method(chrome.offscreen, 'hasDocument', () => assert.fail('キャッシュに全件あるときはモデルを使わない'));
  assert.deepEqual(await translateBatch(texts, options), {
    results: want, stats: { requests: 0, fallback: false, tokens: 0, loadMs: 0 },
  });
  assert.equal(hasDocument.mock.callCount(), 0);
});

test('translateBatch：訳し直しを取り消した後も同じバッチの生成がすべて終わるまで待つ', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const requestId = 'page:unit:cancel-retries';
  const retries = [];
  const previousChrome = globalThis.chrome;
  t.after(() => { forget(requestId); globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    offscreen: { hasDocument: async () => true },
    runtime: {
      async sendMessage(m) {
        if (m.type === MSG.MODEL_CANCEL) return { ok: true };
        if (m.lines > 1) return { ok: true, text: '行数が足りない。' };
        const reply = Promise.withResolvers();
        retries.push(reply);
        return reply.promise;
      },
    },
  };
  let done = false;
  const batch = translateBatch(['The first sentence to cancel.', 'The second sentence to cancel.'],
    { model: 'unit-test', form: 'polite', requestId, pageBatch: true });
  const rejected = assert.rejects(batch, CancelledError).then(() => (done = true));
  await new Promise(setImmediate);
  assert.equal(retries.length, 2);
  await cancel(requestId);
  retries[0].resolve({ ok: false, cancelled: true });
  await new Promise(setImmediate);
  assert.equal(done, false);
  retries[1].resolve({ ok: true, text: '取り消す直前に届いた訳。' });
  await rejected;
});

test('ページのスロットは読み込めた本数に従い、空き待ちを取り消しても残り1本を選択範囲の翻訳に使える', async () => {
  for (const parallel of [1, 4, 8, 16]) {
    const pool = createSlots(parallel + 1);
    const { signal } = new AbortController();
    const pages = await Promise.all(Array.from({ length: parallel }, () => pool.acquire(true, signal)));
    const stale = new AbortController();
    const cancelled = pool.acquire(true, stale.signal);
    let nextRelease;
    const next = pool.acquire(true, signal).then((release) => (nextRelease = release));
    const releaseText = await pool.acquire(false, signal);
    stale.abort();
    assert.equal(await cancelled, null);
    assert.equal(nextRelease, undefined);
    releaseText();
    await new Promise(setImmediate);
    assert.equal(nextRelease, undefined, 'ページ翻訳は選択範囲・テキスト翻訳用の枠を使わない');
    pages.pop()();
    (await next)();
    pages.forEach((release) => release());
  }
});

test('モデルの切り替え時は空き待ちの生成を終了する', async () => {
  const pool = createSlots(2);
  const { signal } = new AbortController();
  const release = await pool.acquire(true, signal);
  const waiting = pool.acquire(true, signal);
  const error = new Error('モデルを切り替えました');
  pool.close(error);
  release();
  await assert.rejects(waiting, error);
  await assert.rejects(pool.acquire(false, signal), error);
});

test('自動調整の16本は同じバッチ数で比較し、実際に16本で読み込めたときだけ採用する', async (t) => {
  let now = 0;
  let loaded;
  let saved;
  let times;
  let degrade;
  let prompts;
  t.mock.method(performance, 'now', () => now);
  const previousChrome = globalThis.chrome;
  t.after(() => (globalThis.chrome = previousChrome));
  globalThis.chrome = {
    offscreen: { hasDocument: async () => true, closeDocument: async () => {} },
    storage: {
      sync: { get: async () => ({}) },
      local: { set: async (value) => (saved = value) },
      onChanged: { addListener() {} },
    },
    runtime: {
      async sendMessage(m) {
        if (m.type === MSG.MODEL_STATUS) return { ok: true, device: 'gpu', parallel: loaded };
        if (m.type !== MSG.COMPLETE) return;
        assert.ok(!m.pageBatch);
        loaded = degrade && m.parallel === 16 ? 4 : m.parallel;
        if (m.lines > 1) {
          assert.equal(m.noCache, true);
          if (!prompts.has(m.parallel)) prompts.set(m.parallel, []);
          prompts.get(m.parallel).push(m.prompt);
        }
        now += times[m.parallel] ?? 12;
        return { ok: true, text: '訳文。', tokens: 5 };
      },
    },
  };
  const { autoTune } = await import('../extension/background/tune.js');
  const options = { model: 'unit-test', device: 'auto', parallel: 8, ubatch: 512, form: 'polite' };
  for (const { fastest, count, oom } of [
    { fastest: 8, count: 32, oom: false },
    { fastest: 6, count: 48, oom: false },
    { fastest: 8, count: 32, oom: true },
  ]) {
    times = { [fastest]: 7, 16: 5 };
    degrade = oom;
    prompts = new Map();
    const { result } = await autoTune(options);
    const row = result.rows.find((r) => r.parallel === 16);
    assert.equal(row.batches, count);
    assert.equal(result.chosen.parallel, oom ? fastest : 16);
    assert.equal(saved.parallel, result.chosen.parallel);
    if (oom) {
      assert.match(row.error, /同時4件/);
      assert.equal(prompts.has(16), false, '同時実行数が下がった候補を計測しない');
    } else {
      assert.equal(result.rows.find((r) => r.parallel === fastest).batches, count);
      assert.deepEqual(prompts.get(fastest).slice(-3 * count), prompts.get(16).slice(-3 * count));
      assert.equal(new Set(prompts.get(16).slice(-count)).size, count);
    }
  }
});

// ---- 段落のマーカーの文法（shared/markup.js）：壊れると、訳文から太字・リンク・コード・改行が黙って消える、原文のまま写される ----
const open = (id) => ({ type: 'open', id });
const close = (id) => ({ type: 'close', id });
const txt = (text) => ({ type: 'text', text });

test('encode：段落の中の要素をマーカーにし、マーカーの内側の端の空白を外へ出す', () => {
  const tokens = [txt('Read '), open(1), txt(' the '), open(2), txt('guide'), close(2), txt(' '), close(1), { type: 'space' },
    { type: 'void', id: 3, br: false }, txt(' and run '), { type: 'code', id: 4, text: ' npm  test ' }, txt('.')];
  assert.deepEqual(encode(tokens), { text: 'Read <a1>the <a2>guide</a2></a1> <v3/> and run <c4>npm test</c4>.', plain: 'Read the guide and run .' });
});

test('encode：訳す文字がすべて飾りの中にある行も、飾りのマーカーを残す（バッジの見た目を訳文に写す）', () => {
  const label = [open(1), { type: 'code', id: 2, text: 'Navigator.bluetooth' }, close(1), { type: 'space' }, open(3), txt('Read only'), close(3)];
  assert.equal(encode(label).text, '<a1><c2>Navigator.bluetooth</c2></a1> <a3>Read only</a3>');
});

test('encode：文の途中の <br> は空白にし、行の区切りの <br> はマーカーにする', () => {
  const br = (id) => ({ type: 'void', id, br: true });
  assert.equal(encode([txt('run it after'), br(1), txt('every change.')]).text, 'run it after every change.');
  assert.equal(encode([open(1), txt('Environment'), close(1), br(2), txt('Air Sync 0.2.2'), br(3), txt('Backend: Drive')]).text,
    '<a1>Environment</a1><v2/>Air Sync 0.2.2<v3/>Backend: Drive');
});

test('decode：入れ子・写す要素・文字の無い要素を木に戻す。訳文にマーカーをそのまま返せば元の構造になる', () => {
  const kinds = ['a', 'a', 'v', 'c'];
  const tree = decode('<a1>ガイドの<a2>手引き</a2></a1><v3/>を読み、<c4>npm test</c4>を実行', kinds);
  assert.deepEqual(tree, [
    { type: 'wrap', id: 1, children: [txt('ガイドの'), { type: 'wrap', id: 2, children: [txt('手引き')] }] },
    { type: 'void', id: 3 }, txt('を読み、'), { type: 'code', id: 4 }, txt('を実行'),
  ]);
});

test('decode：崩れたマーカーは捨てて文字を残し、閉じなかった要素は外す。文字を HTML として扱わない', () => {
  const kinds = ['a', 'a'];
  assert.deepEqual(decode('<a1>しない</a1>で<a2>残り', kinds), [{ type: 'wrap', id: 1, children: [txt('しない')] }, txt('で'), txt('残り')]);
  assert.deepEqual(decode('<a1>外<a2>内</a1>後', kinds), [{ type: 'wrap', id: 1, children: [txt('外'), txt('内')] }, txt('後')], '外側が先に閉じたら内側を外す');
  assert.deepEqual(decode('<a9>番号違い</a9><c1>x</c1>', kinds), [txt('番号違い'), txt('x')], '番号・種類の合わないマーカーは文字だけ');
  assert.deepEqual(decode('<img src=x onerror=alert(1)>', kinds), [txt('<img src=x onerror=alert(1)>')]);
});

test('途中表示は閉じた文末で切り、原文の残りは文をまたぐ書式ごと保つ', () => {
  assert.deepEqual(previewLine('「1.23です。」次の文'), { text: '「1.23です。」', sentences: 1 });
  assert.deepEqual(previewLine('The value is 1.23. Next'), { text: 'The value is 1.23.', sentences: 1 });
  assert.deepEqual(previewLine('أين الملف؟ الجملة التالية'), { text: 'أين الملف؟', sentences: 1 });
  assert.deepEqual(remainingSource('<a1>First. Second</a1> sentence.', ['a'], 1), [
    { type: 'wrap', id: 1, children: [txt('Second')] }, txt(' sentence.'),
  ]);
});

test('途中表示に書きかけのマーカーとコピーする要素の中身が漏れない', () => {
  const line = '<a1>リンクです。</a1><c2>foo.bar.';
  const expected = '<a1>リンクです。</a1>';
  assert.equal(previewLine(line).text, expected);
  assert.equal(previewLine(line, true).text, expected);
  assert.equal(previewLine(expected + '</a').text, expected);
  assert.equal(previewLine('<c2>foo.bar.</c2> 続きは').text, '');
  assert.deepEqual(decode(previewLine('<a1>リンクです。続きは').text, ['a']), [txt('リンクです。')]);
});

test('確定した訳文が途中の文字列と同じでも、原文の残りを消して書式を確定する', async (t) => {
  const savedChrome = globalThis.chrome;
  globalThis.chrome = { storage: { sync: { get: async () => ({}) }, onChanged: { addListener() {} } } };
  const { apply } = await import('../extension/page/write.js').finally(() => (globalThis.chrome = savedChrome));
  const attributes = new Map([['data-plamo-orig', 'partial']]);
  const wrapper = { hasAttribute: (name) => attributes.has(name), getAttribute: (name) => attributes.get(name), setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name) };
  const translation = '<a1>確定です。</a1>';
  const link = { removeAttribute() {}, querySelectorAll: () => [], append: t.mock.fn() };
  const trSpan = { isConnected: true, removeAttribute: t.mock.fn(), replaceChildren: t.mock.fn() };
  const para = {
    nodes: [{ isConnected: true, parentElement: wrapper }],
    element: { removeAttribute() {}, style: { removeProperty() {} } },
    trSpan, translation: null, partial: { text: translation, complete: false },
    marks: [{ kind: 'a', el: { cloneNode: () => link } }],
  };
  globalThis.document = { createTextNode: txt };
  t.after(() => { delete globalThis.document; });
  apply(para, translation);
  assert.equal(para.translation, translation);
  assert.equal(para.partial, null);
  assert.equal(attributes.get('data-plamo-orig'), 'done');
  assert.deepEqual(trSpan.removeAttribute.mock.calls[0].arguments, ['data-plamo-partial']);
  assert.deepEqual(trSpan.replaceChildren.mock.calls[0].arguments, [link]);
  assert.deepEqual(link.append.mock.calls[0].arguments, [txt('確定です。')]);
});

test('untranslated：短い英字のバッジだけの行は、英語のまま返っても訳し直さない。地の文のある行は訳し直す', () => {
  const badges = '<a1><c2>Navigator.bluetooth</c2></a1> <a3>Read only</a3> <a4>Secure context</a4>';
  assert.equal(untranslated(badges, badges), false);
  const sentence = 'Returns a <a1><c2>Bluetooth</c2></a1> object for the current document.';
  assert.equal(untranslated(sentence, sentence), true);
  assert.equal(untranslated('<a1>This value may not be changed by scripts</a1>', '<a1>This value may not be changed by scripts</a1>'), true, '長い文のバッジは訳し直す');
});

test('訳文の言語：もうその言語で書かれた文は訳さず、訳文にその言語の文字が無い行は訳し直す', () => {
  // 日本語へ訳すとき：かなを含む文は訳さない。日本語以外へ訳すときは日本語の文も訳す
  assert.equal(worthTranslating('これは日本語の文です'), false);
  assert.equal(worthTranslating('これは日本語の文です', 'en'), true);
  assert.equal(worthSelection('これは日本語の文です', 'ko'), true);
  // 文字でその言語と決められるときだけ訳さない（ハングルは韓国語、ラテン文字は英語とは決められない）
  assert.equal(worthTranslating('한국어 문장입니다', 'ko'), false);
  assert.equal(worthTranslating('An English sentence.', 'en'), true);
  // 中国語へ訳すとき、漢字だけの文は訳さないが、かなの混ざる日本語の文は訳す
  assert.equal(worthTranslating('这是中文句子', 'zh-hans'), false);
  assert.equal(worthTranslating('漢字とかなの文', 'zh-hans'), true);
  // まとめ訳しで原文のまま返った行：訳文の言語の文字が無ければ訳し直す
  assert.equal(untranslated('これはペンです', 'これはペンです', 'en'), true);
  assert.equal(untranslated('これはペンです', 'This is a pen.', 'en'), false);
  assert.equal(untranslated('This is a pen.', 'Это ручка.', 'ru'), false);
  assert.equal(untranslated('This sentence was copied as it is.', 'This sentence was copied as it is!', 'ko'), true);
});

test('PDFの行分け：空白で語を区切る文字は語の途中で折り返さず、漢字・かなは1文字ずつ折り返す', () => {
  const measure = (text) => [...text].length;
  const lines = (text, width) => layout([{ text, bold: false }], width, 1, measure).map((line) => line.map((a) => a.s).join(''));
  assert.deepEqual(lines('Привет мир, это тест', 12), ['Привет мир,', 'это тест']);
  assert.deepEqual(lines('Xin chào thế giới', 9), ['Xin chào', 'thế giới']);
  assert.deepEqual(lines('これは日本語です。', 4), ['これは日', '本語です。']);
});

test('pageReadable：HTML・XML・テキストの文書だけページ側の部品を使う。PDF・画像は内蔵ビューアの文書として扱う', () => {
  for (const t of ['text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/xml', 'text/plain', '']) assert.equal(pageReadable(t), true, t);
  for (const t of ['application/pdf', 'image/png', 'video/mp4']) assert.equal(pageReadable(t), false, t);
});

test('classifyFontFamily：元の font-family から4系統を判定し、日本語フォント指定済みの要素は上書きしない', () => {
  assert.equal(classifyFontFamily('"OpenTUI Mono", "OpenTUI Mono Menlo", monospace').category, 'mono');
  assert.equal(classifyFontFamily('anthropicSerif, "anthropicSerif Fallback"').category, 'serif');
  assert.equal(classifyFontFamily('anthropicMono, "anthropicMono Fallback"').category, 'mono');
  assert.equal(classifyFontFamily('anthropicSans, "anthropicSans Fallback"').category, 'sans');
  assert.equal(classifyFontFamily('Inter, -apple-system, sans-serif').category, 'sans');
  assert.equal(classifyFontFamily('Georgia, "Times New Roman", serif').category, 'serif');
  assert.equal(classifyFontFamily('"Nunito", sans-serif').category, 'rounded');
  assert.equal(classifyFontFamily('"CustomBrandFont", sans-serif').ambiguous, true);
  assert.equal(classifyFontFamily('"Inter", "Noto Sans JP", sans-serif').category, null);
  assert.equal(classifyFontFamily('"Hiragino Sans", sans-serif').category, null);
});

test('normalizePageFonts・pickFontWeights：不正な値を既定へ戻し、空文字（指定しない）を保つ', () => {
  assert.deepEqual(normalizePageFonts({ enabled: false, mono: '', sans: 'BAD ID!' }), {
    ...DEFAULT_PAGE_FONTS,
    enabled: false,
    mono: '',
    sans: DEFAULT_PAGE_FONTS.sans,
  });
  assert.deepEqual(pickFontWeights([100, 300, 400, 500, 700, 900]), [400, 700]);
  assert.deepEqual(pickFontWeights([400]), [400]);
  assert.deepEqual(pickFontWeights([300, 600]), [300, 600]);
  assert.deepEqual(fontFileSpec('x12y16px-maru-monica', 400), {
    url: 'https://hicchicc.github.io/00ff/x12y16pxMaruMonica.ttf',
    contentType: 'font/ttf',
  });
  assert.equal(fontFileSpec('noto-sans-jp', 400).contentType, 'font/woff2');
});

test('推論エンジンの GPU の報告を読み、使っている GPU とブラウザーが見せる GPU の数を出す。読めない行・計算の停止も見分ける', () => {
  // ggml-webgpu のパッチ（tools/wllama/patches/adapter）が出す形。wllama は行頭に印を付けずに渡すことがある。
  const line = 'ggml_webgpu: report {"ready":true,"candidates":['
    + '{"preference":"high-performance","vendor":"intel","architecture":"xe-lpg","device":"","description":"Intel(R) Arc(TM) \\"G\\"","vendorId":32902,"deviceId":32085,"shaderF16":true,"subgroups":true,"subgroupMinSize":8,"subgroupMaxSize":32},'
    + '{"preference":"default","vendor":"intel","architecture":"xe-lpg","device":"","description":"Intel(R) Arc(TM) \\"G\\"","vendorId":32902,"deviceId":32085,"shaderF16":true,"subgroups":true,"subgroupMinSize":8,"subgroupMaxSize":32},'
    + '{"preference":"low-power","error":"none"}],'
    + '"chosen":"high-performance","device":"adapter-max-limits optional-features","probe":{"add":136,"subgroups":true,"subgroupSize":16,"note":null},"error":null}';
  const report = parseGpuReport(line);
  assert.equal(report.ready, true);
  assert.equal(adapterLabel(chosenAdapter(report)), 'Intel(R) Arc(TM) "G" / intel / xe-lpg');
  assert.equal(distinctAdapters(report), 1); // 求め方を変えても同じ GPU（ブラウザーが1つしか見せていない）
  assert.equal(parseGpuReport('ggml_webgpu: adapter_info: vendor_id: 1'), null);
  assert.equal(parseGpuReport('ggml_webgpu: report {broken'), null);
  assert.equal(isEngineCrash(new Error('(ABORT) ')), true);
  assert.equal(isEngineCrash(new Error('wllama has crashed, please reload the module')), true);
  assert.equal(isEngineCrash(new Error('取り消し済み')), false);
});

function fakePort(onPost = () => {}) {
  let receive;
  let lost;
  return {
    onMessage: { addListener(fn) { receive = fn; } },
    onDisconnect: { addListener(fn) { lost = fn; } },
    postMessage: onPost,
    disconnect() {},
    receive(message) { receive(message); },
    lose() { lost(); },
  };
}

test('Native Messaging はエスケープ後の UTF-8 本文が 1,000,000 バイトなら送らない', async () => {
  const frame = { v: 1, id: 1, type: 'complete', data: { prompt: '日本語😀\\n"\\\\' } };
  const padding = 999_999 - Buffer.byteLength(JSON.stringify(frame));
  frame.data.prompt += 'x'.repeat(padding);
  assert.equal(frameFits(frame), true);
  frame.data.prompt += 'x';
  assert.equal(frameFits(frame), false);
  const sent = [];
  const port = fakePort((value) => sent.push(value));
  const connection = openNativeConnection(port, () => {});
  await assert.rejects(connection.request(frame.type, frame.data), { code: 'frame_limit' });
  assert.deepEqual(sent, []);
  const hello = connection.request('hello', {});
  assert.equal(sent[0].id, 1);
  port.receive({ v: 1, id: 1, type: 'result', data: {} });
  await hello;
  connection.close();
});

test('最後の翻訳ポートの切断後、同じ試行へ再接続すると処理終了を待たずに取消を受け取る', async (t) => {
  let connect;
  const oldChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = oldChrome; });
  globalThis.chrome = {
    runtime: { id: 'extension', onConnect: { addListener(fn) { connect = fn; } } },
    offscreen: { hasDocument: async () => false },
  };
  const work = Promise.withResolvers();
  let runs = 0;
  listenForTranslations((_message, _sender, _key, publish) => {
    runs++;
    publish({ type: MSG.TRANSLATION_ACCEPTED });
    return work.promise;
  });
  const operation = { documentId: 'document', id: 'operation', attempt: 1 };
  const attach = (updates) => {
    const port = { ...fakePort((data) => updates.push(data)), name: TRANSLATION_PORT,
      sender: { id: 'extension', documentId: 'sender' } };
    connect(port);
    port.receive({ type: MSG.TRANSLATE_ONE, operation });
    return port;
  };
  const first = [];
  attach(first).lose();
  assert.equal(first[0].type, MSG.TRANSLATION_ACCEPTED);
  const resumed = [];
  const port = attach(resumed);
  assert.deepEqual(resumed, [{ ok: false, cancelled: true, operation }]);
  work.resolve({ ok: true });
  await new Promise(setImmediate);
  assert.equal(resumed.length, 1);
  assert.equal(runs, 1);
  port.lose();
});

test('破損モデルの再取得は照合から取得に切り替わった後も無応答期限を更新する', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const port = fakePort((message) => sent.push(message));
  const connection = openNativeConnection(port, () => {});
  connection.hello = { maxParallel: 16 };
  t.after(() => connection.close());
  const model = MODELS['0.8B'];
  const seen = [];
  const native = createNativeEngine({
    connect: () => connection, files: { withCopy: async () => false },
    withBrowserReleased: (_signal, prepare) => prepare(), report: (data) => seen.push([data.stage, data.loaded]),
    prepared() {},
  });
  const task = native({ model: model.name, parallel: 1, ubatch: 512, prompt: 'Text' }, new AbortController().signal, () => {});
  const reply = (type, data) => port.receive({ v: 1, id: sent.at(-1).id, type, data });
  await new Promise(setImmediate);
  reply('result', { state: 'uploadRequired' });
  await new Promise(setImmediate);
  assert.equal(sent.at(-1).data.source, 'download');
  reply('progress', { stage: 'verify', loaded: model.size, total: model.size });
  t.mock.timers.tick(30_000);
  reply('progress', { stage: 'download', loaded: 1, total: model.size });
  t.mock.timers.tick(30_000);
  reply('progress', { stage: 'download', loaded: 2, total: model.size });
  reply('progress', { stage: 'verify', loaded: model.size, total: model.size });
  assert.deepEqual(seen, [['verify', model.size], ['download', 1], ['download', 2]]);
  reply('result', { state: 'ready' });
  await new Promise(setImmediate);
  reply('result', { runtimeId: 'runtime', parallel: 1, loadMs: 10 });
  await new Promise(setImmediate);
  reply('result', { completionTokens: 1, genMs: 1 });
  assert.equal((await task).ok, true);
});

test('ネイティブのモデル準備中は新規ブラウザーロードを待たせる', async (t) => {
  const oldChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = oldChrome; });
  const events = [];
  const browserWork = Promise.withResolvers();
  const prepare = Promise.withResolvers();
  let document = true;
  globalThis.chrome = {
    offscreen: {
      hasDocument: async () => document,
      closeDocument: async () => { events.push('close'); document = false; },
      createDocument: async () => { events.push('create'); document = true; },
    },
    runtime: { sendMessage: async ({ requestId }) => {
      events.push(requestId);
      if (requestId === 'old') await browserWork.promise;
      return { ok: true };
    } },
  };
  const old = complete('Text', { requestId: 'old' });
  const native = withBrowserReleased(new AbortController().signal, () => {
    events.push('prepare');
    return prepare.promise;
  });
  const next = complete('Text', { requestId: 'next' });
  await new Promise(setImmediate);
  assert.deepEqual(events, ['old']);
  browserWork.resolve();
  await old;
  await new Promise(setImmediate);
  assert.deepEqual(events, ['old', 'close', 'prepare']);
  prepare.resolve();
  await Promise.all([native, next]);
  assert.deepEqual(events, ['old', 'close', 'prepare', 'create', 'next']);
});

test('ネイティブの起動時間は状態に保持し、翻訳には各要求が準備を待った時間だけを渡す', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const startup = Promise.withResolvers();
  const states = [];
  const connection = {
    hello: { maxParallel: 16 }, signal: new AbortController().signal,
    async request(type) {
      if (type === 'model.ensure') return { state: 'ready' };
      if (type === 'runtime.prepare') return startup.promise;
      assert.equal(type, 'complete');
      return { completionTokens: 1, genMs: 1 };
    },
  };
  const native = createNativeEngine({
    connect: () => connection, withBrowserReleased: (_signal, prepare) => prepare(),
    report() {}, prepared: (data) => states.push(data),
  });
  const run = () => native({ model: '0.8B', parallel: 1, ubatch: 512, prompt: 'Text' },
    new AbortController().signal, () => {});
  const first = run();
  await new Promise(setImmediate);
  now = 90;
  const joined = run();
  await new Promise(setImmediate);
  now = 100;
  startup.resolve({ runtimeId: 'runtime', parallel: 1, loadMs: 80, gpuName: 'Vulkan GPU' });
  assert.equal((await first).loadMs, 100);
  assert.equal((await joined).loadMs, 10);
  assert.equal((await run()).loadMs, 0);
  assert.equal(states[0].loadMs, 80);
  const status = { nativeRuntime: states[0] };
  assert.equal(describeStatus(status), '0.8B を読み込み済み（ネイティブ・GPU：Vulkan GPU・同時1件）');
  assert.equal(canUnloadModel(status), true);
  assert.equal(canUnloadModel({ nativeLoading: true }), true);
  assert.equal(canUnloadModel({ nativeRuntime: null }), false);
});

test('ヘルパーの更新確認は最新10リリースの安定版から win フィードをすべて調べる', async (t) => {
  const oldChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = oldChrome; });
  globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
  const calls = [];
  const feed = (tag, name = 'releases.win.json') => ({ name, browser_download_url: HELPER_RELEASES + '/download/' + tag + '/' + name });
  const recent = feed('v1'), earlier = feed('v2', 'Releases.Win.json');
  const asset = (version, extra = {}) => ({ PackageId: 'MockingwordHelper', Type: 'Full', Version: version, ...extra });
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    if (url === recent.browser_download_url) return { ok: true, json: async () => ({ Assets: [asset('1.0.0'), asset('9.0.0', { PackageId: 'Other' })] }) };
    if (url === earlier.browser_download_url) return { ok: true, json: async () => ({ Assets: [asset('2.0.0'), asset('3.0.0-beta'), asset('4.0.0', { Type: 'Delta' })] }) };
    assert.match(url, /\?per_page=10&page=1$/);
    return { ok: true, json: async () => [
      { assets: [earlier], published_at: '2026-12-01' },
      { assets: [feed('preview')], prerelease: true, published_at: '2026-12-04' },
      { assets: [recent, feed('v1', 'releases.stable.json')], published_at: '2026-12-03' },
      { assets: [feed('other', 'releases.win-x64.json')], published_at: '2026-12-02' },
    ] };
  });
  assert.equal((await checkNativeUpdate(true)).version, '2.0.0');
  assert.deepEqual(calls.slice(1), [recent.browser_download_url, earlier.browser_download_url]);
});

test('Native Messaging v1 は旧 hello の基本機能を使い、必要な任意機能がなければ生成を送らない', async () => {
  const hello = parseHello({ v: 1, helperVersion: '1.0.0', maxParallel: 8 });
  assert.equal(hello.capabilities.size, 0);
  assert.throws(() => parseHello({ v: 2, helperVersion: '1.0.0', maxParallel: 8 }), { code: 'invalid_hello' });
  assert.throws(() => parseHello({ v: 1, helperVersion: '1.0.0', maxParallel: 8, capabilities: [true] }), { code: 'invalid_hello' });
  const sent = [];
  const native = createNativeEngine({
    connect: async () => ({ hello, request: (...args) => sent.push(args) }),
  });
  await assert.rejects(native({ requiredCapabilities: ['future-option'] }, new AbortController().signal), { code: 'capability_missing' });
  assert.deepEqual(sent, []);
});

test('ヘルパー切断で進行中のすべての要求を回収し、2回目はブラウザー内で訳す', async () => {
  const oldChrome = globalThis.chrome;
  const offscreen = [];
  globalThis.chrome = {
    offscreen: { hasDocument: async () => true },
    runtime: { sendMessage: async (message) => { offscreen.push(message); return { ok: true, text: 'ブラウザー内の訳文' }; } },
  };
  const sent = [];
  const port = fakePort((message) => sent.push(message));
  const connection = openNativeConnection(port, () => {});
  configureNative({
    available: async () => true,
    reason: (error) => error.code,
    complete: (_options, signal) => connection.request('complete', {}, { signal }),
  });
  const requestId = 'native-disconnect';
  const options = { requestId, model: '0.8B', nativeHelper: true, device: 'auto' };
  try {
    const running = [1, 2].map(() => complete('Text', { ...options, operation: { attempt: 1 } }));
    await new Promise(setImmediate);
    assert.equal(connection.pending, 2);
    const failures = running.map((task) => assert.rejects(task, NativeFallback));
    port.lose();
    await Promise.all(failures);
    assert.equal(connection.pending, 0);
    assert.deepEqual(offscreen, []);
    const result = await complete('Text', { ...options, operation: { attempt: 2 } });
    assert.equal(result.text, 'ブラウザー内の訳文');
    assert.equal(offscreen[0].operation.attempt, 2);
    assert.equal(sent.length, 2);
  } finally {
    configureNative(undefined);
    globalThis.chrome = oldChrome;
  }
});

test('OPFS コピーは ACK の確認まで次のチャンクを読まず、不正なオフセットは転送を中断する', async () => {
  const model = { name: '0.8B', size: MODEL_CHUNK_SIZE + 4 };
  const events = [];
  let ack;
  const request = async (type, data) => {
    events.push([type, data.offset]);
    if (type === 'model.upload.begin') return { state: 'uploading', uploadId: 'upload', nextOffset: 0 };
    if (type === 'model.upload.chunk') return new Promise((resolve) => { ack = resolve; });
    if (type === 'model.upload.end') return { state: 'ready' };
  };
  const read = (_name, offset, size) => {
    events.push(['read', offset]);
    return { ok: true, bytes: 'A'.repeat(Math.ceil(size / 3) * 4) };
  };
  const copy = copyModel(request, model, read, ({ loaded }) => events.push(['progress', loaded]), new AbortController().signal);
  await new Promise(setImmediate);
  assert.deepEqual(events.map(([type]) => type), ['model.upload.begin', 'read', 'model.upload.chunk']);
  ack({ nextOffset: MODEL_CHUNK_SIZE });
  await new Promise(setImmediate);
  assert.deepEqual(events.slice(-3), [['progress', MODEL_CHUNK_SIZE], ['read', MODEL_CHUNK_SIZE], ['model.upload.chunk', MODEL_CHUNK_SIZE]]);
  ack({ nextOffset: MODEL_CHUNK_SIZE + 3 });
  await assert.rejects(copy, { code: 'invalid_response' });
  assert.equal(events.at(-1)[0], 'model.upload.abort');
});

test('呼び出し元は切替と切断が重なっても一度だけ再送し、旧試行の途中と結果を破棄する', async () => {
  const ports = [];
  const messages = [];
  const progress = [];
  const retries = [];
  const request = requestTranslation(() => {
    const port = fakePort((message) => messages.push(message));
    ports.push(port);
    return port;
  }, { type: MSG.TRANSLATE_ONE, text: 'Text' }, {
    onProgress: ({ text }) => progress.push(text),
    onRetry: (reason) => retries.push(reason),
  });
  const first = messages[0].operation;
  ports[0].receive({ type: MSG.TRANSLATION_ACCEPTED, operation: first, model: '2B' });
  ports[0].receive({ type: MSG.TEXT_PARTIAL, operation: first, text: '最初の途中' });
  ports[0].receive({ type: MSG.TRANSLATION_RETRY, operation: first, reason: '切断' });
  ports[0].lose();
  ports[0].receive({ ok: true, operation: first, text: '古い結果' });
  ports[0].receive({ type: MSG.TEXT_PARTIAL, operation: first, text: '古い途中' });
  const second = messages[1].operation;
  assert.deepEqual(second, { ...first, attempt: 2 });
  assert.equal(messages[1].model, '2B');
  ports[1].receive({ type: MSG.TEXT_PARTIAL, operation: second, text: '再送の途中' });
  ports[1].receive({ ok: true, operation: second, text: '確定した訳文' });
  ports[1].lose();
  assert.deepEqual(retries, ['切断']);
  assert.deepEqual(progress, ['最初の途中', '再送の途中']);
  assert.equal(messages.length, 2);
  assert.equal((await request.result).text, '確定した訳文');
});

test('ブラウザー内モデルは固定 URL の容量を数え、全体を開かず指定範囲だけを読む', async () => {
  const model = MODELS['0.8B'];
  const sizes = new Map([[model.url, model.size], [MODELS['2B'].url, 12]]);
  const ranges = [];
  const files = modelFiles({
    getNameFromURL: async (url) => url,
    getSize: async (url) => sizes.get(url) ?? -1,
    readMetadata: async (url) => ({ originalURL: url, originalSize: sizes.get(url) }),
    delete: async (url) => sizes.delete(url),
    open: async (url) => ({
      size: sizes.get(url),
      slice(start, end) {
        ranges.push([start, end]);
        return new Blob([new Uint8Array([97, 98, 99])]);
      },
    }),
  });
  assert.deepEqual((await files.list()).models, [
    { name: '0.8B', bytes: model.size, complete: true },
    { name: '2B', bytes: 12, complete: false },
  ]);
  assert.deepEqual(await files.read('0.8B', model.size - 3, 3), { ok: true, bytes: 'YWJj' });
  assert.deepEqual(await files.read('2B', 0, 3), { ok: false });
  assert.deepEqual(ranges, [[model.size - 3, model.size]]);
  await assert.rejects(files.read('0.8B', 0, MODEL_CHUNK_SIZE + 1));
  assert.deepEqual((await files.remove('0.8B')).models, [
    { name: '0.8B', bytes: 0, complete: false },
    { name: '2B', bytes: 12, complete: false },
  ]);
});

test('v1 の基本翻訳はロードを共有し、ヘルパーの同時実行上限とデルタの順序を守る', async () => {
  const requests = [];
  const port = fakePort((frame) => {
    requests.push(frame);
    const reply = (type, data) => port.receive({ v: 1, id: frame.id, type, data });
    if (frame.type === 'model.ensure') reply('result', { state: 'ready' });
    if (frame.type === 'runtime.prepare') reply('result', { runtimeId: 'model', parallel: 2, loadMs: 5, gpuName: 'Vulkan test' });
    if (frame.type === 'complete') {
      reply('delta', { seq: 1, text: '訳', completionTokens: 1 });
      reply('delta', { seq: 2, text: '文', completionTokens: 2 });
      reply('result', { completionTokens: 2, genMs: 8 });
    }
  });
  const connection = openNativeConnection(port, () => {});
  connection.hello = parseHello({ v: 1, helperVersion: '1.2.3', maxParallel: 2 });
  const loaded = [];
  const completeNative = createNativeEngine({
    connect: async () => connection,
    withBrowserReleased: (_signal, prepare) => prepare(),
    prepared: (runtime) => loaded.push(runtime),
  });
  const streams = [[], []];
  const results = await Promise.all(streams.map((chunks) => completeNative({
    model: '0.8B', parallel: 8, ubatch: 512, prompt: 'Text', maxTokens: 32, lines: 1, sourceChars: 4, stop: [],
  }, new AbortController().signal, (text) => chunks.push(text))));
  assert.deepEqual(requests.map(({ type }) => type), ['model.ensure', 'runtime.prepare', 'complete', 'complete']);
  assert.equal(requests[1].data.parallel, 2);
  assert.equal(loaded[0].gpuName, 'Vulkan test');
  assert.deepEqual(results.map(({ text }) => text), ['訳文', '訳文']);
  assert.deepEqual(streams, [['訳', '訳文'], ['訳', '訳文']]);
  connection.close();
});

test('ローカル読み込み拡張 ID の判定と許可スクリプト生成はストア版と不正値を除外する', () => {
  const localId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.equal(isLocalExtensionId(STORE_EXTENSION_ID), false);
  assert.equal(isLocalExtensionId(localId), true);
  assert.equal(isLocalExtensionId('invalid-id'), false);
  assert.equal(isLocalExtensionId('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;'), false);
  assert.equal(buildAllowOriginCommand(STORE_EXTENSION_ID), null);
  assert.equal(buildAllowOriginCmdScript('bad'), null);
  assert.match(buildAllowOriginCommand(localId), new RegExp(`--allow-origin ${localId}$`));
  assert.match(buildResetOriginsCommand(), /--reset-origins$/);
  const script = buildAllowOriginCmdScript(localId);
  assert.ok(script.includes('MockingwordUpdater.exe'));
  assert.ok(script.includes(`--allow-origin ${localId}`));
  assert.ok(script.includes('\r\n'));
});
