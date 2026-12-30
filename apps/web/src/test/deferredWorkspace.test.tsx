import { expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders, AppRoutes } from '../App';
import { createTestAdapter } from '../test-adapter/mockServer';

let releaseChunk: () => void;
vi.mock('../Workspace', async importOriginal => {
  await new Promise<void>(resolve => { releaseChunk = resolve; });
  return importOriginal();
});

it('rechecks the active account while the workspace is still downloading', async () => {
  const api = createTestAdapter();
  await api.login({ email: 'admin@spark.local', password: 'SparkAdmin1234!' });
  const search = vi.spyOn(api, 'searchCollections');
  const session = vi.spyOn(api, 'currentSession');
  render(<MemoryRouter initialEntries={['/collections?q=旧账号检索词']}>
    <AppProviders api={api}><AppRoutes /></AppProviders>
  </MemoryRouter>);
  await screen.findByText('正在加载页面…');
  const email = 'reading-tab@example.test';
  const { challenge_id } = await api.sendVerification({ email, purpose: 'register' });
  await api.register({
    email, password: 'SyntheticB123!', invite_code: 'SPARK-TEST-0002', challenge_id,
    verification_code: api.getLastVerificationCode(email)!,
  });
  session.mockClear();
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => releaseChunk());
  expect(session).toHaveBeenCalled();
  await screen.findByRole('heading', { name: '收件箱' });
  expect(search).not.toHaveBeenCalled();
});
