import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import type { Collection, Organization } from '../api/types';
import { classifyCollectionFiling, classifyOrganizationDisplay } from '../lib/organization';
import { organizationStatusLabel } from '../lib/format';
import { createTestAdapter } from '../test-adapter/mockServer';

const INTERNAL_WORDS = /候选|校验|计费|预留/;

const base: Organization = { content_version: 1, status: 'skipped', stages: [], updated_at: '2026-12-07T00:00:00Z' };

describe('v0.17 organization status wording', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['queued', { status: 'queued' }, true, false, '整理中', '重新整理', false],
    ['succeeded', { status: 'succeeded' }, true, false, '已整理', '重新整理', true],
    ['partial', { status: 'partial' }, true, false, '部分完成', '重新整理', true],
    ['failed', { status: 'failed', error_code: 'provider_timeout' }, true, false, '没能完成', '重试整理', true],
    ['usage uncertain', { status: 'failed', error_code: 'usage_uncertain' }, true, false, '待核对', '重试整理', false],
    ['quota', { status: 'blocked', error_code: 'quota_exceeded' }, true, false, '额度不足', '重试整理', true],
    ['AI off', { status: 'skipped', error_code: 'ai_disabled' }, false, false, '未整理', '开始整理', false],
    ['excluded', { status: 'skipped' }, true, true, '未整理', '开始整理', false],
    ['saved before AI', { status: 'skipped', error_code: 'ai_disabled' }, true, false, '未整理', '开始整理', true],
    ['too little', { status: 'failed', error_code: 'insufficient_material' }, true, false, '内容太少', '重新整理', true],
    ['superseded', { status: 'superseded' }, true, false, '内容已更新', '重新整理', true],
    ['unconfigured', { status: 'failed', error_code: 'integration_not_configured' }, true, false, '暂不可用', '重试整理', true],
    ['consent', { status: 'failed', error_code: 'web_archive_consent_required' }, true, false, '需要授权', '开始整理', false],
  ] as const)('labels %s plainly and names its button by the rule', (_, org, aiEnabled, aiExcluded, label, trigger, canTrigger) => {
    const display = classifyOrganizationDisplay({
      organization: { ...base, ...org } as Organization, aiEnabled, aiExcluded, projects: [],
    });
    expect(display.badgeLabel).toBe(label);
    expect(display.triggerLabel).toBe(trigger);
    expect(display.canTrigger).toBe(canTrigger);
    expect(display.description).not.toMatch(INTERNAL_WORDS);
    expect(display.description).not.toMatch(/明天会恢复|稍后会自动更新/);
    expect(display.reasonDetail ?? '').not.toMatch(INTERNAL_WORDS);
  });

  it.each([
    ['failed with a tag problem', { status: 'failed', error_code: 'invalid_model_output',
      stages: [{ name: 'generate', status: 'failed', error_code: 'organization_invalid_tag_candidate', attempts: 1 }] }, '没能完成'],
    ['paused by quota', { status: 'blocked', error_code: 'quota_exceeded' }, '额度不足'],
    ['waiting on usage', { status: 'failed', error_code: 'usage_uncertain', web_archive_retry_available: false }, '待核对'],
    ['partly kept', { status: 'partial', error_code: 'organization_fields_discarded', summary: '保留的摘要',
      stages: [{ name: 'generate', status: 'partial', error_code: 'organization_invalid_project_candidate', attempts: 1 }] }, '部分完成'],
  ] as const)('keeps internal causes out of the %s state, details included', async (_, org, label) => {
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    await api.updatePreferences({ ai_enabled: true, consent_version: 'v1' });
    const col = await api.createCollection({
      id: crypto.randomUUID(), manual_title: '状态文案', intent: '',
      document: { schema_version: 1, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '一段原文' }] }] } },
      upload_ids: [], project_ids: [], tag_ids: [], ai_excluded: true,
    }, 'status-copy');
    const detail = await api.setReadState(col.id, { read: true });
    vi.spyOn(api, 'getCollection').mockResolvedValue({
      ...detail, ai_excluded: false, organization: { ...detail.organization, run_id: crypto.randomUUID(), ...org } as Organization,
    });

    render(
      <MemoryRouter initialEntries={['/collections/' + col.id]}>
        <AppProviders api={api}>
          <AppRoutes />
        </AppProviders>
      </MemoryRouter>,
    );
    const region = await screen.findByRole('region', { name: '归类结果' });
    expect(within(region).getByText(label)).toBeVisible();
    await userEvent.click(within(region).getByText('更多管理与整理详情'));
    expect(region.textContent).not.toMatch(INTERNAL_WORDS);
  });

  it('does not show quota-spending retry hint on unconfigured, insufficient_material, or quota_exceeded failed states', async () => {
    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    await api.updatePreferences({ ai_enabled: true, consent_version: 'v1' });
    const col = await api.createCollection({
      id: crypto.randomUUID(), manual_title: '非消耗失败', intent: '',
      document: { schema_version: 1, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '原文内容' }] }] } },
      upload_ids: [], project_ids: [], tag_ids: [], ai_excluded: true,
    }, 'non-spend-fail');
    const detail = await api.setReadState(col.id, { read: true });
    const restartSpy = vi.spyOn(api, 'restartOrganization');

    for (const errorCode of ['integration_not_configured', 'insufficient_material', 'quota_exceeded'] as const) {
      vi.spyOn(api, 'getCollection').mockResolvedValue({
        ...detail,
        ai_excluded: false,
        organization: { ...detail.organization, run_id: crypto.randomUUID(), status: 'failed', error_code: errorCode },
      });
      const { unmount } = render(
        <MemoryRouter initialEntries={['/collections/' + col.id]}>
          <AppProviders api={api}>
            <AppRoutes />
          </AppProviders>
        </MemoryRouter>,
      );
      const region = await screen.findByRole('region', { name: '归类结果' });
      await userEvent.click(within(region).getByText('更多管理与整理详情'));
      expect(region.textContent).not.toContain('主动重试可能再次使用 AI 额度');
      unmount();
    }
    expect(restartSpy).not.toHaveBeenCalled();
  });

  it('keeps web-archive quota recovery wording accurate and never claims spent quota on quota-blocked runs', () => {
    const baseCol: Collection = {
      id: 'col-web-1',
      content_types: ['url'],
      display_title: '网页标题',
      manual_title: '网页标题',
      document: { schema_version: 1, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '摘录' }] }] } },
      intent: '测试',
      original_url: 'https://example.org/post',
      attachments: [],
      projects: [],
      tags: [],
      ai_excluded: false,
      web_archive_available: true,
      content_version: 1,
      decision_version: 1,
      resource_version: 1,
      has_suggestion: false,
      organization: { ...base, run_id: 'run-1', status: 'blocked', error_code: 'quota_exceeded', web_archive_retry_available: false },
      created_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
    };

    const blockedNoRecovery = classifyCollectionFiling({
      collection: baseCol,
      aiEnabled: true,
      aiPlatformEnabled: true,
      aiTrialEligible: true,
      hasWebArchiveConsent: true,
      hasImageFilingConsent: false,
      canUseImages: false,
      hasExtractedImageText: false,
      hasProjects: true,
      isInTrash: false,
    });
    expect(blockedNoRecovery.headline).toBe('额度不足');
    expect(blockedNoRecovery.reason).toBe('当前可用的 AI 额度不足以完成这次整理，可稍后再试。原文已保存。');
    expect(blockedNoRecovery.ledgerBlockedNote).toBeUndefined();
    expect(organizationStatusLabel('blocked')).toBe('额度不足');

    const blockedWithRecovery = classifyCollectionFiling({
      collection: {
        ...baseCol,
        organization: { ...baseCol.organization, web_archive_recovery_available: true },
      },
      aiEnabled: true,
      aiPlatformEnabled: true,
      aiTrialEligible: true,
      hasWebArchiveConsent: true,
      hasImageFilingConsent: false,
      canUseImages: false,
      hasExtractedImageText: false,
      hasProjects: true,
      isInTrash: false,
    });
    expect(blockedWithRecovery.headline).toBe('额度不足');
    expect(blockedWithRecovery.reason).toContain('当前 AI 额度不足');
    expect(blockedWithRecovery.reason).toContain('原文已保存。');
    expect(blockedWithRecovery.ledgerBlockedNote).toBeUndefined();
  });

  it('matches partial descriptions to trigger availability and image timeout, and explains quota block in filed detail drawer', async () => {
    const blockedPartial = classifyOrganizationDisplay({
      organization: { ...base, status: 'partial', web_archive_retry_available: false },
      aiEnabled: true,
      aiExcluded: false,
      projects: [],
    });
    expect(blockedPartial.canTrigger).toBe(false);
    expect(blockedPartial.description).not.toContain('重新整理');

    const imgTimeoutPartial = classifyOrganizationDisplay({
      organization: { ...base, status: 'partial', error_code: 'image_material_timeout' },
      aiEnabled: true,
      aiExcluded: false,
      projects: [],
    });
    expect(imgTimeoutPartial.description).toContain('等图片识别太久');

    const api = createTestAdapter();
    await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
    await api.updatePreferences({ ai_enabled: true, consent_version: 'v1' });
    const proj = await api.createProject({ name: '已归入项目', description: '', focus_points: [] }, 'p-filed-quota');
    const col = await api.createCollection({
      id: crypto.randomUUID(), manual_title: '已归入且额度暂停', intent: '',
      document: { schema_version: 1, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '原文' }] }] } },
      upload_ids: [], project_ids: [proj.id], tag_ids: [], ai_excluded: true,
    }, 'col-filed-quota');
    const detail = await api.setReadState(col.id, { read: true });
    vi.spyOn(api, 'getCollection').mockResolvedValue({
      ...detail,
      ai_excluded: false,
      organization: { ...detail.organization, run_id: crypto.randomUUID(), status: 'blocked', error_code: 'quota_exceeded' },
    });

    render(
      <MemoryRouter initialEntries={['/collections/' + col.id]}>
        <AppProviders api={api}>
          <AppRoutes />
        </AppProviders>
      </MemoryRouter>,
    );
    const region = await screen.findByRole('region', { name: '归类结果' });
    await userEvent.click(within(region).getByText('更多管理与整理详情'));
    expect(within(region).getByText('当前可用的 AI 额度不足以完成这次整理，可稍后再试。原文已保存。')).toBeVisible();
  });
});
