import { Link } from 'react-router-dom';
import { isAndroidWorkspace } from '../lib/androidWorkspace';
import { GalleryLogo } from './GalleryLogo';
import { BirdMark } from './JournalArt';

const SPARK_PATH =
  'M12 2.25c.72 5.06 3.68 8.02 8.75 8.75v2c-5.07.73-8.03 3.69-8.75 8.75h-2C9.27 16.69 6.31 13.73 1.25 13v-2c5.06-.73 8.02-3.69 8.75-8.75h2Z';

/** Four-point spark glyph; inherits currentColor. */
export function SparkGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 22 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d={SPARK_PATH} />
    </svg>
  );
}

function BrandMark() {
  return (
    <span className="sp-brand-mark" aria-hidden="true">
      {isAndroidWorkspace ? <GalleryLogo /> : <BirdMark />}
    </span>
  );
}

export function BrandLockup() {
  return (
    <>
      <BrandMark />
      <span className="sp-brand-word">{isAndroidWorkspace ? '灵光' : 'Spark'}</span>
    </>
  );
}

/** Brand lockup used by the sidebar, top bar and drawer. */
export function BrandLink({ className = '' }: { className?: string }) {
  return (
    <Link to="/inbox" className={`sp-brand ${className}`}>
      <BrandLockup />
    </Link>
  );
}
