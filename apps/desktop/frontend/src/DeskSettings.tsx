import { useState } from 'react';
import { Check, Keyboard, Laptop, Moon, Palette, Sun } from 'lucide-react';
import { PALETTES } from '../../../web/src/lib/appearance';
import { Login } from './Login';
import { formatShortcut, message, type Request, type State } from './bridge';

export function DeskSettings({
  state,
  req,
  refresh,
  reload,
  compose,
  disconnect,
  plain,
  decorate,
  bad,
}: {
  state: State;
  req: Request;
  refresh: () => void;
  reload: () => void;
  compose: () => void;
  disconnect: (trigger: HTMLButtonElement) => void;
  plain: boolean;
  decorate: (plain: boolean) => void;
  bad: (error: string) => void;
}) {
  const expiresAt = Date.parse(state.session.expires_at ?? '');
  const [showScopeLogin, setShowScopeLogin] = useState(false);
  const [appearanceBusy, setAppearanceBusy] = useState(false);
  const [dockBusy, setDockBusy] = useState(false);
  const [dockError, setDockError] = useState('');
  async function changeDock(hidden: boolean) {
    if (dockBusy) return;
    setDockBusy(true);
    setDockError('');
    try {
      await req('prefs/dock', 'PUT', { hidden });
      refresh();
    } catch (e) {
      setDockError(message(e));
    } finally {
      setDockBusy(false);
    }
  }
  async function changeAppearance(palette: string, mode: string) {
    setAppearanceBusy(true);
    try {
      await req('prefs', 'PUT', { palette, mode });
      refresh();
    } catch (e) {
      bad(message(e));
    } finally {
      setAppearanceBusy(false);
    }
  }
  return (
    <div className="preferences">
      <section className="settings">
        <h2>
          <Palette />
          外观
        </h2>
        <label className="dock-option">
          <span>
            <span id="dock-label">隐藏程序坞图标（仅菜单栏模式）</span>
            <small id="dock-help">
              开启后，Spark 不再出现在程序坞和 ⌘Tab 中。仍可从菜单栏或通过「聚焦」搜索打开。
            </small>
            {dockError && <small role="alert">{dockError}</small>}
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-labelledby="dock-label"
            aria-describedby="dock-help"
            checked={state.hide_dock}
            aria-disabled={dockBusy}
            onChange={(e) => changeDock(e.currentTarget.checked)}
          />
        </label>
        <fieldset className="appearance-options" disabled={appearanceBusy}>
          <legend>手帐配色</legend>
          <div className="palettes">
            {PALETTES.map((p) => (
              <label key={p.id} className="palette-option">
                <input
                  type="radio"
                  name="palette"
                  checked={state.palette === p.id}
                  onChange={() => changeAppearance(p.id, state.mode)}
                />
                <span className="swatches" aria-hidden="true">
                  {p.swatches.map((color) => (
                    <i key={color} style={{ backgroundColor: color }} />
                  ))}
                </span>
                <span>{p.label}</span>
                {state.palette === p.id && <Check aria-hidden="true" />}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="appearance-options" disabled={appearanceBusy}>
          <legend>明暗模式</legend>
          <div className="segments">
            {(
              [
                ['system', '跟随系统', Laptop],
                ['light', '浅色', Sun],
                ['dark', '深色', Moon],
              ] as const
            ).map(([mode, label, Icon]) => (
              <label key={mode}>
                <input
                  type="radio"
                  name="mode"
                  checked={state.mode === mode}
                  onChange={() => changeAppearance(state.palette, mode)}
                />
                <Icon />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="paper-option">
          <input
            type="checkbox"
            checked={!plain}
            onChange={(e) => decorate(!e.currentTarget.checked)}
          />
          在时间线和画报显示相纸与便笺
        </label>
      </section>
      <section className="settings">
        <h2>
          <Keyboard />
          全局快捷键
        </h2>
        {(
          [
            [
              'capture',
              '随手记',
              state.capture_key,
              ['Option+Space', 'Control+Option+Space', 'Command+Shift+Space'],
            ],
            [
              'screenshot',
              '选区截屏',
              state.screenshot_key,
              ['Option+Shift+4', 'Control+Option+4', 'Command+Shift+5'],
            ],
          ] as const
        ).map(([key, label, val, options]) => (
          <label key={key}>
            {label}
            <select
              value={val}
              onChange={(e) =>
                req('shortcut', 'PUT', {
                  key,
                  value: e.target.value,
                })
                  .then(refresh)
                  .catch((e) => bad(message(e)))
              }
            >
              {options.map((k) => (
                <option key={k} value={k}>
                  {formatShortcut(k)}
                </option>
              ))}
            </select>
          </label>
        ))}
      </section>
      <section className="settings">
        <h2>
          <Laptop /> 设备会话
        </h2>
        <p>{state.session.account_label}</p>
        {expiresAt > 0 && (
          <small>
            有效至 {new Date(expiresAt).toLocaleDateString('zh-CN')}
          </small>
        )}
        {!state.session.expired && (
          <p className="muted">
            {state.session.can_edit === true
              ? '会话权限：保存、读取与编辑笔记'
              : state.session.can_edit === false
                ? '会话权限：仅保存与读取（尚未授权跨端编辑）'
                : '会话权限：保存与读取（当前服务端未开放桌面编辑）'}
          </p>
        )}

        {state.session.expired && (
          <Login
            state={state}
            onSuccess={() => {
              refresh();
              compose();
            }}
          />
        )}
        {!state.session.expired &&
          state.session.can_edit === false &&
          (showScopeLogin ? (
            <Login
              state={state}
              title="重新登录以启用编辑"
              hint="当前旧会话仅授权保存与读取。重新登录同一账号后将取得跨端编辑权限，本机保留的改稿将自动同步。"
              onCancel={() => setShowScopeLogin(false)}
              onSuccess={() => {
                setShowScopeLogin(false);
                refresh();
                reload();
              }}
            />
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => setShowScopeLogin(true)}
            >
              重新登录以启用编辑
            </button>
          ))}
        <button
          className="disconnect danger"
          onClick={(e) => disconnect(e.currentTarget)}
        >
          断开此设备
        </button>
      </section>
    </div>
  );
}
