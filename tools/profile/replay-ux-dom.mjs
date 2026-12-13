export function installUxRecorder(adapter, task) {
  const boundary = 'body, main, article, section, header, footer, nav, aside, div, p, h1, h2, h3, h4, h5, h6, [role=heading], li, dt, dd, th, td, blockquote, figcaption, caption, summary, button, label, [role=menuitem], [role=tab]';
  const excluded = 'script, style, template, noscript, svg, math, pre, code, kbd, samp, textarea, select, input, [contenteditable=true]';
  const excludedOriginal = new WeakSet(document.querySelectorAll('[translate=no]'));
  const heading = 'h1, h2, h3, h4, h5, h6, [role=heading]';
  const main = 'main, article, [role=main]';
  const navigation = 'nav, aside, footer, [role=navigation], [role=menu]';
  const norm = (value) => value.replace(/\s+/gu, ' ').trim();
  const kana = /[\u3041-\u3096\u30a1-\u30fa]/u;
  const sourceLanguage = /\p{Script=Latin}{2,}|\p{Script=Hangul}{2,}/u;
  const sourceLetter = /\p{Script=Latin}|\p{Script=Hangul}/u;
  const now = () => performance.timeOrigin + performance.now();
  const blocks = [...document.querySelectorAll(boundary)];
  const originalBlocks = new WeakSet(blocks);
  const entries = new Map();
  const range = document.createRange();

  function collectGroups(element, translated) {
    const groups = new Map();
    const hiddenOriginal = translated && adapter.original;
    if (!element.isConnected || element.closest(excluded) || (hiddenOriginal && element.closest(hiddenOriginal))) return groups;
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      if (excludedOriginal.has(ancestor)) return groups;
    }
    let nodes = [];
    groups.set(element, nodes);
    function scan(parent) {
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) nodes.push(child);
        else if (child.nodeType === Node.ELEMENT_NODE) {
          if (originalBlocks.has(child)) {
            nodes = [];
            groups.set(child, nodes);
          } else if (!child.matches(boundary) && !child.matches(excluded) && !excludedOriginal.has(child)
            && !(hiddenOriginal && child.matches(hiddenOriginal))) scan(child);
        }
      }
    }
    scan(element);
    return groups;
  }

  function visibility(nodes, opacityProperty = true) {
    let shown = false;
    for (const node of nodes) {
      if (!norm(node.data)) continue;
      const element = node.parentElement;
      let box = element;
      while (box && getComputedStyle(box).display === 'contents') box = box.parentElement;
      if (!box?.checkVisibility({ opacityProperty, visibilityProperty: true })) continue;
      const disclosure = element.closest('details:not([open])');
      if (disclosure && !disclosure.querySelector(':scope > summary')?.contains(element)) continue;
      if (element.closest('.sr-only, .visually-hidden')) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width <= 1 || rect.height <= 1) continue;
        shown = true;
        if (rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth) return 'viewport';
      }
    }
    return shown ? 'shown' : 'hidden';
  }

  const inventory = [];
  const sections = new Map();
  const readText = (nodes) => norm(nodes.map((node) => node.data).join(''));
  for (const element of blocks) {
    for (const [anchor, nodes] of collectGroups(element, false)) {
      const source = readText(nodes);
      if (!sourceLanguage.test(source) || kana.test(source)) continue;
      const initial = visibility(nodes);
      const paragraph = element.matches('p');
      const section = element.closest(main) ?? document.body;
      let lead = false;
      if (!element.closest(navigation) && initial !== 'hidden') {
        if (element.matches(heading)) { sections.set(section, true); lead = true; }
        else if (paragraph && sections.get(section)) { sections.set(section, false); lead = true; }
      }
      const row = { id: inventory.length + 1, source, initial, lead, paragraph, tag: element.localName,
        collapsed: nodes.some((node) => {
          const disclosure = node.parentElement.closest('details:not([open])');
          return disclosure && !disclosure.querySelector(':scope > summary')?.contains(node);
        }), rendered: source, displayChanges: [], completeAt: null, afterScroll: false };
      const sourceFragments = nodes.filter((node) => sourceLetter.test(node.data));
      const fragments = sourceFragments.filter((node) => !node.parentElement.closest('.notranslate'));
      inventory.push(row);
      if (!entries.has(element)) entries.set(element, []);
      entries.get(element).push({ row, fragments, anchor, notranslate: sourceFragments.length - fragments.length });
    }
  }

  const metadata = { viewport: [innerWidth, innerHeight], screen: [screen.width, screen.height],
    available: [screen.availWidth, screen.availHeight], devicePixelRatio, windowPosition: [screenX, screenY],
    charset: document.characterSet, title: document.title, height: document.documentElement.scrollHeight };
  const initialScreen = inventory.filter((row) => row.initial === 'viewport');
  // 対象は翻訳前に決める。訳文の揺れやスクロール後の並びで別の段落を数えない。
  function target(prefix) {
    const matches = [...entries].flatMap(([element, records]) => records.filter(({ row }) => row.source.startsWith(prefix))
      .map(({ row, anchor }) => ({ element, row, anchor })));
    if (!prefix || matches.length !== 1) throw new Error('読みたい項目を一意に特定できません');
    return matches[0];
  }
  const opening = task && target(task.opening);
  const destination = task && target(task.destination);
  if (opening && opening.row.initial !== 'viewport') throw new Error('読み始める項目が画面外です');
  const events = [];
  const waiting = new Set();
  let framePending = false;
  let startAt = null;
  let scroll = null;
  let scrollAttempted = false;
  function updateRow({ row, fragments, notranslate }, nodes, at) {
    const rendered = readText(nodes);
    if (rendered !== row.rendered) {
      row.rendered = rendered;
      // DOMに訳文が現れた位置を、その直後に始まるフェードの不透明度とは独立に記録する。
      row.displayChanges.push({ at, text: rendered, position: visibility(nodes, false) });
    }
    const evidence = fragments.map((node) => node.isConnected ? adapter.inspect(node) : { marked: false, applied: false });
    const applied = evidence.filter((entry) => entry.applied).length;
    const marked = evidence.filter((entry) => entry.marked).length;
    const output = adapter.hasOutput(nodes);
    const complete = applied > 0 && applied === fragments.length;
    row.evidence = { applied, marked, total: fragments.length, notranslate, output };
    if (output && (applied < marked || nodes.some((node) => adapter.isPreview?.(node)))) row.firstUnconfirmedPaintAt ??= at;
    if (complete !== (row.completeAt !== null)) {
      row.completeAt = complete ? at : null;
      events.push({ at, id: row.id, complete });
    }
  }
  function update(element, at) {
    const groups = collectGroups(element, true);
    let provisional = false;
    for (const entry of entries.get(element)) {
      updateRow(entry, groups.get(entry.anchor) ?? [], at);
      const { applied, marked } = entry.row.evidence;
      provisional ||= applied < marked;
    }
    if (!adapter.checkAfterPaint) return;
    if (provisional) waiting.add(element);
    else waiting.delete(element);
    if (waiting.size && !framePending) {
      framePending = true;
      requestAnimationFrame(() => {
        framePending = false;
        const at = now();
        for (const candidate of waiting) update(candidate, at);
        tryScroll();
      });
    }
  }
  function tryScroll() {
    if (task || scrollAttempted || !initialScreen.length || initialScreen.some((row) => row.completeAt === null)) return;
    scrollAttempted = true;
    const before = scrollY;
    const at = now();
    scrollBy({ top: innerHeight, behavior: 'instant' });
    if (scrollY <= before) return;
    scroll = { at, before, after: scrollY };
    for (const [element, records] of entries) {
      const groups = collectGroups(element, true);
      for (const { row, anchor } of records) row.afterScroll = visibility(groups.get(anchor) ?? []) === 'viewport';
    }
  }
  function observe(records) {
    if (startAt === null) return;
    adapter.observe?.(records);
    const affected = new Set();
    const at = now();
    for (const record of records) {
      let element = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
      for (; element; element = element.parentElement) if (entries.has(element)) affected.add(element);
      if (record.type === 'attributes') {
        for (const nested of record.target.querySelectorAll(boundary)) if (entries.has(nested)) affected.add(nested);
      }
      for (const removed of record.removedNodes) {
        if (removed.nodeType !== Node.ELEMENT_NODE || removed.isConnected) continue;
        if (entries.has(removed)) affected.add(removed);
        for (const nested of removed.querySelectorAll(boundary)) if (entries.has(nested)) affected.add(nested);
      }
    }
    for (const element of affected) update(element, at);
    tryScroll();
  }
  const observer = new MutationObserver(observe);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: adapter.attributes, attributeOldValue: true });
  window.__uxReplay = {
    start: () => (startAt = now()),
    opening: () => opening.row,
    targetOutputs() {
      return [opening, destination].map(({ element }) => adapter.outputs(element).map((span) => ({
        text: norm(span.textContent),
        code: [...span.querySelectorAll('code')].map((code) => norm(code.textContent)),
        links: [...span.querySelectorAll('a[href]')].map((a) => a.href),
      })));
    },
    point(which) {
      const { element, anchor } = which === 'opening' ? opening : destination;
      const nodes = collectGroups(element, true).get(anchor) ?? [];
      for (const node of nodes) {
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          const x = Math.max(0, r.left) + 2, y = (r.top + r.bottom) / 2;
          if (r.width > 3 && x < innerWidth && y > 0 && y < innerHeight && element.contains(document.elementFromPoint(x,y))) return { x, y };
        }
      }
      throw new Error('対象の本文にポインターを置けません');
    },
    navigate() {
      const before = scrollY;
      const at = now();
      if (task.anchor) {
        const url = new URL(location.href);
        url.hash = task.anchor;
        for (const link of document.links) {
          if (link.href !== url.href || link.closest('h1,h2,h3,h4,h5,h6')) continue;
          for (const r of link.getClientRects()) {
            const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
            if (link.contains(document.elementFromPoint(x, y))) return { at, before, click: { x, y } };
          }
        }
        throw new Error('画面内でクリックできる目次リンクが見つかりません');
      } else {
        destination.element.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
      return { at, before };
    },
    arrival() {
      const nodes = collectGroups(destination.element, true).get(destination.anchor) ?? [];
      return { at: now(), y: scrollY, hash: location.hash, visible: visibility(nodes, false) === 'viewport', text: readText(nodes) };
    },
    snapshot() {
      const pending = observer.takeRecords();
      if (pending.length) observe(pending);
      const at = now();
      if (startAt !== null) for (const element of entries.keys()) update(element, at);
      return { metadata, startAt, observedAt: at, scroll, inventory, events };
    },
  };
  return { metadata, total: inventory.length, hidden: inventory.filter((row) => row.initial === 'hidden').length,
    collapsed: inventory.filter((row) => row.collapsed).length, screen: initialScreen.length };
}
