import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ActionMenu } from '../components/ActionMenu';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens upwards only when the window ends too soon below the button', async () => {
  const user = userEvent.setup();
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200);
  let top = 0;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top, 30, 30));
  vi.stubGlobal('innerHeight', 800);
  render(
    <ActionMenu label="更多操作" menuLabel="操作菜单" trigger="…" triggerClassName="">
      {() => <button type="button" role="menuitem">移入回收站</button>}
    </ActionMenu>,
  );
  const button = screen.getByRole('button', { name: '更多操作' });
  // Room below, not enough room below, and a window too short on both sides (then: more space wins).
  for (const [at, height, up] of [[300, 800, false], [700, 800, true], [40, 200, false]] as const) {
    top = at;
    vi.stubGlobal('innerHeight', height);
    await user.click(button);
    expect(screen.getByRole('menu').classList.contains('sp-popover--above')).toBe(up);
    await user.click(button);
  }
  vi.unstubAllGlobals();
});

it('keeps keyboard navigation with the menu when a pointer click leaves focus on the card', async () => {
  const user = userEvent.setup();
  render(
    <article tabIndex={0}>
      <ActionMenu label="更多操作" menuLabel="操作菜单" trigger="…" triggerClassName="">
        {() => <button type="button" role="menuitem">标为已读</button>}
      </ActionMenu>
    </article>,
  );
  const trigger = screen.getByRole('button', { name: '更多操作' });
  // WebKit focuses the enclosing article when the pointer opens the menu.
  screen.getByRole('article').focus();
  fireEvent.click(trigger);
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('menuitem')).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(trigger).toHaveFocus();
});

it('closes on Tab without stealing focus, and restores focus after an action', async () => {
  const user = userEvent.setup();
  render(
    <>
      <ActionMenu label="更多操作" menuLabel="操作菜单" trigger="…" triggerClassName="">
        {(close) => <button type="button" role="menuitem" onClick={close}>标为已读</button>}
      </ActionMenu>
      <button type="button">下一条</button>
    </>,
  );
  const trigger = screen.getByRole('button', { name: '更多操作' });
  await user.click(trigger);
  await user.keyboard('{End}');
  await user.tab();
  expect(screen.getByRole('button', { name: '下一条' })).toHaveFocus();
  expect(screen.queryByRole('menu')).toBeNull();
  await user.click(trigger);
  await user.keyboard('{Home}{Enter}');
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('menu')).toBeNull();
});
