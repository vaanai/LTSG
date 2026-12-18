// The LTSG mark: a seated figure on a lotus, drawn in a few lines.
// "Let that shit go." Original, minimal, inherits the text colour.
export function Logo({ size = 24, title = 'LTSG' }: { size?: number; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={title} className="logo">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="16" cy="9.2" r="6.4" strokeOpacity=".3" />
        <circle cx="16" cy="9.4" r="2.9" />
        <circle cx="16" cy="5.6" r=".9" />
        <path d="M13 13.6c-1.4.6-2.2 2-2.4 4l-.4 3.3M19 13.6c1.4.6 2.2 2 2.4 4l.4 3.3" />
        <path d="M7 23.6c1.6-2.2 5.2-3 9-3s7.4.8 9 3c-3 1.5-15 1.5-18 0z" />
        <path d="M14 21.6q2 1.4 4 0" />
        <path d="M6 26.6q10 3.4 20 0M10 26.9q2-2 4 .8M18 27.7q2-2.8 4-.8" />
      </g>
    </svg>
  );
}
