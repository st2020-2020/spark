import { expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import { createTestAdapter } from '../test-adapter/mockServer';

let releaseChunk: () => void;
const chunk = new Promise<void>(resolve => { releaseChunk = resolve; });
vi.mock('../Workspace', async importOriginal => {
  await chunk;
  return importOriginal();
});

it('rechecks the active account while the workspace is still downloading', async () => {
  const api = createTestAdapter();
  const initial = await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  const search = vi.spyOn(api, 'searchCollections');
  const email = 'reading-tab@example.test';
  const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
  await api.register({
    email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
    verification_code: api.getLastVerificationCode(email)!,
  });
  // The initial response belongs to A. A second tab has since signed in as B.
  const session = vi.spyOn(api, 'currentSession').mockResolvedValueOnce(initial);
  // Resume at the very first observable loading frame, before React is
  // guaranteed to have flushed passive effects.
  const resume = new MutationObserver(() => {
    if (!screen.queryByText('正在加载页面…')) return;
    resume.disconnect();
    session.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
  });
  resume.observe(document.body, { childList: true, subtree: true });
  render(<MemoryRouter initialEntries={['/collections?q=旧账号检索词']}>
    <AppProviders api={api}><AppRoutes /></AppProviders>
  </MemoryRouter>);
  try {
    await screen.findByText('正在加载页面…');
    expect(session).toHaveBeenCalled();
  } finally {
    resume.disconnect();
    await act(async () => {
      releaseChunk();
      await import('../Workspace');
    });
  }
  await screen.findByRole('heading', { name: '收件箱' });
  expect(search).not.toHaveBeenCalled();
});
