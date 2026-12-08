import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import type { Organization } from '../api/types';
import { classifyOrganizationDisplay } from '../lib/organization';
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
    ['usage uncertain', { status: 'failed', error_code: 'usage_uncertain' }, true, false, '稍后更新', '重试整理', false],
    ['quota', { status: 'blocked', error_code: 'quota_exceeded' }, true, false, '额度已用完', '重试整理', true],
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
    expect(display.reasonDetail ?? '').not.toMatch(INTERNAL_WORDS);
  });

  it.each([
    ['failed with a tag problem', { status: 'failed', error_code: 'invalid_model_output',
      stages: [{ name: 'generate', status: 'failed', error_code: 'organization_invalid_tag_candidate', attempts: 1 }] }, '没能完成'],
    ['paused by quota', { status: 'blocked', error_code: 'quota_exceeded' }, '额度已用完'],
    ['waiting on usage', { status: 'failed', error_code: 'usage_uncertain', web_archive_retry_available: false }, '稍后更新'],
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
});
