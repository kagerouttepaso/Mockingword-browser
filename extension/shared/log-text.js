// 日時とレベルが明示されたログでは、原文どおりに表示するフィールドを翻訳の入力から外す。
// マーカーをまたぐ書式や、通常の文章に出てくる日付・JSONは段落の文脈に残す。
import { MARK_TAG } from './markup.js';

const header = /\[\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:\d\d)?\][ \t]*\[(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\]/gi;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 数値・真偽値・null・UUID だけを値に持つオブジェクト。説明文の入った値は翻訳対象に残す。 */
function machineObject(text) {
  try {
    // ログ表示が途中のフィールドを「...」で省略した場合も、残っている値を調べる。
    const fields = JSON.parse(text.replace(/([,{])\s*\.{3}\s*(?=[,}])/g, '$1"…":null'));
    return Object.values(fields).every((value) => value === null || typeof value === 'number' ||
      typeof value === 'boolean' || (typeof value === 'string' && uuid.test(value)));
  } catch {
    return false;
  }
}

/** 原文のまま写す部分と訳す部分を順に返す。該当するログがなければ null。 */
export function logParts(source) {
  if (!source.includes(']')) return null;
  const spans = [];
  // リンクやインラインコードの内側を分割すると、訳文の一部だけでは元の要素に戻せない。
  let start = 0;
  let depth = 0;
  function scan(end) {
    const plain = source.slice(start, end);
    const headers = [...plain.matchAll(header)];
    headers.forEach((match, i) => {
      const body = match.index + match[0].length;
      spans.push([start + match.index, start + body]);
      const record = plain.slice(body, headers[i + 1]?.index ?? plain.length);
      // 値の後の「← 注釈」「...（説明）」は本文に戻す。メッセージと値を一緒に生成させると、
      // 同じメッセージでも注釈の有無で訳が変わり、述語が落ちることがある。
      const field = /(?:^|\s)(\{[^{}]*\}|[0-9a-f-]{36})(?=\s*(?:$|<-|←|\.{3}|…))/i.exec(record);
      if (field && (uuid.test(field[1]) || (field[1].startsWith('{') && machineObject(field[1])))) {
        const at = start + body + field.index;
        spans.push([at, at + field[0].length]);
      }
    });
  }
  for (const tag of source.matchAll(MARK_TAG)) {
    if (!depth) scan(tag.index);
    if (tag[2] !== 'v') depth += tag[1] ? -1 : 1;
    start = tag.index + tag[0].length;
  }
  if (!depth) scan(source.length);
  if (!spans.length) return null;
  const parts = [];
  let cursor = 0;
  function prose(end) {
    const value = source.slice(cursor, end);
    const text = value.trim();
    if (!/\p{L}/u.test(text.replace(MARK_TAG, ''))) {
      if (value) parts.push({ literal: value });
      return;
    }
    const offset = value.indexOf(text);
    if (offset) parts.push({ literal: value.slice(0, offset) });
    parts.push({ text });
    if (offset + text.length < value.length) parts.push({ literal: value.slice(offset + text.length) });
  }
  for (const [from, to] of spans) {
    prose(from);
    parts.push({ literal: source.slice(from, to) });
    cursor = to;
  }
  prose(source.length);
  return parts;
}
