import { LOG_SOURCE } from '../../extension/shared/messages.js';
import { sentenceEnds } from '../../extension/shared/sentences.js';
import { generation, overlap } from './replay-timeline.mjs';

const metricCoverage = {
  readingWaitMs: 'paragraphs',
  initialParagraphReadMs: 'initialParagraphs', scrolledParagraphReadMs: 'scrolledParagraphs',
  initialParagraphDoneMs: 'initialParagraphs', scrolledParagraphDoneMs: 'scrolledParagraphs',
  initialViewportMs: 'initial', scrollFollowMs: 'scrolled', headingsAndLeadMs: 'headingsAndLead', shownMs: 'shown',
  totalMs: 'all', firstViewportSentenceMs: 'initial',
};
export const uxMetricKeys = Object.keys(metricCoverage);
const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

function readingWait(initial, scrolled) {
  return Number.isFinite(initial) && Number.isFinite(scrolled) ? initial + scrolled : null;
}

function hasTranslatedSentence(source, display) {
  let start = 0;
  for (const end of sentenceEnds(display)) {
    const sentence = display.slice(start, end).trim();
    if (japanese.test(sentence) && !source.includes(sentence)) return true;
    start = end;
  }
  return false;
}

export function sentenceTimes(row) {
  const changes = row.displayChanges;
  const found = changes.filter(({ text, position }) => position !== 'hidden' && hasTranslatedSentence(row.source, text));
  const fallback = row.paragraph && row.completeAt !== null && row.evidence?.output && !sentenceEnds(row.rendered).length;
  const finalPosition = changes.at(-1)?.position ?? row.initial;
  return {
    readable: found[0]?.at ?? (fallback && finalPosition !== 'hidden' ? row.completeAt : null),
    viewport: found.find(({ position }) => position === 'viewport')?.at ?? (fallback && finalPosition === 'viewport' ? row.completeAt : null),
  };
}

/** 欲しい情報を表す語が全部、画面内の同じ表示に揃った時刻。各条件には言い換えを指定できる。 */
export function answerAt(changes, terms) {
  return changes.find((c) => c.position === 'viewport' && terms.every(
    (synonyms) => synonyms.some((word) => c.text.includes(word))))?.at ?? null;
}

/** 移動前に訳されていた本文は、移動して実際に見えた時点で初めて読める。 */
export function taskTimings(startAt, dest, action, answerTerms) {
  const { at, text } = action.arrival;
  const changes = [{ at, text, position: 'viewport' }, ...dest.displayChanges.filter((c) => c.at > at)];
  const translatedAt = sentenceTimes({ ...dest, displayChanges: changes }).viewport;
  const openingMs = Math.round(action.openingAt - startAt);
  const afterActionMs = translatedAt === null ? null : Math.round(Math.max(at, translatedAt) - action.at);
  const answeredAt = answerTerms && answerAt(changes, answerTerms);
  const answerMs = Number.isFinite(answeredAt) ? Math.round(answeredAt - action.at) : null;
  return { openingMs, afterActionMs, waitMs: readingWait(openingMs, afterActionMs), answerMs,
    waitToAnswerMs: readingWait(openingMs, answerMs) };
}

export function analyzeUx({ startAt, observedAt, scroll, inventory, events }) {
  const elapsed = (at, origin = startAt) => Math.round(at - origin);
  const latest = (times, origin) => times.length && times.every(Number.isFinite)
    ? Math.max(0, elapsed(Math.max(...times), origin)) : null;
  const finished = (set, origin) => latest(set.map((row) => row.completeAt), origin);
  const initial = inventory.filter((row) => row.initial === 'viewport');
  const shown = inventory.filter((row) => row.initial !== 'hidden');
  const hidden = inventory.filter((row) => row.initial === 'hidden');
  const scrolled = inventory.filter((row) => row.afterScroll);
  const collapsed = inventory.filter((row) => row.collapsed);
  const paragraphs = inventory.filter((row) => row.paragraph);
  const initialParagraphs = initial.filter((row) => row.paragraph);
  const scrolledParagraphs = scrolled.filter((row) => row.paragraph);
  const times = new Map(inventory.map((row) => [row, sentenceTimes(row)]));
  const firstInViewport = [...times.values()].map(({ viewport }) => viewport)
    .filter((at) => at !== null && (!scroll || at <= scroll.at));
  const counts = (set) => ({ translated: set.filter((row) => row.completeAt !== null).length, total: set.length });
  let translated = 0;
  const coverage = [{ ms: 0, translated: 0 }];
  for (const event of events) {
    translated += event.complete ? 1 : -1;
    const ms = elapsed(event.at);
    if (coverage.at(-1).ms === ms) coverage.at(-1).translated = translated;
    else coverage.push({ ms, translated });
  }
  if (coverage.at(-1).ms < elapsed(observedAt)) coverage.push({ ms: elapsed(observedAt), translated });
  const initialParagraphReadMs = latest(initialParagraphs.map((row) => times.get(row).readable));
  const scrolledParagraphReadMs = scroll ? latest(scrolledParagraphs.map((row) => times.get(row).readable), scroll.at) : null;
  return {
    initialParagraphReadMs, scrolledParagraphReadMs,
    readingWaitMs: readingWait(initialParagraphReadMs, scrolledParagraphReadMs),
    initialParagraphDoneMs: finished(initialParagraphs),
    scrolledParagraphDoneMs: scroll ? finished(scrolledParagraphs, scroll.at) : null,
    initialViewportMs: finished(initial), scrollFollowMs: scroll ? finished(scrolled, scroll.at) : null,
    headingsAndLeadMs: finished(initial.filter((row) => row.lead)), shownMs: finished(shown), totalMs: finished(inventory),
    firstViewportSentenceMs: firstInViewport.length ? elapsed(Math.min(...firstInViewport)) : null,
    counts: { all: counts(inventory), hidden: counts(hidden), collapsed: counts(collapsed), shown: counts(shown),
      initial: counts(initial), scrolled: counts(scrolled), headingsAndLead: counts(initial.filter((row) => row.lead)), paragraphs: counts(paragraphs),
      initialParagraphs: counts(initialParagraphs), scrolledParagraphs: counts(scrolledParagraphs) },
    coverage, scroll: scroll ? { ...scroll, ms: elapsed(scroll.at) } : null,
    incomplete: inventory.filter((row) => row.completeAt === null).map((row) => row.id),
  };
}

export function unchangedUxItems(inventory) {
  const items = inventory.filter((row) => row.completeAt !== null && row.evidence.output && row.rendered === row.source)
    .map(({ id, tag, source }) => ({ id, tag, source }));
  return { count: items.length, items };
}

/** 一度訳文が出てから原文に戻った項目。最初の表示が短時間で消えた場合を対訳で追えるようにする。 */
export function revertedUxItems(inventory) {
  const items = [];
  for (const row of inventory) {
    let first;
    for (const change of row.displayChanges) {
      if (change.text === row.source && first) {
        items.push({ id: row.id, position: first.position, durationMs: Math.round(change.at - first.at) });
        break;
      }
      if (change.text !== row.source && japanese.test(change.text)) first ??= change;
    }
  }
  return items;
}

export function dispatchDiagnostics(traces, startAt, observedAt, parallel) {
  const at = (event) => event.pageAt ?? Date.parse(event.time);
  const rel = (time) => +(time - startAt).toFixed(3);
  const generations = traces.filter((event) => event.source === LOG_SOURCE.model && event.startAt &&
    ['生成', '取り消し'].includes(event.event)).map((event) => ({ ...generation(event),
      entered: event.acquiredAt ?? generation(event).entered, end: event.releasedAt ?? generation(event).end,
      genMs: event.genMs ?? null, outcome: event.event }));
  const changes = new Map();
  for (const request of generations) {
    if (request.end <= request.entered) continue;
    changes.set(request.entered, (changes.get(request.entered) ?? 0) + 1);
    changes.set(request.end, (changes.get(request.end) ?? 0) - 1);
  }
  let occupied = 0;
  const occupancy = [[0, 0]];
  for (const [time, delta] of [...changes].sort(([left], [right]) => left - right)) {
    occupied += delta;
    if (delta) occupancy.push([rel(time), occupied]);
  }
  const sends = traces.filter((event) => event.event === '送信').sort((left, right) => at(left) - at(right));
  const replies = traces.filter((event) => ['受信', '取り消し済み', '失敗'].includes(event.event));
  const repliesById = Map.groupBy(replies, (reply) => reply.id);
  const generationsById = Map.groupBy(generations, (request) => request.id);
  const requests = sends.map((send) => ({ id: send.id, sentMs: rel(at(send)), lines: send.lines, screen: send.screen,
    replies: (repliesById.get(send.id) ?? []).map((reply) => ({ atMs: rel(at(reply)), elapsedMs: reply.ms, outcome: reply.event })),
    generations: (generationsById.get(send.id) ?? []).map((request) => ({ acquiredMs: rel(request.entered),
      releasedMs: rel(request.end), genMs: request.genMs, outcome: request.outcome })) }));
  const replyToNextSend = replies.filter((event) => event.pagePending > 0).map((reply) => {
    const next = sends.find((send) => at(send) >= at(reply));
    return { id: reply.id, at: rel(at(reply)), pending: reply.pagePending, next: next?.id ?? null,
      gapMs: next ? +(at(next) - at(reply)).toFixed(3) : null };
  });
  const selection = traces.filter((event) => event.event === '送信対象選択')
    .map((event) => ({ at: rel(event.selectedAt), ms: event.ms, pending: event.pending, selected: event.selected }));
  return { parallel, occupancy, ...overlap(generations.map(({ entered, end }) => ({ start: entered, end })), startAt, observedAt),
    requests, replyToNextSend, selection };
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).toSorted((left, right) => left - right);
  if (!sorted.length) return null;
  const upper = sorted.length >> 1;
  return sorted.length % 2 ? sorted[upper] : (sorted[upper - 1] + sorted[upper]) / 2;
}

function range(values) {
  const measured = values.filter(Number.isFinite);
  return { median: median(measured), min: measured.length ? Math.min(...measured) : null,
    max: measured.length ? Math.max(...measured) : null };
}

export function summarizeUxRuns(results) {
  return Object.fromEntries(Object.entries(results).map(([name, runs]) => [name, {
    rounds: runs.length, nativeCompleted: runs.filter((run) => run.native).length,
    ...(runs.some((run) => run.taskResult) ? { task: Object.fromEntries(
      ['openingMs', 'afterActionMs', 'answerMs', 'waitToAnswerMs'].map((key) => {
        const values = runs.map(({ taskResult: task }) => key === 'waitToAnswerMs'
          ? readingWait(task?.openingMs, task?.answerMs) : task?.[key]);
        return [key, { reached: values.filter(Number.isFinite).length, ...range(values) }];
      })) } : {}),
    coverage: runs.map((run) => run.ux.counts.all),
    ms: Object.fromEntries(uxMetricKeys.map((key) => {
      const values = runs.map(({ ux }) => key === 'readingWaitMs'
        ? readingWait(ux.initialParagraphReadMs, ux.scrolledParagraphReadMs) : ux[key] ?? null);
      const misses = runs.flatMap((run, round) => values[round] === null ? [{ round: round + 1,
        coverage: run.ux.counts[metricCoverage[key]], all: run.ux.counts.all,
        ...(['readingWaitMs', 'scrollFollowMs', 'scrolledParagraphReadMs', 'scrolledParagraphDoneMs'].includes(key) && !run.ux.scroll ? { notScrolled: true } : {}) }] : []);
      return [key, { reached: runs.length - misses.length, ...range(values), misses }];
    })),
    unchanged: range(runs.map((run) => run.quality.unchanged.count)),
    wallMedianMs: median(runs.map((run) => run.wallMs)),
  }]));
}
