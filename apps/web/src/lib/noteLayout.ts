import type { CollectionSummary } from '../api/types';
import { isTextJustTheLink, isValidHttpUrl } from './document';
import { isAttributedProjectDecision } from './followUp';

// Most notes are a sentence or a link with no picture. Their length, line breaks and link pick
// how they are set on the page; the words themselves are never changed.

/**
 * `link`      nothing but its address, or a picture without words
 * `line`      a few words jotted within minutes of each other, set as one ruled list
 * `headword`  a short first line explained by the lines after it
 * `sentence`  up to 48 characters, set large
 * `passage`   everything longer; a short opening sentence leads
 */
export type NoteLayoutKind = 'link' | 'line' | 'headword' | 'sentence' | 'passage';
export type NotePaper = 'butter' | 'sage';

export interface NoteLayout {
  kind: NoteLayoutKind;
  /** The large part: the sentence, the headword or the opening sentence of a passage. */
  lead: string;
  /** What follows at reading size. */
  rest: string;
  paper?: NotePaper;
  /** Place inside a ruled list of `line` notes. */
  run?: 'first' | 'middle' | 'last';
}

const HEADWORD_MAX = 12;
export const SENTENCE_MAX = 48;
const LEAD_MAX = 28;
const RUN_MAX = 5;
const RUN_GAP_MS = 10 * 60_000;
/** Coloured slips keep at least this many plain notes between them. */
const PAPER_GAP = 2;

const length = (text: string) => Array.from(text).length;

/** The note's own words: its source address is dropped where it only opens or closes the text. */
export function ownText(note: Pick<CollectionSummary, 'excerpt' | 'original_url'>): string {
  let text = (note.excerpt ?? '').trim();
  const url = note.original_url;
  if (!url || !isValidHttpUrl(url)) return text;
  if (isTextJustTheLink(text, url)) return '';
  for (;;) {
    const first = /^\S+/.exec(text)?.[0] ?? '';
    const last = /\S+$/.exec(text)?.[0] ?? '';
    if (first && isTextJustTheLink(first, url)) text = text.slice(first.length).trim();
    else if (last && isTextJustTheLink(last, url)) text = text.slice(0, -last.length).trim();
    else return text;
  }
}

export function layoutText(text: string, hasTitle = false): NoteLayout {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { kind: 'link', lead: '', rest: '' };
  const total = length(lines.join(''));
  if (hasTitle && total > SENTENCE_MAX) return { kind: 'passage', lead: '', rest: text };
  if (
    lines.length > 1 && total <= 120 &&
    length(lines[0]) <= HEADWORD_MAX && !/[。！？!?，,；;、…]$/u.test(lines[0])
  ) {
    return { kind: 'headword', lead: lines[0], rest: lines.slice(1).join('\n') };
  }
  if (total <= SENTENCE_MAX) return { kind: 'sentence', lead: lines.join('\n'), rest: '' };
  const opening = /^[^\n]*?[。！？!?]+[”"』」）)]*/u.exec(text)?.[0] ?? text.split('\n', 1)[0];
  const rest = text.slice(opening.length).trim();
  return rest && length(opening) <= LEAD_MAX
    ? { kind: 'passage', lead: opening, rest }
    : { kind: 'passage', lead: '', rest: text };
}

/** Titles written by hand or by AI that say something the text does not already show. */
export function hasDistinctTitle(note: Pick<CollectionSummary, 'display_title' | 'excerpt'>): boolean {
  const title = note.display_title?.trim();
  const excerpt = note.excerpt?.trim();
  if (!title || title === '未命名收藏') return false;
  if (!excerpt) return true;
  return excerpt !== title && !excerpt.startsWith(title);
}

function projectKey(note: CollectionSummary): string {
  return note.projects.filter((p) => isAttributedProjectDecision(p.decision)).map((p) => p.project_id).sort().join();
}

function canRun(note: CollectionSummary, layout: NoteLayout): boolean {
  return layout.kind === 'sentence' && length(layout.lead) <= HEADWORD_MAX && !layout.lead.includes('\n') &&
    !note.original_url && !note.cover_attachment_id && !hasDistinctTitle(note);
}

function canTint(note: CollectionSummary, layout: NoteLayout): boolean {
  return (layout.kind === 'headword' || (layout.kind === 'sentence' && length(layout.lead) >= HEADWORD_MAX)) &&
    !note.original_url && !note.cover_attachment_id && !hasDistinctTitle(note);
}

/**
 * Lays out one day of notes, newest first. Slips are handed out from the oldest note up, so a
 * new note never recolours the ones already there; while older notes of the day are still to
 * load (`partial`) nobody gets one yet, because the page after would shift them all.
 */
export function layoutDay(notes: CollectionSummary[], partial = false): Map<string, NoteLayout> {
  if (!notes.length) return new Map();
  const layouts = notes.map((note) => layoutText(ownText(note), hasDistinctTitle(note)));

  for (let start = 0; start < notes.length;) {
    let end = start + 1;
    while (
      end < notes.length && end - start < RUN_MAX && canRun(notes[start], layouts[start]) &&
      canRun(notes[end], layouts[end]) && projectKey(notes[end]) === projectKey(notes[start]) &&
      Date.parse(notes[end - 1].created_at) - Date.parse(notes[end].created_at) <= RUN_GAP_MS
    ) end += 1;
    if (end - start > 1) {
      for (let i = start; i < end; i += 1) {
        layouts[i] = {
          ...layouts[i], kind: 'line', run: i === start ? 'first' : i === end - 1 ? 'last' : 'middle',
        };
      }
    }
    start = end;
  }

  if (!partial) {
    let since = PAPER_GAP;
    // Days start on alternate colours, so single slips on neighbouring days differ too.
    let next: NotePaper = dayNumber(new Date(notes[0].created_at)) % 2 ? 'butter' : 'sage';
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      if (since >= PAPER_GAP && canTint(notes[i], layouts[i])) {
        layouts[i] = { ...layouts[i], paper: next };
        next = next === 'butter' ? 'sage' : 'butter';
        since = 0;
      } else {
        since += 1;
      }
    }
  }
  return new Map(notes.map((note, i) => [note.id, layouts[i]]));
}

/** Lays out a list that is not split into days on screen; the day rules still apply within it. */
export function layoutList(notes: CollectionSummary[], hasMore = false): Map<string, NoteLayout> {
  const result = new Map<string, NoteLayout>();
  let day: CollectionSummary[] = [];
  const flush = (partial: boolean) => layoutDay(day, partial).forEach((layout, id) => result.set(id, layout));
  for (const note of notes) {
    if (day.length && new Date(day[0].created_at).toDateString() !== new Date(note.created_at).toDateString()) {
      flush(false);
      day = [];
    }
    day.push(note);
  }
  flush(hasMore);
  // Without day headings in between, slips of neighbouring days need the same distance.
  let since = PAPER_GAP;
  for (const note of notes) {
    const layout = result.get(note.id)!;
    if (!layout.paper) since += 1;
    else if (since >= PAPER_GAP) since = 0;
    else {
      result.set(note.id, { ...layout, paper: undefined });
      since += 1;
    }
  }
  return result;
}

function dayNumber(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

/** One of five details of the same painting, fixed per date. */
export function dayScenery(date: Date): number {
  return dayNumber(date) % 5;
}
