import { Fragment, useMemo } from 'react';

const words = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
const OPENING = /[「『（《“‘(\[]$/u;
const NUMERAL = /^[\d.〇零一二三四五六七八九十百千万两几半]+$/u;

/** The text cut where a line may end, so that large type never splits a word such as 「整理」. */
export function phrases(text: string): string[] {
  const parts: string[] = [];
  const segments = [...(words?.segment(text) ?? [])];
  // Whether the text so far wants the next word on its line: at the start, after an opening
  // bracket, and between a number and what it counts.
  let holds = true;
  segments.forEach(({ segment, isWordLike }, i) => {
    // 「枇杷」「树」「，」 — one character closing a clause belongs to the word before it.
    const closes = segment.length === 1 && i + 1 < segments.length && !segments[i + 1].isWordLike &&
      Boolean(segments[i + 1].segment.trim());
    if (isWordLike && !holds && !(closes && segments[i - 1].isWordLike)) parts.push(segment);
    else parts.push((parts.pop() ?? '') + segment);
    if (segment.trim() || segment.includes('\n')) holds = OPENING.test(segment) || NUMERAL.test(segment);
  });
  return parts.length ? parts : [text];
}

export function PhraseText({ text }: { text: string }) {
  const parts = useMemo(() => phrases(text), [text]);
  return parts.map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>);
}
