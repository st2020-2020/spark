import bird from '../../../../assets/brand/Bird.svg';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { projectToneClass } from '../lib/projectTone';

// Artwork shared with the macOS client (assets/). All of it is decorative.

export function BirdMark() {
  return <img src={bird} alt="" className="qy-bird" />;
}

/** The bird resting in front of a detail of the painting: empty states and sign-in. */
export function MeadowScene({ className = '' }: { className?: string }) {
  if (isAndroidWorkspace) {
    return (
      <span className={`sp-android-bird-scene ${className}`} aria-hidden="true">
        <img src={bird} alt="" />
      </span>
    );
  }
  return (
    <span className={`qy-scene ${className}`} aria-hidden="true">
      <img src={bird} alt="" />
    </span>
  );
}

/**
 * A seal cut from the site's own name, or its domain until that is known, in one colour per
 * domain. No icon is fetched from anywhere.
 */
export function SiteSeal({ url, site }: { url: string; site?: string | null }) {
  const domain = new URL(url).hostname.replace(/^www\./, '');
  return (
    <span className={`qy-seal ${projectToneClass(domain)}`} aria-hidden="true">
      {(Array.from(site?.trim() || domain)[0] ?? '').toUpperCase()}
    </span>
  );
}

/** Each project tone has its own pressed plant (qingye.css maps tone to picture). */
export function Sprig({ projectId, className = '' }: { projectId: string; className?: string }) {
  return <span className={`qy-sprig ${projectToneClass(projectId)} ${className}`} aria-hidden="true" />;
}
