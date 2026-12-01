import type { Collection } from '../api/types';
import { compareEdit, contentOf, editLabels, type EditChoices, type EditContent, type EditDraft, type EditField } from '../lib/collectionEdit';
import type { DraftImage } from '../lib/drafts';
import { SafeDocumentView } from './SafeDocumentView';

function FieldValue({ field, content, names, uploads }: {
  field: EditField; content: EditContent; names: Record<string, string>; uploads: DraftImage[];
}) {
  if (field === 'document') return <SafeDocumentView document={content.document} />;
  if (field === 'keptAttachmentIds' || field === 'uploads') {
    const items = field === 'uploads' ? uploads.map(image => image.name)
      : content.keptAttachmentIds.map(id => names[id] ?? '原附件 ' + id);
    return items.length ? <ol>{items.map((item, i) => <li key={i}>{item}</li>)}</ol> : <span>无图片</span>;
  }
  return <p className="sp-break-anywhere">{content[field] || '（空）'}</p>;
}

export function EditConflictFields({ draft, latest, images, choices, onChoose, onReselectImages, disabled }: {
  draft: EditDraft; latest: Collection; images: DraftImage[]; choices: EditChoices; disabled: boolean;
  onChoose: (field: EditField, source: 'cloud' | 'local') => void; onReselectImages: () => void;
}) {
  const cloud = contentOf(latest);
  const names = { ...draft.attachmentNames, ...Object.fromEntries(latest.attachments.map(a => [a.id, a.filename])) };
  const rows = compareEdit(draft, cloud, choices, images);
  return <>
    <p className="sp-help">草稿基于 v{draft.baseContentVersion}。请核对以下变化，确认后只提交选用的本地修改。</p>
    {!draft.base && <p className="sp-help">这份旧草稿没有起始快照，请只选你实际改过的字段。</p>}
    {!rows.length && <p>本地内容与云端一致。</p>}
    {rows.map(row => <fieldset key={row.field} className="sp-edit-difference" disabled={disabled}>
      <legend>{editLabels[row.field]} · {row.same ? '两端已一致' : !row.hasBase ? '请核对差异' :
        row.localChanged && row.cloudChanged ? '两端都已修改' : row.localChanged ? '本地已修改' : '云端已修改'}</legend>
      <div className="sp-conflict-grid">
        <div className="sp-conflict-pane" role="region" aria-label={'本地' + editLabels[row.field]} tabIndex={0}>
          <span className="sp-label">本地草稿</span>
          <FieldValue field={row.field} content={draft} names={names} uploads={images} />
        </div>
        <div className="sp-conflict-pane" role="region" aria-label={'云端' + editLabels[row.field]} tabIndex={0}>
          <span className="sp-label">云端 v{latest.content_version}</span>
          <FieldValue field={row.field} content={cloud} names={names} uploads={[]} />
        </div>
      </div>
      {row.selectable && <div className="sp-row sp-edit-choices">
        {row.reselectImages ? <button type="button" className="sp-btn sp-btn--sm" onClick={onReselectImages}>
          按云端图片重新选择顺序和移除项
        </button> : <label><input type="radio" name={'merge-' + row.field} checked={row.choice === 'local'}
          onChange={() => onChoose(row.field, 'local')} />使用本地{editLabels[row.field]}</label>}
        <label><input type="radio" name={'merge-' + row.field} checked={row.choice === 'cloud'}
          onChange={() => onChoose(row.field, 'cloud')} />{row.field === 'uploads' ? '舍弃新增图片' : '保留云端' + editLabels[row.field]}</label>
      </div>}
      {row.reselectImages && <p className="sp-help">两端的已有图片列表不同。可从云端列表重新排列或移除，已准备的新增图片单独保留。</p>}
    </fieldset>)}
    {draft.additions?.length ? <p className="sp-help">内容保存后继续添加关联：{draft.additions.map(a => a.kind + a.name).join('、')}</p> : null}
  </>;
}
