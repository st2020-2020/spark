import type { Project } from '../api/types';

type ProjectChoice = Pick<Project, 'id' | 'name' | 'focus_points' | 'state'>;
export type TitleProjectMatch = {
  project: ProjectChoice;
  source: '项目名' | '项目关注点';
  term: string;
};

const words = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined;

function normalize(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function uniqueTitleProjectMatch(
  manualTitle: string, projects: readonly ProjectChoice[], rejectedIds: ReadonlySet<string>,
): TitleProjectMatch | undefined {
  const title = normalize(manualTitle);
  if (!title) return;
  // Without word segmentation only an exact whole-title match is reliable.
  const boundaries = new Set([0, title.length]);
  if (words) for (const part of words.segment(title)) boundaries.add(part.index);

  function matches(value: string) {
    const phrase = normalize(value);
    const letters = phrase.match(/\p{L}/gu) ?? [];
    const minimum = /^\p{Script=Han}+$/u.test(phrase) ? 3 : 4;
    if (letters.length < minimum) return false;
    for (let at = title.indexOf(phrase); at !== -1; at = title.indexOf(phrase, at + 1)) {
      if (boundaries.has(at) && boundaries.has(at + phrase.length)) return true;
    }
    return false;
  }

  let match: TitleProjectMatch | undefined;
  for (const project of projects) {
    if (project.state !== 'active') continue;
    const named = matches(project.name);
    const term = named ? project.name : project.focus_points.find(matches);
    if (!term) continue;
    if (match && match.project.id !== project.id) return;
    match = { project, source: named ? '项目名' : '项目关注点', term };
  }
  if (match && !rejectedIds.has(match.project.id)) return match;
}
