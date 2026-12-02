import { replaceEqualDeep } from '@tanstack/react-query';
import type { Collection, CollectionUpdate, SparkDocument } from '../api/types';
import type { MentionChoice } from '../components/MentionPicker';
import type { DraftImage } from './drafts';
import { inspectSparkDocumentSupport } from './document';

export const editLabels = {
  manualTitle: '标题', document: '正文', intent: '用途', originalUrl: '来源网址',
  keptAttachmentIds: '已有图片和顺序', uploads: '新增图片',
} as const;

export type EditField = keyof typeof editLabels;
export type EditChoices = Partial<Record<EditField, 'local' | 'cloud'>>;

export interface EditContent {
  document: SparkDocument;
  intent: string;
  originalUrl: string;
  manualTitle: string;
  keptAttachmentIds: string[];
}

export interface EditDraft extends EditContent {
  baseContentVersion: number;
  baseDecisionVersion?: number;
  base?: EditContent;
  attachmentNames?: Record<string, string>;
  imageSelectionBase?: string[];
  additions?: MentionChoice[];
  images?: DraftImage[];
  savedUploadIds?: string[];
}

export function contentOf(col: Collection): EditContent {
  return {
    document: col.document, intent: col.intent, originalUrl: col.original_url ?? '', manualTitle: col.manual_title ?? '',
    keptAttachmentIds: [...col.attachments].sort((a, b) => a.position - b.position).map(a => a.id),
  };
}

export function draftFromCollection(col: Collection): EditDraft {
  const base = structuredClone(contentOf(col));
  return { ...base, base, baseContentVersion: col.content_version, baseDecisionVersion: col.decision_version,
    attachmentNames: Object.fromEntries(col.attachments.map(a => [a.id, a.filename])) };
}

function equal(a: unknown, b: unknown) {
  if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim();
  return replaceEqualDeep(a, b) === a;
}

export function compareEdit(draft: EditDraft, cloud: EditContent, choices: EditChoices, images: DraftImage[]) {
  return (Object.keys(editLabels) as EditField[]).flatMap(field => {
    const uploads = field === 'uploads';
    const baseValue = uploads ? [] : field === 'keptAttachmentIds' ? draft.imageSelectionBase ?? draft.base?.[field] : draft.base?.[field];
    const localValue = uploads ? images : draft[field];
    const cloudValue = uploads ? [] : cloud[field];
    const same = equal(localValue, cloudValue);
    const hasBase = uploads || baseValue !== undefined;
    const localChanged = hasBase ? !equal(localValue, baseValue) : !same;
    const cloudChanged = hasBase ? !equal(cloudValue, baseValue) : !same;
    if (!localChanged && !cloudChanged) return [];
    const selectable = localChanged && !same;
    const reselectImages = field === 'keptAttachmentIds' && selectable && cloudChanged;
    const choice = selectable ? choices[field] ?? (cloudChanged ? undefined : 'local') : 'cloud';
    return [{ field, localChanged, cloudChanged, same, hasBase, selectable, reselectImages,
      choice: reselectImages && choice === 'local' ? undefined : choice }];
  });
}

// Match only against the active attachments returned by a fresh detail GET for this edit.
export function reconcileEditImages(draft: EditDraft, images: DraftImage[], latest: Collection) {
  const previous = new Set(draft.savedUploadIds);
  const requested = new Set(images.map(image => image.uploadId));
  const saved = latest.attachments.filter(a => a.upload_id && (previous.has(a.upload_id) || requested.has(a.upload_id)));
  const savedUploadIds = saved.flatMap(a => a.upload_id ? [a.upload_id] : []);
  const pending = images.filter(image => !image.uploadId || !savedUploadIds.includes(image.uploadId));
  const next = { ...draft, images: pending, savedUploadIds };
  const cloud = contentOf(latest);
  if (saved.length) {
    const appended = saved.filter(a => a.upload_id && !previous.has(a.upload_id));
    const appendedIds = new Set(appended.map(a => a.id));
    const baseOrder = draft.imageSelectionBase ?? draft.base?.keptAttachmentIds;
    // An acknowledged append can accompany a successful reorder. Adopt the current
    // cloud order only if our prior selection was untouched or is already satisfied.
    if (equal(draft.keptAttachmentIds, baseOrder) ||
        equal(draft.keptAttachmentIds, cloud.keptAttachmentIds.filter(id => !appendedIds.has(id)))) {
      next.keptAttachmentIds = cloud.keptAttachmentIds;
      next.imageSelectionBase = cloud.keptAttachmentIds;
    }
  }
  const complete = saved.length > 0 && !pending.length && !draft.additions?.length &&
    !compareEdit(next, cloud, {}, pending).some(row => row.selectable);
  return { draft: next, savedUploadIds, pending, complete };
}

export function editPatch(draft: EditDraft, fields: Set<EditField>, version: number, uploads: string[]): CollectionUpdate {
  const patch: CollectionUpdate = { base_content_version: version };
  if (fields.has('manualTitle')) patch.manual_title = draft.manualTitle.trim();
  if (fields.has('intent')) patch.intent = draft.intent.trim();
  if (fields.has('originalUrl')) patch.original_url = draft.originalUrl.trim();
  if (fields.has('document')) {
    if (!inspectSparkDocumentSupport(draft.document).supported) throw new Error('此版本无法提交这份正文格式。可保留云端正文，或复制草稿后继续编辑。');
    patch.document = draft.document;
  }
  if (fields.has('keptAttachmentIds')) patch.attachment_ids = draft.keptAttachmentIds;
  if (fields.has('uploads') && uploads.length) patch.upload_ids = uploads;
  return patch;
}
