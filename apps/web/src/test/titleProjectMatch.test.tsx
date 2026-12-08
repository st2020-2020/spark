import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '../App';
import { createTestAdapter } from '../test-adapter/mockServer';

type Api = ReturnType<typeof createTestAdapter>;

async function setup() {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  await api.updatePreferences({ ai_enabled: true, consent_version: 'v1' });
  api.setMockOrganizationMode('succeed_no_project');
  return api;
}

async function organizedNote(api: Api, manual_title?: string) {
  const note = await api.createCollection({
    id: crypto.randomUUID(), manual_title, intent: '',
    document: { schema_version: 1, content: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: '可复用的提示词模板' }] },
    ] } }, upload_ids: [], project_ids: [], tag_ids: [],
  }, crypto.randomUUID());
  await waitFor(async () => expect((await api.getCollection(note.id)).organization.status).toBe('succeeded'));
  return note;
}

function openDetail(api: Api, id: string) {
  return render(<MemoryRouter initialEntries={['/collections/' + id]}>
    <AppProviders api={api}><AppRoutes /></AppProviders>
  </MemoryRouter>);
}

it('offers a unique title match among six projects on reopen and records one manual decision', async () => {
  const api = await setup();
  for (const name of ['温室种植', '齿轮维修', '烘焙食谱', '色彩练习', '版本维护']) {
    await api.createProject({ name, focus_points: [], description: '' }, name);
  }
  const project = await api.createProject({ name: '创作工具箱', focus_points: ['提示词'], description: '' }, 'toolbox');
  const note = await organizedNote(api, '可复用的提示词模板');
  const write = vi.spyOn(api, 'updateProjectDecisions');
  const restart = vi.spyOn(api, 'restartOrganization');
  const first = openDetail(api, note.id);
  await screen.findByText('按你的标题推荐');
  first.unmount();
  const second = openDetail(api, note.id);
  const region = within(await screen.findByRole('region', { name: '归类结果' }));
  expect(await region.findByText('标题命中项目关注点「提示词」。')).toBeVisible();
  expect(region.getByText('按你的标题推荐')).toBeVisible();
  expect(region.queryByText('这次整理没有推荐已有项目。')).toBeNull();
  expect(region.queryByText('AI 建议')).toBeNull();
  expect(write).not.toHaveBeenCalled();
  await userEvent.click(region.getByRole('button', { name: '加入项目：创作工具箱' }));
  await region.findByText('已归入');
  second.unmount();
  openDetail(api, note.id);
  await screen.findByText('已归入');
  expect(screen.queryByText('按你的标题推荐')).toBeNull();
  expect(write.mock.calls).toEqual([[note.id, { base_decision_version: note.decision_version,
    operations: [{ id: project.id, action: 'include' }] }]]);
  expect((await api.getCollection(note.id)).projects[0].decision).toBe('manual');
  expect(restart).not.toHaveBeenCalled();
});

it.each([
  'shared term', 'too short', 'inside a word', 'no handwritten title',
  'rejected', 'paused', 'incomplete page', 'other account', 'ineligible account',
])('offers no title recommendation for %s and keeps manual filing available', async scenario => {
  const api = await setup();
  const focus = scenario === 'too short' ? '提示' : scenario === 'inside a word' ? 'mark' : '提示词';
  const namedProject = await api.createProject({ name: '创作工具箱', focus_points: [focus], description: '' }, 'toolbox');
  if (scenario === 'paused') await api.updateProject(namedProject.id, { state: 'paused', base_version: namedProject.version });
  if (scenario === 'ineligible account') api.setMockTrialEligibility({ ai_trial_eligible: false });
  if (scenario === 'other account') {
    const email = 'new-writer@example.test';
    const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
    await api.register({ email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
      verification_code: api.getLastVerificationCode(email)! });
    await api.updatePreferences({ ai_enabled: true, consent_version: 'v1' });
  }
  const other = await api.createProject({ name: '日常收藏', description: '',
    focus_points: scenario === 'shared term' ? ['提示词'] : [] }, 'other');
  const title = scenario === 'inside a word' ? 'Bookmark review' : '提示词模板';
  const note = await organizedNote(api, scenario === 'no handwritten title' ? undefined : title);
  if (scenario === 'rejected') await api.updateProjectDecisions(note.id, {
    base_decision_version: note.decision_version, operations: [{ id: namedProject.id, action: 'exclude' }],
  });
  if (scenario === 'incomplete page') {
    const list = api.listProjects.bind(api);
    vi.spyOn(api, 'listProjects').mockImplementation(async query => {
      const page = await list(query);
      return query?.limit === 100 && !query.cursor ? { ...page, next_cursor: 'more' } : page;
    });
  }
  const restart = vi.spyOn(api, 'restartOrganization');
  const write = vi.spyOn(api, 'updateProjectDecisions');
  openDetail(api, note.id);
  const filing = within(await screen.findByRole('region', { name: '归类结果' }));
  await userEvent.click(await filing.findByRole('button', { name: '手动选择项目' }));
  await filing.findByRole('option', { name: other.name });
  expect(filing.getByText('这次整理没有推荐已有项目。')).toBeVisible();
  expect(filing.queryByText('按你的标题推荐')).toBeNull();
  expect(write).not.toHaveBeenCalled();
  if (scenario === 'shared term') {
    await userEvent.selectOptions(filing.getByRole('combobox', { name: '手动添加到项目' }), other.id);
    await userEvent.click(filing.getByRole('button', { name: '加入项目' }));
    await filing.findByText('已归入');
    expect((await api.getCollection(note.id)).projects[0].project_id).toBe(other.id);
  }
  if (scenario === 'other account') expect(filing.queryByText(namedProject.name)).toBeNull();
  expect(restart).not.toHaveBeenCalled();
});

it('matches a complete project name across case and repeated whitespace', async () => {
  const api = await setup();
  await api.createProject({ name: 'Letter Press', description: '', focus_points: [] }, 'press');
  const note = await organizedNote(api, 'Samples for LETTER　 PRESS');
  openDetail(api, note.id);
  expect(await screen.findByText('标题命中项目名「Letter Press」。')).toBeVisible();
});
