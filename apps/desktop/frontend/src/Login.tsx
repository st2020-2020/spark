import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { LockKeyhole, Mail, ShieldCheck } from 'lucide-react';
import { Brand } from './Brand';
import { bridge, message, type State } from './bridge';
import { Notice } from './shared';

export function Login({
  state,
  onSuccess,
  panel = false,
  title,
  hint,
  onCancel,
}: {
  state: State;
  onSuccess: () => void;
  panel?: boolean;
  title?: string;
  hint?: string;
  onCancel?: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const errorID = useId();
  const [invalid, setInvalid] = useState('');
  const password = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const firstLogin = !state.session.account_id && !title;

  function resetError() {
    setInvalid('');
    setError('');
  }

  useEffect(() => {
    if (!panel || !form.current) return;
    const element = form.current;
    const observer = new ResizeObserver(() => {
      const height = Math.ceil(element.getBoundingClientRect().height);
      void bridge()('window/resize?height=' + height, 'POST').catch(() => {});
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [panel]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending.current || !password.current) return;
    const emailField = e.currentTarget.elements.namedItem(
      'email',
    ) as HTMLInputElement;
    const invalidField = !emailField.validity.valid
      ? emailField
      : !password.current.value
        ? password.current
        : null;
    if (invalidField) {
      setInvalid(invalidField.name);
      setError(
        invalidField === emailField ? '请输入有效的邮箱地址。' : '请输入密码。',
      );
      invalidField.focus();
      return;
    }
    setInvalid('');
    pending.current = true;
    setBusy(true);
    setError('');
    const email = emailField.value.trim();
    const request = bridge(state.session.account_id)('session/login', 'POST', {
      email,
      password: password.current.value,
    });
    password.current.value = '';
    try {
      await request;
      onSuccess();
    } catch (e) {
      setError(message(e));
      requestAnimationFrame(() => password.current?.focus());
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="login-form"
      ref={form}
      noValidate
      onSubmit={submit}
      onChange={resetError}
      aria-busy={busy}
      data-first-login={firstLogin}
      autoComplete="off"
      aria-label="Spark 账号登录"
    >
      <div className="login-heading">
        <Brand compact={!firstLogin} />
        <h1>
          {title || (state.session.expired ? '重新登录 Spark' : '登录 Spark')}
        </h1>
      </div>
      {hint ? (
        <p className="login-hint">{hint}</p>
      ) : (
        state.session.expired && (
          <p className="login-hint">
            会话已到期。本机记录已保留，登录原账号后继续同步。
          </p>
        )
      )}
      <label>
        邮箱
        <Mail aria-hidden="true" />
        <input
          type="email"
          placeholder="Spark 账号邮箱"
          name="email"
          aria-invalid={invalid === 'email'}
          aria-describedby={invalid === 'email' ? errorID : undefined}
          required
          autoFocus
          defaultValue={state.session.account_label || ''}
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
        />
      </label>
      <label>
        密码
        <LockKeyhole aria-hidden="true" />
        <input
          placeholder="输入密码"
          ref={password}
          type="password"
          name="password"
          aria-invalid={invalid === 'password'}
          aria-describedby={invalid === 'password' ? errorID : undefined}
          required
          autoComplete="off"
          disabled={busy}
        />
      </label>
      <Notice text={error} id={errorID} />
      <p className="login-scope">
        <ShieldCheck aria-hidden="true" />
        登录此设备将同时授权本机保存、读取及编辑你的 Spark
        笔记，可随时在网页端撤销会话。
      </p>
      <div className="login-actions">
        {onCancel && (
          <button type="button" disabled={busy} onClick={onCancel}>
            稍后再说
          </button>
        )}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? '正在登录…' : '登录'}
        </button>
      </div>
    </form>
  );
}
