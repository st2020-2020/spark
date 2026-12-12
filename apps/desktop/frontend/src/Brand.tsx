import './brand.css';

export function Brand({
  compact = false,
  className = '',
}: {
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label="Spark"
      className={`brand${compact ? ' brand-compact' : ''} ${className}`.trim()}
    >
      <span className="brand-bird" />
      {!compact && (
        <>
          <span className="brand-word" />
          <svg aria-hidden="true" className="brand-stroke" viewBox="0 0 116 9">
            <path
              d="M1 1C12 8 39 6 63 5Q87 4.8 114 4.4Q94 5 69 6Q9 10 1 1Z"
              fill="none"
              stroke="#d85631"
              strokeWidth="1.1"
              strokeLinecap="round"
              pathLength="100"
            />
          </svg>
        </>
      )}
    </span>
  );
}
