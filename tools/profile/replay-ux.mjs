import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LOG_TAG } from '../../extension/shared/messages.js';
import { message, sleep } from '../lib/browser.mjs';
import { readMhtml } from '../lib/mhtml.mjs';
import { openReplayPage, readMockingwordPairs } from '../lib/replay-page.mjs';
import { qualityStats } from './replay-quality.mjs';
import { installUxRecorder } from './replay-ux-dom.mjs';
import { mockingwordObservation, sakuttoObservation } from './replay-ux-observation.mjs';
import { analyzeUx, answerAt, dispatchDiagnostics, revertedUxItems, sentenceTimes, summarizeUxRuns, taskTimings, unchangedUxItems } from './replay-ux-analysis.mjs';
import { browserStatus, launchUx, prepareMockVariant, prepareSakutto, prepareUxModels, setupUx, startUxTranslation } from './replay-ux-adapters.mjs';

const source = fileURLToPath(new URL('../../extension/', import.meta.url));
const files = { github: 'github-typescript-9998.mhtml', mdn: 'mdn-gpuadapter.mhtml', w3c: 'w3c-proposal.mhtml', wikipedia: 'wikipedia-ko.mhtml' };
const variantNames = ['default', 'sakutto'];
const legacy = { width: 1200, height: 800 };
const snapshot = 'window.__uxReplay.snapshot()';
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const fmt = (value) => value === null ? '未到達' : `${(value / 1000).toFixed(2)}秒`;

function pickList(value, valid, title) {
  if (!value) return valid;
  const list = value.split(',');
  if (list.some((id) => !valid.includes(id)) || new Set(list).size !== list.length) throw new Error(`${title}は ${valid.join(', ')} から重複なく選んでください`);
  return list;
}

function positive(value, title) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${title}は正の整数で指定してください`);
  return Number(value);
}

async function mockingwordContext(browser, page) {
  const contextId = await browser.waitFor(async () => {
    for (const context of page.contexts.values()) {
      if (context.auxData?.type !== 'isolated' || context.auxData.frameId !== page.frameId) continue;
      if (await browser.eval(page.session, `globalThis.chrome?.runtime?.id === ${JSON.stringify(browser.extensionId)}`, context.id)) return context.id;
    }
  }, 3000, 50);
  if (!contextId) throw new Error('Mockingword のコンテンツスクリプトの状態を読み取れません');
  return contextId;
}

async function openUxPage(browser, testCase, adapter, onConsole, readMockingwordState = false) {
  const page = await openReplayPage(browser, testCase.fixture, { viewport: testCase.viewport, onConsole });
  try {
    const window = await browser.send('Browser.getWindowForTarget', { targetId: page.targetId });
    if (!testCase.viewport && window.bounds.windowState !== 'maximized') {
      await browser.send('Browser.setWindowBounds', { windowId: window.windowId, bounds: { windowState: 'maximized' } });
      await browser.eval(page.session, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    }
    const bounds = (await browser.send('Browser.getWindowBounds', { windowId: window.windowId })).bounds;
    if (!testCase.viewport && bounds.windowState !== 'maximized') throw new Error('ブラウザーを最大化できません');
    await browser.eval(page.session, 'scrollTo({top:0, left:0, behavior:"instant"})');
    const contextId = readMockingwordState ? await mockingwordContext(browser, page) : undefined;
    const state = readMockingwordState ? `(await import(chrome.runtime.getURL('page/state.js'))).state` : '';
    const inventory = await browser.eval(page.session,
      `(async () => (${installUxRecorder.toString()})((${adapter.toString()})(${state}), ${JSON.stringify(testCase.task ?? null)}))()`, contextId);
    if (!inventory.total || !inventory.screen) throw new Error('訳す対象が無いか、初期画面に収まっていません');
    const actual = inventory.metadata.viewport.join('x');
    const expected = testCase.viewport ? `${testCase.viewport.width}x${testCase.viewport.height}` : testCase.maxViewport;
    if (expected && actual !== expected) throw new Error(`ビューポートが指定と一致しません：${actual}（指定：${expected}）`);
    return { ...page, inventory, bounds, contextId };
  } catch (error) {
    await page.close();
    throw error;
  }
}

function signature(result) {
  const { viewport, devicePixelRatio, charset } = result.metadata;
  return hash(JSON.stringify([viewport, devicePixelRatio, charset,
    result.inventory.map(({ tag, source, initial, lead, collapsed }) => [tag, source, initial, lead, collapsed])]));
}

async function measure(testCase, variant, models, parallel, timeoutMs) {
  const launchedAt = Date.now();
  const browser = await launchUx(variant, testCase.viewport);
  try {
    const version = await browser.send('Browser.getVersion');
    const gpu = (await browser.send('SystemInfo.getInfo')).gpu.devices;
    const model = await setupUx(browser, variant, models, parallel);
    const status = await browserStatus(browser, variant, parallel);
    if (variant.sakutto) {
      if (await message(browser, { type: 'cache:clear' }) !== true) throw new Error('sakutto の訳文キャッシュを消去できません');
    } else {
      if (!(await message(browser, { type: 'cache-clear' }))?.ok) throw new Error('Mockingword の訳文キャッシュを消去できません');
      await browser.eval(browser.ext, 'chrome.storage.sync.set({debugLog:true})');
      await message(browser, { type: 'logs-clear' });
    }
    const consoles = [];
    const adapter = variant.sakutto ? sakuttoObservation : mockingwordObservation;
    const page = await openUxPage(browser, testCase, adapter,
      (entry) => { if (entry.text.startsWith(LOG_TAG)) consoles.push(entry); }, !variant.sakutto);
    try {
      const point = async (which) => {
        const pos = await browser.eval(page.session, `window.__uxReplay.point(${JSON.stringify(which)})`, page.contextId);
        await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos }, page.session);
      };
      if (testCase.task?.pointer) {
        await point('opening');
        await sleep(400);
      }
      await startUxTranslation(browser, variant, page);
      let action;
      if (testCase.task) {
        const evaluate = (expression) => browser.eval(page.session, expression, page.contextId);
        const read = await browser.waitFor(async () => {
          const row = await evaluate('window.__uxReplay.opening()');
          return testCase.task.openingTerms ? answerAt(row.displayChanges, testCase.task.openingTerms) : sentenceTimes(row).viewport;
        }, timeoutMs, 40);
        if (!read) throw new Error('操作前の本文の第1文に到達しませんでした');
        action = await evaluate('window.__uxReplay.navigate()');
        if (action.click) {
          await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...action.click }, page.session);
          for (const type of ['mousePressed', 'mouseReleased']) {
            await browser.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...action.click }, page.session);
          }
        }
        const arrival = await browser.waitFor(async () => {
          const seen = await evaluate('window.__uxReplay.arrival()');
          return seen.visible && (testCase.task.anchor ? seen.hash === testCase.task.anchor : seen.y !== action.before) && seen;
        }, 3000, 20);
        if (!arrival) throw new Error('操作後の目的の本文が画面に現れませんでした');
        action.arrival = arrival;
        action.openingAt = read;
        if (testCase.task.pointer) await point('destination');
      }
      const native = await browser.waitFor(async () => variant.sakutto
        ? browser.eval(page.session, `(() => {
          const {sakuttoState: state, sakuttoProgress: progress} = document.documentElement.dataset;
          return ['translated','partial'].includes(state) && progress && !progress.endsWith('/0') ? {state, progress} : null;
        })()`)
        : consoles.find((entry) => entry.text.includes('全体の訳し終わり')), timeoutMs, 80);
      await sleep(350);
      const record = await browser.eval(page.session, snapshot, page.contextId);
      const ux = analyzeUx(record);
      let taskResult;
      if (action) {
        const dest = record.inventory.find((r) => r.source.startsWith(testCase.task.destination));
        taskResult = { ...testCase.task, ...action, ...taskTimings(record.startAt, dest, action, testCase.task.answerTerms),
          outputs: await browser.eval(page.session, 'window.__uxReplay.targetOutputs()', page.contextId) };
      }
      const traces = variant.sakutto ? [] : (await message(browser, { type: 'logs-get' })).logs;
      const browserGenerated = traces.some((event) => event.acquiredAt);
      if (variant.helper && browserGenerated) throw new Error('ネイティブの計測中にブラウザー内で翻訳しました');
      if (!variant.sakutto && (!traces.some((event) => event.event === '送信対象選択') || (!variant.helper && !browserGenerated))) {
        throw new Error('Mockingword の送信・生成の診断ログを取得できません');
      }
      const nativePairs = variant.sakutto ? [] : await readMockingwordPairs(browser, page.session);
      const mockingword = variant.sakutto ? null : qualityStats(nativePairs, traces, variant);
      if (variant.helper && mockingword.cutGenerations === null) {
        throw new Error('ネイティブの生成結果が不足しているため打ち切りを判定できません');
      }
      const pairs = record.inventory.map((row) => ({ source: row.source, translation: row.rendered }));
      const finalStatus = await browserStatus(browser, variant, parallel);
      if (finalStatus.parallel !== status.parallel || (variant.helper && finalStatus.runtimeId !== status.runtimeId)) {
        throw new Error('計測中に翻訳の実行条件が変わりました');
      }
      model.assertHealthy();
      return { case: testCase.id, variant: variant.name, fixtureUrl: testCase.fixture.main, fixtureSha256: testCase.sha256,
        inventorySha256: signature(record), version, extensionVersion: variant.version, gpu, model: model.snapshot(), status, finalStatus, bounds: page.bounds,
        wallMs: Date.now() - launchedAt, native: native || null, record, ux, traces, taskResult,
        run: { totalMs: ux.totalMs, pairs }, quality: { unchanged: unchangedUxItems(record.inventory), reverted: revertedUxItems(record.inventory),
          unmapped: record.inventory.filter((row) => row.completeAt !== null && !row.evidence.output).map(({ id, tag, source }) => ({ id, tag, source })),
          mockingword },
        dispatch: variant.sakutto || variant.helper ? null : dispatchDiagnostics(traces, record.startAt, record.observedAt, status.parallel) };
    } finally { await page.close(); }
  } finally { await browser.close(); }
}

export async function runUxReplay(args) {
  const { values } = parseArgs({ args, options: {
    fixtures: { type: 'string' }, out: { type: 'string' }, pages: { type: 'string' }, variants: { type: 'string' },
    rounds: { type: 'string', default: '5' }, parallel: { type: 'string', default: '8' }, timeout: { type: 'string', default: '180' },
    sakutto: { type: 'string' }, 'sakutto-model': { type: 'string' }, inventory: { type: 'boolean' },
    baseline: { type: 'string' }, candidate: { type: 'string' }, 'native-manifest': { type: 'string' }, 'reading-tasks': { type: 'string' },
    'max-only': { type: 'boolean' }, 'max-viewport': { type: 'string' },
    'extra-parallel': { type: 'string' }, 'extra-parallel-pages': { type: 'string' },
  } });
  if (!values.fixtures || !values.out) throw new Error('--fixtures と --out を指定してください（docs/13_ページ翻訳のUX計測.md）');
  const names = values.inventory ? [] : pickList(values.variants, values.baseline ? [...variantNames, 'baseline'] : variantNames, '条件');
  const includesSakutto = names.includes('sakutto');
  const nativeKey = values['native-manifest'] && JSON.parse(fs.readFileSync(values['native-manifest'], 'utf8')).key;
  if (values['native-manifest'] && (!nativeKey || includesSakutto)) throw new Error('ネイティブ比較には許可済みIDの公開鍵を含むmanifestとMockingwordの条件を指定してください');
  if (includesSakutto && (!values.sakutto || !values['sakutto-model'])) throw new Error('sakutto の条件では --sakutto と --sakutto-model が必要です');
  const rounds = positive(values.rounds, '回数');
  const parallel = positive(values.parallel, '同時実行数');
  const extraParallel = values['extra-parallel'] ? positive(values['extra-parallel'], '追加の同時実行数') : null;
  const extraPages = values['extra-parallel-pages'] ? pickList(values['extra-parallel-pages'], Object.keys(files), '追加条件のページ') : [];
  const maxViewport = values['max-viewport'];
  if (maxViewport && !/^[1-9]\d*x[1-9]\d*$/.test(maxViewport)) throw new Error('--max-viewport は幅x高さで指定してください');
  if (extraParallel !== null && (!extraPages.length || !names.includes('default') || extraParallel === parallel)
    || extraPages.length && extraParallel === null) throw new Error('追加条件には default と、異なる同時実行数、対象ページを指定してください');
  const timeoutMs = positive(values.timeout, '制限時間（秒）') * 1000;
  const tasks = values['reading-tasks'] && JSON.parse(fs.readFileSync(values['reading-tasks'], 'utf8'));
  const cases = pickList(values.pages, Object.keys(files), 'ページ').flatMap((id) => {
    const file = path.join(values.fixtures, files[id]);
    const fixture = readMhtml(file);
    const sha256 = hash(fs.readFileSync(file));
    if (!fixture.parts.has(fixture.main)) throw new Error(`${files[id]} のページ本文がありません`);
    console.log(`${id} の保存ページ：${fixture.main}（${files[id]}）`);
    const task = tasks?.[id];
    if (tasks && (!task?.opening || !task.destination)) throw new Error(id + ' の操作条件がありません');
    for (const terms of [task?.openingTerms, task?.answerTerms]) {
      if (terms !== undefined && (!Array.isArray(terms) || !terms.length || terms.some((synonyms) =>
        !Array.isArray(synonyms) || !synonyms.length || synonyms.some((term) => typeof term !== 'string' || !term.trim())))) {
        throw new Error(id + ' の判定語は、空でない言い換えの配列で指定してください');
      }
    }
    const viewport = task?.viewport;
    if (viewport && ![viewport.width, viewport.height].every((v) => Number.isSafeInteger(v) && v > 0)) {
      throw new Error(id + ' のビューポートには正の整数の幅と高さが必要です');
    }
    const main = { id, fixture, sha256, viewport: viewport ?? null, maxViewport, task };
    if (viewport) return [main];
    return id === 'github' && !values['max-only'] ? [main, { ...main, id: 'github-1200x800', viewport: legacy }] : [main];
  });
  const out = path.resolve(values.out);
  fs.mkdirSync(out, { recursive: true });
  if (fs.readdirSync(out).length) throw new Error('別の計測結果と混ぜないため、空の出力先を指定してください');
  if (values.inventory) {
    const browser = await launchUx({ extension: source });
    try {
      for (const testCase of cases) {
        const page = await openUxPage(browser, testCase, mockingwordObservation);
        try {
          const record = await browser.eval(page.session, snapshot);
          json(path.join(out, `${testCase.id}.json`), { fixtureSha256: testCase.sha256, bounds: page.bounds, ...page.inventory, record });
          console.log(`${testCase.id}：${page.inventory.total}件（初期画面${page.inventory.screen}、非表示${page.inventory.hidden}、閉じた details ${page.inventory.collapsed}）、${page.inventory.metadata.viewport.join('×')}`);
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mockingword-ux-'));
  try {
    const baseVariants = names.map((name) => name === 'sakutto' ? prepareSakutto(values.sakutto)
      : prepareMockVariant(name === 'baseline' ? path.resolve(values.baseline) : path.resolve(values.candidate ?? source), name, tempRoot, nativeKey));
    const models = await prepareUxModels({ mock: names.some((name) => name !== 'sakutto'), source,
      sakuttoFile: includesSakutto ? values['sakutto-model'] : null });
    const suite = {};
    for (const testCase of cases) {
      const variants = [...baseVariants];
      if (extraPages.includes(testCase.id)) variants.push({ ...baseVariants.find((variant) => variant.name === 'default'),
        name: `default-${extraParallel}`, parallel: extraParallel });
      const results = Object.fromEntries(variants.map(({ name }) => [name, []]));
      let expected;
      for (let round = 0; round < rounds; round++) {
        for (let index = 0; index < variants.length; index++) {
          const variant = variants[(index + round) % variants.length];
          console.log(`${testCase.id} ${variant.name} ${round + 1}/${rounds}回目を開始`);
          const result = await measure(testCase, variant, models, variant.parallel ?? parallel, timeoutMs);
          json(path.join(out, `${testCase.id}-${variant.name}-${round + 1}.json`), result);
          expected ??= result.inventorySha256;
          if (result.inventorySha256 !== expected) throw new Error(`${testCase.id} の画面設定または分母が一致しません。原始結果を確認してください`);
          results[variant.name].push(result);
          const { all } = result.ux.counts;
          if (result.taskResult) {
            const t = result.taskResult;
            console.log(`  最初の情報 ${fmt(t.openingMs)}・移動後の第1文 ${fmt(t.afterActionMs)}・目的の答え ${fmt(t.answerMs)}`);
          }
          console.log(`  最初の文 ${fmt(result.ux.firstViewportSentenceMs)}・画面内の各段落 ${fmt(result.ux.initialParagraphReadMs)}・スクロール後の各段落 ${fmt(result.ux.scrolledParagraphReadMs)}・全体の完了 ${fmt(result.ux.totalMs)}・網羅 ${all.translated}/${all.total}・原文と同じ ${result.quality.unchanged.count}件${result.native ? '' : '・拡張の終了通知なし'}`);
        }
      }
      suite[testCase.id] = summarizeUxRuns(results);
      json(path.join(out, 'summary.json'), suite);
    }
  } finally {
    const resolved = fs.realpathSync(tempRoot);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('mockingword-ux-')) throw new Error('計測用コピーの削除先が一時フォルダーにありません');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}
