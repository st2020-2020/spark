import type { ReactNode } from 'react';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { BrandLockup } from './Brand';
import { JarScene } from './Illustrations';

function AuthLandscape() {
  return (
    <svg className="sp-auth-landscape" viewBox="0 0 360 136" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="121" cy="55" r="30" fill="var(--sp-spark)" />
      <path opacity=".13" d="M0 64Q20 53 39 58C73 67 79 85 114 85Q155 85 195 94H0Z" />
      <path opacity=".32" d="M0 72C33 64 39 78 70 85L124 94H0ZM360 39C303 45 298 71 251 73Q219 75 187 94H360Z" />
      <path opacity=".1" d="M0 94H360V136H0Z" />
      <path opacity=".7" d="M360 61C340 57 314 64 293 73C272 82 262 76 237 90L216 94H360Z" />
      <path d="M360 73Q346 69 325 76T288 80Q262 80 238 98H360Z" />
      <g stroke="var(--gallery-ink)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path fill="var(--gallery-surface)" d="M272 84L276 46H289L293 82L281 81Z" />
        <path fill="var(--sp-spark)" d="M277 46V35H288V46Z" />
        <path fill="var(--gallery-ink)" d="M274 35L282.5 28L291 35ZM282.5 28V23M273 46H292M282.5 54V58M282.5 68V72" />
        <path fill="none" d="M190 36Q194 33 198 38Q201 32 206 33M212 25Q215 23 218 26Q220 22 224 23" />
      </g>
      <path fill="var(--gallery-surface)" d="M146 101H164V74ZM167 82V101H179Z" />
      <path fill="var(--gallery-ink)" d="M143 104H182L176 109H150Z" />
      <path fill="none" stroke="currentColor" strokeLinecap="round" opacity=".46" strokeWidth="1.5"
        d="M0 94H360M73 103H99M120 112H158M152 118H171M178 113H207M265 106H299M315 118H355M36 124H66" />
    </svg>
  );
}

/** Shared frame for login, registration and password reset. */
export function AuthLayout({
  title,
  subtitle,
  devNotice,
  messages,
  footer,
  children,
}: {
  title: string;
  subtitle?: string;
  devNotice?: ReactNode;
  messages?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="sp-auth-page">
      <div className="sp-auth-shell">
        <aside className="sp-auth-aside">
          <div className="sp-auth-brand">
            <BrandLockup />
          </div>
          {isAndroidWorkspace ? <AuthLandscape /> : (
            <>
              <JarScene animated className="sp-auth-art" />
              <p className="sp-auth-tagline">把一闪而过的念头，先装进瓶子里。</p>
              <p className="sp-auth-tagline-sub">记下文字和网址，归到正在做的项目，需要时再找回来。</p>
            </>
          )}
        </aside>

        <main className="sp-auth-main">
          {devNotice && <div className="sp-auth-dev">{devNotice}</div>}
          <div className="sp-auth-card">
            <div className="sp-auth-head">
              <h1 className="sp-auth-title">{title}</h1>
              {subtitle && <p className="sp-auth-subtitle">{subtitle}</p>}
            </div>
            {messages && <div className="sp-auth-messages">{messages}</div>}
            {children}
            <div className="sp-auth-links">{footer}</div>
          </div>
        </main>
      </div>
    </div>
  );
}
