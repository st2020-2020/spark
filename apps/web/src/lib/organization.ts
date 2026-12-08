import { infiniteQueryOptions } from '@tanstack/react-query';
import type { SparkApi } from '../api/client';
import type {
  AssociationUpdate,
  Collection,
  ExpectedProjectSuggestion,
  Organization,
  Project,
  ProjectAssociation,
  Stage,
} from '../api/types';
import { uniqueTitleProjectMatch, type TitleProjectMatch } from './titleProjectMatch';
import { generateIdempotencyKey } from './idempotency';

export const pendingSuggestionKey = ['collections', 'unclassified', 'suggested'] as const;

export function pendingSuggestionOptions(api: SparkApi) {
  return infiniteQueryOptions({
    queryKey: pendingSuggestionKey as readonly string[],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.listCollections({ scope: 'active', has_suggestion: true, cursor: pageParam, limit: 20 }, signal),
    getNextPageParam: page => page.next_cursor,
    staleTime: 60_000,
  });
}

export type OrganizationDisplayKind =
  | 'excluded'
  | 'disabled'
  | 'unconfigured'
  | 'quota_exceeded'
  | 'insufficient_material'
  | 'active'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'superseded';

export interface OrganizationDisplayModel {
  kind: OrganizationDisplayKind;
  badgeLabel: string;
  pillTone: 'default' | 'green' | 'warning' | 'danger';
  description: string;
  canTrigger: boolean;
  /** 开始整理: never organized; 重试整理: the last run brought nothing back; 重新整理: there is a result. */
  triggerLabel: '开始整理' | '重试整理' | '重新整理';
  noProjectSuggestion: boolean;
  /** Why the last run failed, in plain words, for the collapsed 「整理详情」. */
  reasonDetail?: string;
}

// Interface wording follows the 「整理状态」 entry in CONTEXT.md: the label says how things
// stand, the description gives the result and one next step, and internal causes (model,
// validation, billing, candidates) only show up, reworded, in the collapsed details.
const backgroundOrganizationHint = '可以先离开，稍后回来看结果。';
const ORIGINAL_SAVED = '原文已保存。';

export function isOrganizationActiveStatus(status?: Organization['status']): boolean {
  return status === 'queued' || status === 'running';
}

export function stageNameLabel(name: Stage['name']): string {
  const labels: Record<Stage['name'], string> = {
    extract_url: '网页提取',
    extract_images: '图片识别',
    generate: '标题与摘要',
    match_projects: '项目匹配',
    apply: '应用结果',
  };
  return labels[name] ?? name;
}

export function stageStatusLabel(status: Stage['status']): string {
  const labels: Record<Stage['status'], string> = {
    queued: '排队中',
    running: '进行中',
    succeeded: '已完成',
    partial: '部分完成',
    failed: '没能完成',
    skipped: '已跳过',
    blocked: '额度已用完',
  };
  return labels[status] ?? status;
}

export function retainedOrganizationDescription(organization: Organization): string {
  const fields = [
    organization.generated_title?.trim() && '标题',
    organization.summary?.trim() && '摘要',
  ].filter(Boolean).join('和');
  return `已保留${fields || '部分整理结果'}，其余内容这次没有生成。`;
}

export function hasDiscardedOrganizationFields(organization: Organization): boolean {
  return organization.status === 'partial' && (
    organization.error_code === 'web_archive_fields_discarded' || organization.error_code === 'organization_fields_discarded'
  );
}

export function generationStageReason(stage: Stage): string | undefined {
  if (stage.name !== 'generate') return;
  // Several codes read the same to the user; the raw codes stay in the admin console.
  switch (stage.error_code) {
    case 'organization_invalid_provider_response':
    case 'organization_invalid_json':
    case 'organization_unexpected_field':
    case 'web_archive_invalid_provider_response':
    case 'web_archive_invalid_json':
    case 'web_archive_unexpected_field':
      return '结果：这次返回的内容无法使用';
    case 'organization_invalid_tag_list':
    case 'organization_invalid_tag_candidate':
    case 'organization_unsupported_tag':
    case 'organization_duplicate_tag':
    case 'web_archive_invalid_tag_list':
    case 'web_archive_invalid_tag_candidate':
    case 'web_archive_unsupported_tag':
    case 'web_archive_duplicate_tag':
      return '标签：这次没有生成可用的标签';
    case 'organization_invalid_tag_evidence':
    case 'web_archive_invalid_tag_evidence':
      return '标签：这次没有找到可靠的依据';
    case 'organization_invalid_project_list':
    case 'organization_ambiguous_filing':
    case 'organization_invalid_project_candidate':
    case 'organization_project_not_offered':
    case 'web_archive_ambiguous_filing':
    case 'web_archive_invalid_project_candidate':
    case 'web_archive_project_not_offered':
      return '项目：这次没能确定归入哪个项目';
    case 'organization_invalid_project_evidence':
    case 'web_archive_invalid_project_evidence':
      return '项目：这次没有找到可靠的依据';
    case 'organization_invalid_topic_candidate':
    case 'organization_invalid_topic_evidence':
    case 'web_archive_invalid_topic_candidate':
    case 'web_archive_invalid_topic_evidence':
      return '新项目：这次没能确定合适的项目名称';
    case 'model_output_truncated':
      return '长度：内容太长，结果没有生成完整';
    case 'organization_invalid_title':
    case 'web_archive_invalid_title':
      return '标题：这次没有生成可用的标题';
    case 'organization_invalid_summary':
    case 'web_archive_invalid_summary':
      return '摘要：这次没有生成可用的摘要';
    case 'web_archive_invalid_candidate_lists':
      return '标签和项目：这次没有生成可用的结果';
    default:
      return undefined;
  }
}

export function evidenceSourceLabel(sourceId: string, attachments?: Collection['attachments']): string {
  const normalized = sourceId.trim().toLowerCase();
  const image = /^(image_text|image_description):([^:]+)$/.exec(normalized);
  if (image) {
    const field = image[1] === 'image_text' ? '图中文字' : 'AI 画面描述';
    const source = attachments?.find(a => a.id.toLowerCase() === image[2]);
    return source ? field + ' · ' + source.filename : field;
  }
  if (!normalized) return '原文材料';
  if (normalized === 'intent' || normalized.startsWith('intent:')) return '用途说明';
  if (normalized === 'url' || normalized === 'original_url' || normalized.startsWith('url:')) {
    return '来源网址';
  }
  if (normalized === 'manual_title' || normalized === 'title' || normalized === 'page_title') {
    return '网页标题';
  }
  if (
    normalized === 'original_text' ||
    normalized === 'text' ||
    normalized === 'document' ||
    normalized === 'body' ||
    normalized.startsWith('doc:') ||
    normalized.startsWith('text:')
  ) {
    return '正文';
  }
  if (normalized.includes('ocr') || normalized.includes('image')) return '图片文字';
  if (normalized.includes('extract')) return '提取正文';
  return '原文材料';
}

export function organizationErrorMessage(errorCode?: string, stages?: Stage[]): string {
  // Reasons only: the status description already says the original is saved.
  switch (errorCode) {
    case 'integration_not_configured':
    case 'test_adapter_no_model':
      return 'AI 整理暂时不可用，原文已保存，手动归类和搜索不受影响。';
    case 'ai_disabled':
      return 'AI 整理未开启，手动归类和搜索不受影响。';
    case 'ai_excluded':
      return '你设置了这条不参与 AI 整理。';
    case 'quota_exceeded':
      return '今天的 AI 额度已用完，明天会恢复。' + ORIGINAL_SAVED;
    case 'insufficient_material':
    case 'empty_input':
    case 'no_text_material':
      return '内容太少，补充几句或写下用途后再整理。';
    case 'rate_limited':
    case 'provider_rate_limited':
      return 'AI 服务这会儿比较忙，稍后再试。';
    case 'provider_timeout':
    case 'timeout':
      return 'AI 服务响应太慢，这次没有等到结果。';
    case 'provider_auth_failed':
      return 'AI 服务暂时连不上，稍后再试，也可以手动归类。';
    case 'provider_unavailable':
    case 'upstream_unavailable':
    case 'upstream_error':
      return 'AI 服务暂时不可用，稍后再试。';
    case 'invalid_model_output':
    case 'invalid_output':
    case 'schema_validation_failed': {
      const generate = stages?.find(stage => stage.name === 'generate');
      const reason = generate && generationStageReason(generate);
      return reason ? `${reason}。` : '这次生成的结果无法使用。';
    }
    case 'model_output_truncated':
      return '内容太长，这次没能生成完整的结果。';
    case 'usage_uncertain':
      return '这次整理的结果还在确认，稍后会自动更新，不用重复整理。';
    case 'image_material_timeout':
      return '等图片识别太久，这次没有用上图片内容。识别完成后可以重新整理。';
    case 'queue_expired':
      return '排队太久没有开始，可以重试。';
    case 'attempts_exhausted':
      return '试了几次都没有成功，稍后再试，也可以手动归类。';
    case 'provider_request_rejected':
      return 'AI 服务没有接受这条内容，可以改写后重试，或手动归类。';
    case 'project_changed':
      return '项目有变动，这次的项目建议没有使用，可以重新整理。';
    case 'content_superseded':
      return '笔记改过了，会按最新内容整理。';
    default:
      return '这次没有整理出结果，已确认的项目不受影响。';
  }
}

export function classifyOrganizationDisplay(params: {
  organization: Organization;
  aiEnabled: boolean;
  aiExcluded: boolean;
  projects: ProjectAssociation[];
}): OrganizationDisplayModel {
  const { organization, aiEnabled, aiExcluded, projects } = params;
  const errCode = organization.error_code;
  const isWebArchiveLedgerBlocked = organization.web_archive_retry_available === false;
  const hasRecoveryAction = organization.web_archive_recovery_available === true;
  const webArchiveSettled =
    organization.web_archive_status === 'linked' ||
    organization.web_archive_status === 'created' ||
    organization.web_archive_status === 'no_match';
  const hasSuggestedOrEffective = projects.some(
    (p) =>
      p.decision === 'suggested' ||
      p.decision === 'auto' ||
      p.decision === 'confirmed' ||
      p.decision === 'manual',
  );

  if (aiExcluded) {
    return {
      kind: 'excluded',
      badgeLabel: '未整理',
      pillTone: 'default',
      description: '你设置了这条不参与 AI 整理，内容不会发给 AI 服务。',
      canTrigger: false,
      triggerLabel: '开始整理',
      noProjectSuggestion: false,
    };
  }

  if (organization.status === 'queued' || organization.status === 'running') {
    return {
      kind: 'active',
      badgeLabel: '整理中',
      pillTone: 'default',
      description:
        organization.image_material_status === 'waiting'
          ? '正在等图片识别完成，' + backgroundOrganizationHint
          : '正在整理，' + backgroundOrganizationHint,
      canTrigger: false,
      triggerLabel: '重新整理',
      noProjectSuggestion: false,
    };
  }

  if (errCode === 'integration_not_configured' || errCode === 'test_adapter_no_model') {
    return {
      kind: 'unconfigured',
      badgeLabel: '暂不可用',
      pillTone: 'default',
      description: organizationErrorMessage(errCode),
      canTrigger: aiEnabled,
      triggerLabel: '重试整理',
      noProjectSuggestion: false,
    };
  }

  if (errCode === 'usage_uncertain' && (organization.status === 'failed' || organization.status === 'blocked')) {
    return {
      kind: organization.status === 'blocked' ? 'quota_exceeded' : 'failed',
      badgeLabel: '稍后更新',
      pillTone: 'default',
      description: organizationErrorMessage('usage_uncertain'),
      canTrigger: false,
      triggerLabel: '重试整理',
      noProjectSuggestion: false,
    };
  }

  if (organization.status === 'blocked' || errCode === 'quota_exceeded') {
    return {
      kind: 'quota_exceeded',
      badgeLabel: '额度已用完',
      pillTone: 'warning',
      description: organizationErrorMessage('quota_exceeded'),
      canTrigger: aiEnabled && !isWebArchiveLedgerBlocked && !hasRecoveryAction,
      triggerLabel: '重试整理',
      noProjectSuggestion: false,
    };
  }

  if (!aiEnabled) {
    return {
      kind: 'disabled',
      badgeLabel: '未整理',
      pillTone: 'default',
      description: organizationErrorMessage('ai_disabled'),
      canTrigger: false,
      triggerLabel: '开始整理',
      noProjectSuggestion: false,
    };
  }

  if (errCode === 'web_archive_consent_required') {
    return {
      kind: 'unconfigured',
      badgeLabel: '需要授权',
      pillTone: 'warning',
      description: '网页收藏的自动归类需要先更新授权。' + ORIGINAL_SAVED,
      canTrigger: false,
      triggerLabel: '开始整理',
      noProjectSuggestion: false,
    };
  }

  if (errCode === 'ai_excluded' || errCode === 'ai_disabled') {
    return {
      kind: 'unconfigured',
      badgeLabel: '未整理',
      pillTone: 'default',
      description:
        errCode === 'ai_excluded'
          ? '这条之前设置了不参与 AI 整理，现在已允许，可以开始整理。'
          : '保存时还没开启 AI 整理，现在可以开始整理。',
      canTrigger: true,
      triggerLabel: '开始整理',
      noProjectSuggestion: false,
    };
  }

  if (
    errCode === 'insufficient_material' ||
    errCode === 'empty_input' ||
    errCode === 'no_text_material'
  ) {
    return {
      kind: 'insufficient_material',
      badgeLabel: '内容太少',
      pillTone: 'default',
      description: organizationErrorMessage(errCode),
      canTrigger: true,
      triggerLabel: '重新整理',
      noProjectSuggestion: false,
    };
  }

  if (organization.status === 'failed') {
    return {
      kind: 'failed',
      badgeLabel: '没能完成',
      pillTone: 'danger',
      description: '这次没有整理出结果，' + ORIGINAL_SAVED,
      canTrigger: !isWebArchiveLedgerBlocked && !hasRecoveryAction,
      triggerLabel: '重试整理',
      noProjectSuggestion: false,
      reasonDetail: organizationErrorMessage(errCode, organization.stages),
    };
  }

  if (organization.status === 'superseded') {
    return {
      kind: 'superseded',
      badgeLabel: '内容已更新',
      pillTone: 'default',
      description: '笔记改过了，旧的整理结果不再适用。',
      canTrigger: true,
      triggerLabel: '重新整理',
      noProjectSuggestion: false,
    };
  }

  if (organization.status === 'partial') {
    if (hasDiscardedOrganizationFields(organization)) {
      return {
        kind: 'partial',
        badgeLabel: '部分完成',
        pillTone: 'warning',
        description: retainedOrganizationDescription(organization),
        canTrigger: false,
        triggerLabel: '重新整理',
        noProjectSuggestion: !hasSuggestedOrEffective,
      };
    }
    if (errCode === 'project_changed' || errCode === 'invalid_topic_candidate') {
      return {
        kind: 'partial',
        badgeLabel: '部分完成',
        pillTone: 'warning',
        description: errCode === 'project_changed'
          ? organizationErrorMessage('project_changed')
          : '已保留标题和摘要，项目没有确定，可以手动选择。',
        canTrigger: !isWebArchiveLedgerBlocked && !hasRecoveryAction,
        triggerLabel: '重新整理',
        noProjectSuggestion: false,
      };
    }
    if (errCode === 'usage_uncertain') {
      return {
        kind: 'partial',
        badgeLabel: '部分完成',
        pillTone: 'warning',
        description: hasSuggestedOrEffective
          ? '已保留标题、摘要和项目建议，结果还在确认，稍后会自动更新，不用重复整理。'
          : '已保留标题和摘要，没有匹配的项目；结果还在确认，稍后会自动更新，不用重复整理。',
        canTrigger: false,
        triggerLabel: '重新整理',
        noProjectSuggestion: !hasSuggestedOrEffective,
      };
    }
    const canTrigger = !isWebArchiveLedgerBlocked && !hasRecoveryAction;
    if (errCode === 'image_material_timeout') {
      return {
        kind: 'partial',
        badgeLabel: '部分完成',
        pillTone: 'warning',
        description: canTrigger
          ? organizationErrorMessage('image_material_timeout')
          : '等图片识别太久，这次没有用上图片内容。',
        canTrigger,
        triggerLabel: '重新整理',
        noProjectSuggestion: false,
      };
    }
    return {
      kind: 'partial',
      badgeLabel: '部分完成',
      pillTone: 'warning',
      description: canTrigger
        ? '有一部分没有整理完，可以在整理详情里查看，或重新整理。'
        : '有一部分没有整理完，可以在整理详情里查看，也可以手动选择项目。',
      canTrigger,
      triggerLabel: '重新整理',
      noProjectSuggestion: false,
    };
  }

  if (organization.status === 'succeeded') {
    const filed = projects.some(p => p.decision === 'auto');
    const webArchive = organization.web_archive_status;
    if (!filed && webArchive === 'consent_required') {
      return {
        kind: 'unconfigured',
        badgeLabel: '需要授权',
        pillTone: 'warning',
        description: '网页收藏的自动归类需要先更新授权，也可以手动选择项目。',
        canTrigger: false,
        triggerLabel: '重新整理',
        noProjectSuggestion: !hasSuggestedOrEffective,
      };
    }
    const archive = filed && (webArchive || organization.image_archive_status);
    const filedDescription = archive === 'created' ? '已新建主题项目并自动归入，可以在关联项目里更改。'
      : archive === 'linked' ? '已自动归入已有项目，可以在关联项目里更改。' : undefined;
    const noMatchDesc = webArchive === 'no_match' && !hasSuggestedOrEffective
      ? '没有找到合适的项目，可以补充标题或用途，或手动选择项目。'
      : undefined;
    return {
      kind: 'succeeded',
      badgeLabel: '已整理',
      pillTone: 'green',
      description: filedDescription ?? noMatchDesc ?? (projects.some(p => p.decision === 'suggested')
        ? '有项目建议待确认，看过引文后可以加入项目或忽略。'
        : projects.length ? '整理完成，没有待确认的项目建议。'
        : '整理完成，没有匹配的项目，可以手动加入项目。'),
      canTrigger: !webArchiveSettled && !isWebArchiveLedgerBlocked && !hasRecoveryAction,
      triggerLabel: '重新整理',
      noProjectSuggestion: !hasSuggestedOrEffective,
    };
  }

  // status === 'skipped' while aiEnabled === true and not excluded
  return {
    kind: 'unconfigured',
    badgeLabel: '未整理',
    pillTone: 'default',
    description: errCode ? organizationErrorMessage(errCode) : '保存时还没有整理，可以开始整理。',
    canTrigger: !isWebArchiveLedgerBlocked && !hasRecoveryAction,
    triggerLabel: '开始整理',
    noProjectSuggestion: false,
  };
}

export type CollectionFilingOutcome =
  | 'filed'
  | 'organizing'
  | 'pending_suggestion'
  | 'pending_action';

export type CollectionFilingNextStepKind =
  | 'none'
  | 'retry_backfill'
  | 'apply_backfill'
  | 'enable_item_ai'
  | 'open_consent'
  | 'open_web_archive'
  | 'recover_web_archive'
  | 'restart_org'
  | 'edit_collection'
  | 'manual_select'
  | 'create_project_link';

export interface CollectionFilingNextStep {
  kind: CollectionFilingNextStepKind;
  label: string;
}

export interface CollectionFilingModel {
  outcome: CollectionFilingOutcome;
  badgeLabel: string;
  pillTone: 'default' | 'green' | 'warning' | 'danger' | 'spark';
  headline: string;
  reason: string;
  effectiveProjects: ProjectAssociation[];
  suggestedProjects: ProjectAssociation[];
  rejectedProjects: ProjectAssociation[];
  nextStep: CollectionFilingNextStep;
  titleMatch?: TitleProjectMatch;
  imageMaterialHint?: string;
  ledgerBlockedNote?: string;
}

export function classifyCollectionFiling(params: {
  collection: Collection;
  aiEnabled: boolean;
  aiPlatformEnabled: boolean;
  aiTrialEligible: boolean;
  hasWebArchiveConsent: boolean;
  hasImageFilingConsent: boolean;
  canUseImages: boolean;
  hasExtractedImageText: boolean;
  hasProjects: boolean;
  completeProjectChoices?: readonly Project[];
  isInTrash: boolean;
  backfillState?: 'idle' | 'applying' | 'failed' | 'stopped_conflict';
}): CollectionFilingModel {
  const {
    collection,
    aiEnabled,
    aiPlatformEnabled,
    aiTrialEligible,
    hasWebArchiveConsent,
    hasImageFilingConsent,
    canUseImages,
    hasExtractedImageText,
    hasProjects,
    isInTrash,
    backfillState = 'idle',
  } = params;

  const { organization, ai_excluded: aiExcluded, projects } = collection;
  const effectiveProjects = projects.filter(
    (p) => p.decision === 'auto' || p.decision === 'confirmed' || p.decision === 'manual',
  );
  const suggestedProjects = projects.filter((p) => p.decision === 'suggested');
  const rejectedProjects = projects.filter((p) => p.decision === 'rejected');

  const isActive = !aiExcluded && isOrganizationActiveStatus(organization.status);
  const orgDisplay = classifyOrganizationDisplay({
    organization,
    aiEnabled,
    aiExcluded,
    projects,
  });
  const errCode = organization.error_code;
  const webArchiveStatus = organization.web_archive_status;
  const imageArchive = organization.image_archive_status;
  const imageMaterial = organization.image_material_status;
  const isOrgFailedOrBlocked =
    organization.status === 'failed' || organization.status === 'blocked';
  const webArchiveBlockedByLedger =
    isOrgFailedOrBlocked && organization.web_archive_retry_available === false;
  const webArchiveAvailable = Boolean(collection.web_archive_available);
  const isRecoveryAvailable =
    isOrgFailedOrBlocked && organization.web_archive_recovery_available === true && Boolean(organization.run_id);
  const canShowWebArchiveRecovery =
    !isInTrash &&
    !aiExcluded &&
    !isActive &&
    effectiveProjects.length === 0 &&
    suggestedProjects.length === 0 &&
    errCode !== 'usage_uncertain' &&
    isRecoveryAvailable &&
    aiEnabled &&
    hasWebArchiveConsent &&
    aiPlatformEnabled &&
    aiTrialEligible;
  const canShowWebArchive =
    !isInTrash &&
    !aiExcluded &&
    !isActive &&
    effectiveProjects.length === 0 &&
    suggestedProjects.length === 0 &&
    errCode !== 'usage_uncertain' &&
    !isRecoveryAvailable &&
    webArchiveAvailable &&
    aiPlatformEnabled &&
    aiTrialEligible &&
    (!isOrgFailedOrBlocked || organization.web_archive_retry_available === true);
  const imageMaterialHint =
    imageMaterial === 'included' ? '本次整理使用了图片识别结果。' : undefined;

  if (effectiveProjects.length > 0) {
    const hasAuto = effectiveProjects.some((p) => p.decision === 'auto');
    const archiveOutcome = webArchiveStatus || imageArchive;
    let reason = '';
    if (isActive) {
      reason = '已归入项目，后台还在整理，' + backgroundOrganizationHint;
    } else if (hasAuto && archiveOutcome === 'created') {
      reason = '已新建主题项目并自动归入。';
    } else if (hasAuto && archiveOutcome === 'linked') {
      reason = '已自动归入已有项目。';
    } else if (hasAuto) {
      reason = '已自动归入对应项目，不需要确认。';
    }
    return {
      outcome: 'filed',
      badgeLabel: '已归入',
      pillTone: 'green',
      headline: '已归入项目',
      reason,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'none', label: '' },
      imageMaterialHint,
    };
  }

  if (isActive || backfillState === 'applying') {
    const headline = backfillState === 'applying' ? '正在按已有线索归类' : orgDisplay.badgeLabel;
    const reason =
      backfillState === 'applying'
        ? '正在用已有的标签和原文线索匹配或创建项目，不用 AI 额度。'
        : orgDisplay.description;
    return {
      outcome: 'organizing',
      badgeLabel: '正在归类',
      pillTone: 'default',
      headline,
      reason,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'none', label: '' },
    };
  }

  if (suggestedProjects.length > 0) {
    return {
      outcome: 'pending_suggestion',
      badgeLabel: '仍待归类',
      pillTone: 'spark',
      headline: '有 AI 推荐项目待确认',
      reason: '点「加入项目」即可归入。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'none', label: '' },
      imageMaterialHint,
    };
  }

  const manualStep: CollectionFilingNextStep = hasProjects
    ? { kind: 'manual_select', label: '手动选择项目' }
    : { kind: 'create_project_link', label: '前往创建项目' };

  if (isInTrash) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: '尚未归入项目',
      reason: '该收藏位于回收站，恢复后可继续归类。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'none', label: '' },
    };
  }

  if (hasDiscardedOrganizationFields(organization)) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: orgDisplay.badgeLabel,
      reason: '可以手动归入项目。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: manualStep,
    };
  }

  if (backfillState === 'failed') {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'danger',
      headline: '没能按已有线索归类',
      reason: '网络出了问题，已保留原请求，重试不会用 AI 额度。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'retry_backfill', label: '重试归类' },
    };
  }

  if (organization.project_backfill_available === true && !aiExcluded) {
    if (!aiEnabled && aiPlatformEnabled && aiTrialEligible) {
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'warning',
        headline: '需要开启 AI 整理',
        reason: '已有可以复用的网页线索，开启 AI 整理后就能自动归入项目。',
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: { kind: 'open_consent', label: '开启 AI 整理' },
      };
    }
    if (aiEnabled && !hasWebArchiveConsent && aiPlatformEnabled && aiTrialEligible) {
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'warning',
        headline: '需要授权',
        reason: '已有可以复用的网页线索，更新授权后就能自动归入项目。',
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: { kind: 'open_consent', label: '更新整理授权以归类网页' },
      };
    }
    if (aiEnabled && hasWebArchiveConsent && aiPlatformEnabled && aiTrialEligible) {
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'default',
        headline: '可按已有线索归入项目',
        reason: '已有可以复用的标签和原文线索，可以一键匹配或创建项目，不额外用 AI 额度。',
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: { kind: 'apply_backfill', label: '按已有线索归类' },
      };
    }
  }

  if (aiExcluded) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: orgDisplay.badgeLabel,
      reason: '你设置了这条不参与 AI 整理，可以在下方手动选择项目，或重新允许整理。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'enable_item_ai', label: '允许 AI 整理' },
    };
  }

  if (!aiEnabled) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: orgDisplay.badgeLabel,
      reason: orgDisplay.description,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep:
        aiPlatformEnabled && aiTrialEligible
          ? { kind: 'open_consent', label: '开启 AI 整理' }
          : manualStep,
    };
  }

  if (
    (webArchiveStatus === 'consent_required' ||
      errCode === 'web_archive_consent_required' ||
      isRecoveryAvailable) &&
    !hasWebArchiveConsent &&
    aiPlatformEnabled &&
    aiTrialEligible
  ) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'warning',
      headline: '需要授权',
      reason: '网页收藏的自动归类需要先更新授权，会用到标题、正文摘录和用途。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'open_consent', label: '更新整理授权以归类网页' },
    };
  }

  if (
    (imageMaterial === 'consent_required' || imageArchive === 'consent_required') &&
    !hasImageFilingConsent &&
    aiPlatformEnabled &&
    aiTrialEligible &&
    canUseImages
  ) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'warning',
      headline: '需要授权',
      reason: '上次整理没有获得使用图片识别结果的授权。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'open_consent', label: '授权使用图片识别结果' },
    };
  }

  if (isOrgFailedOrBlocked) {
    if (errCode === 'integration_not_configured' || errCode === 'test_adapter_no_model') {
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'default',
        headline: orgDisplay.badgeLabel,
        reason: organizationErrorMessage(errCode),
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: manualStep,
      };
    }

    if (errCode === 'usage_uncertain') {
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'default',
        headline: orgDisplay.badgeLabel,
        reason: organizationErrorMessage('usage_uncertain'),
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: manualStep,
      };
    }

    const isQuota = organization.status === 'blocked' || errCode === 'quota_exceeded';
    if (canShowWebArchiveRecovery) {
      if (isQuota) {
        return {
          outcome: 'pending_action',
          badgeLabel: '仍待归类',
          pillTone: 'warning',
          headline: orgDisplay.badgeLabel,
          reason:
            '上次重试因为今天的 AI 额度用完而暂停，还没有用掉额度。额度恢复后可以再试一次。' +
            ORIGINAL_SAVED,
          effectiveProjects,
          suggestedProjects,
          rejectedProjects,
          nextStep: { kind: 'recover_web_archive', label: '重试网页归类' },
        };
      }
      return {
        outcome: 'pending_action',
        badgeLabel: '仍待归类',
        pillTone: 'danger',
        headline: orgDisplay.badgeLabel,
        reason: orgDisplay.description,
        effectiveProjects,
        suggestedProjects,
        rejectedProjects,
        nextStep: { kind: 'recover_web_archive', label: '重试网页归类' },
        ledgerBlockedNote: '上次网页归类已经用过一次 AI 额度。如果还需要自动归类，可以再试一次，会再用一次额度。',
      };
    }

    const headline = orgDisplay.badgeLabel;
    const reason = isQuota ? organizationErrorMessage('quota_exceeded') : orgDisplay.description;
    const ledgerBlockedNote =
      webArchiveBlockedByLedger && !isQuota && aiPlatformEnabled && aiTrialEligible
        ? '上次网页归类已经用过 AI 额度，为了不重复使用额度，这里不再提供直接重试。可以手动选择项目，或修改内容后重新整理。'
        : undefined;
    const nextStep: CollectionFilingNextStep =
      canShowWebArchive && organization.web_archive_retry_available === true
        ? { kind: 'open_web_archive', label: '重试网页归类' }
        : webArchiveBlockedByLedger || !aiPlatformEnabled || !aiTrialEligible
          ? manualStep
          : { kind: 'restart_org', label: '重试整理' };

    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: isQuota ? 'warning' : 'danger',
      headline,
      reason,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep,
      ledgerBlockedNote,
    };
  }

  if (errCode === 'ai_excluded' || errCode === 'ai_disabled') {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: orgDisplay.badgeLabel,
      reason: orgDisplay.description,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'restart_org', label: orgDisplay.triggerLabel },
    };
  }

  if (canShowWebArchive && webArchiveStatus !== 'no_match') {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: '尚未按网页内容归类',
      reason: '可以根据已保存的标题、正文摘录和用途自动匹配或创建项目。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'open_web_archive', label: '按网页内容归类' },
    };
  }

  if (
    organization.status === 'superseded' ||
    (organization.status === 'partial' && errCode !== 'invalid_topic_candidate')
  ) {
    const usageUncertain = errCode === 'usage_uncertain';
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'warning',
      headline: orgDisplay.badgeLabel,
      reason: orgDisplay.description,
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep:
        usageUncertain || !orgDisplay.canTrigger || !aiPlatformEnabled || !aiTrialEligible
          ? manualStep
          : { kind: 'restart_org', label: orgDisplay.triggerLabel },
    };
  }

  if (
    hasImageFilingConsent &&
    canUseImages &&
    hasExtractedImageText &&
    imageMaterial === 'consent_required'
  ) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: '可按图片识别结果重新归类',
      reason: '重新整理会用上已有的识别结果，不用重新上传图片。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'restart_org', label: '重新整理' },
    };
  }

  if (
    errCode === 'insufficient_material' ||
    errCode === 'empty_input' ||
    errCode === 'no_text_material' ||
    (Boolean(collection.original_url) && !webArchiveAvailable)
  ) {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: '内容太少',
      reason:
        Boolean(collection.original_url) && !webArchiveAvailable
          ? '这条网址收藏还没有可用的标题、正文摘录或用途，所以没有自动归类。'
          : organizationErrorMessage('insufficient_material'),
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: { kind: 'edit_collection', label: '补充标题或用途' },
    };
  }

  if (
    organization.status === 'succeeded' ||
    webArchiveStatus === 'no_match' ||
    errCode === 'invalid_topic_candidate'
  ) {
    const plainText = organization.status === 'succeeded' &&
      !webArchiveStatus && !imageMaterial && !imageArchive && !collection.original_url &&
      collection.attachments.length === 0 && collection.content_types.includes('text') &&
      collection.content_types.every(type => type === 'text');
    const titleMatch = plainText && aiPlatformEnabled && aiTrialEligible &&
      !collection.has_suggestion && organization.content_version === collection.content_version &&
      collection.manual_title && params.completeProjectChoices
      ? uniqueTitleProjectMatch(collection.manual_title, params.completeProjectChoices,
          new Set(rejectedProjects.map(project => project.project_id)))
      : undefined;
    if (plainText) {
      return {
        outcome: 'pending_action', badgeLabel: '仍待归类', pillTone: 'default',
        headline: titleMatch ? '按你的标题推荐' : '这次整理没有推荐已有项目。', reason: '',
        effectiveProjects, suggestedProjects, rejectedProjects, nextStep: manualStep, titleMatch,
      };
    }
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: '暂无匹配项目',
      reason:
        webArchiveStatus === 'no_match'
          ? '没有找到合适的项目，可以手动选择项目，或补充标题和用途。'
          : errCode === 'invalid_topic_candidate'
            ? '已保留标题和摘要，项目没有确定，可以手动选择。'
            : imageMaterial === 'included' && hasImageFilingConsent && canUseImages
              ? '这次没有按图片内容归入项目，可以手动选择项目。'
              : '这次整理没有推荐已有项目。',
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: manualStep,
      imageMaterialHint,
    };
  }

  if (errCode === 'integration_not_configured' || errCode === 'test_adapter_no_model') {
    return {
      outcome: 'pending_action',
      badgeLabel: '仍待归类',
      pillTone: 'default',
      headline: orgDisplay.badgeLabel,
      reason: organizationErrorMessage(errCode),
      effectiveProjects,
      suggestedProjects,
      rejectedProjects,
      nextStep: manualStep,
    };
  }

  return {
    outcome: 'pending_action',
    badgeLabel: '仍待归类',
    pillTone: 'default',
    headline: orgDisplay.badgeLabel,
    reason: orgDisplay.description,
    effectiveProjects,
    suggestedProjects,
    rejectedProjects,
    nextStep:
      orgDisplay.canTrigger && aiPlatformEnabled && aiTrialEligible
        ? { kind: 'restart_org', label: orgDisplay.triggerLabel }
        : manualStep,
  };
}

export class StaleSuggestionError extends Error {
  readonly freshCollection: Collection;

  constructor(message: string, freshCollection: Collection) {
    super(message);
    this.name = 'StaleSuggestionError';
    this.freshCollection = freshCollection;
  }
}

export function toExpectedSuggestion(
  assoc: ProjectAssociation | undefined,
): ExpectedProjectSuggestion | undefined {
  if (
    assoc &&
    assoc.decision === 'suggested' &&
    assoc.suggestion_run_id &&
    assoc.project_version !== undefined
  ) {
    return {
      run_id: assoc.suggestion_run_id,
      project_version: assoc.project_version,
    };
  }
  return undefined;
}

export async function decideCollectionProjectSafely(
  api: Pick<SparkApi, 'getCollection' | 'updateProjectDecisions'>,
  params: {
    collectionId: string;
    projectId: string;
    action: 'include' | 'exclude';
    requireSuggested?: boolean;
    requireSuggestionSnapshot?: boolean;
    expectedSuggestion?: ExpectedProjectSuggestion;
    idempotencyKey?: string;
    canSubmit?: () => boolean;
  },
): Promise<Collection> {
  const fresh = await api.getCollection(params.collectionId);
  if (fresh.deleted_at) {
    throw new StaleSuggestionError('该收藏已移入回收站，列表已为你同步最新状态。', fresh);
  }
  const assoc = fresh.projects.find((p) => p.project_id === params.projectId);
  if (params.requireSuggestionSnapshot && !params.expectedSuggestion) {
    throw new StaleSuggestionError('当前建议缺少完整版本快照，已为你同步最新建议，请核对后再操作。', fresh);
  }
  if (params.requireSuggested || params.requireSuggestionSnapshot) {
    if (!assoc || assoc.decision !== 'suggested') {
      throw new StaleSuggestionError('该条建议已在其他页面处理完成，列表已为你同步最新状态。', fresh);
    }
    if (
      params.expectedSuggestion &&
      (assoc.suggestion_run_id !== params.expectedSuggestion.run_id ||
        assoc.project_version !== params.expectedSuggestion.project_version)
    ) {
      throw new StaleSuggestionError('项目建议已更新，请核对最新建议与依据后再操作。', fresh);
    }
  }
  const expected = params.requireSuggestionSnapshot
    ? params.expectedSuggestion
    : params.requireSuggested
      ? (params.expectedSuggestion ?? toExpectedSuggestion(assoc))
      : undefined;
  if (params.canSubmit && !params.canSubmit()) {
    throw new DOMException('批量操作已结束', 'AbortError');
  }
  return api.updateProjectDecisions(
    params.collectionId,
    {
      base_decision_version: fresh.decision_version,
      operations: [
        {
          id: params.projectId,
          action: params.action,
          ...(expected ? { expected_suggestion: expected } : {}),
        },
      ],
    },
    params.idempotencyKey ?? generateIdempotencyKey(),
  );
}

export async function undoCollectionProjectReceipt(
  api: Pick<SparkApi, 'undoProjectDecisions'>,
  collectionId: string,
  receipt: NonNullable<Collection['undo_receipt']>,
): Promise<Collection> {
  if (Date.parse(receipt.expires_at) <= Date.now()) {
    throw new Error('撤销回执已过期，无法撤销上一步操作。');
  }
  return api.undoProjectDecisions(collectionId, {
    operation_key: receipt.operation_key,
    base_decision_version: receipt.decision_version,
  });
}

export interface FrozenTriageSelectionItem {
  projectId: string;
  expectedSuggestion?: ExpectedProjectSuggestion;
}

export function buildTriageAssociationUpdateFromSnapshot(
  baseDecisionVersion: number,
  items: FrozenTriageSelectionItem[],
): AssociationUpdate {
  const deduped: FrozenTriageSelectionItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.projectId)) continue;
    seen.add(item.projectId);
    deduped.push(item);
  }
  if (deduped.length === 0) {
    throw new Error('请选择至少一个目标项目');
  }
  return {
    base_decision_version: baseDecisionVersion,
    operations: deduped.map((item) => ({
      id: item.projectId,
      action: 'include',
      ...(item.expectedSuggestion ? { expected_suggestion: item.expectedSuggestion } : {}),
    })),
  };
}

export function getExpectedProjectSuggestion(
  collection: Collection,
  projectId: string,
): ExpectedProjectSuggestion | undefined {
  const assoc = collection.projects.find((p) => p.project_id === projectId);
  return toExpectedSuggestion(assoc);
}

export function buildTriageAssociationUpdate(
  collection: Collection,
  projectIds: string[],
): AssociationUpdate {
  return buildTriageAssociationUpdateFromSnapshot(
    collection.decision_version,
    projectIds.map((projectId) => ({
      projectId,
      expectedSuggestion: getExpectedProjectSuggestion(collection, projectId),
    })),
  );
}
