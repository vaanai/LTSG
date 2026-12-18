// The LTSG mark: a seated Buddha in meditation (hands resting in the lap, a
// soft halo, a lotus seat), after the poster that named the company: "let
// that shit go". One colour (inherits the text colour); the lines of the arms
// and hands are cut out with a mask, so it sits on any background.
// Keep the shapes in step with dev/icons.mjs (favicon and app icons).
import { useId } from 'react';

export function Logo({ size = 24, title = 'LTSG' }: { size?: number; title?: string }) {
  const mask = `ltsg-cut-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={title || undefined} aria-hidden={title ? undefined : true} className="logo">
      <mask id={mask}>
        <rect width="64" height="64" fill="#fff" />
        <g stroke="#000" fill="none" strokeLinecap="round">
          <path strokeWidth="1.6" d="M22.4 33.2c-1.2 3.2-1.7 6.4-1 8.6.7 2.2 3.4 3.5 7 4M41.6 33.2c1.2 3.2 1.7 6.4 1 8.6-.7 2.2-3.4 3.5-7 4" />
          <ellipse strokeWidth="1.5" cx="32" cy="45.4" rx="3.3" ry="1.5" />
        </g>
      </mask>
      <g fill="currentColor" mask={`url(#${mask})`}>
        <circle cx="32" cy="18.5" r="11.5" opacity=".2" />
        <circle cx="32" cy="9.4" r="1.5" />
        <ellipse cx="32" cy="12.6" rx="3.6" ry="3" />
        <ellipse cx="32" cy="19" rx="5.6" ry="6.4" />
        <path d="M26.9 17.2c-.9.1-1.3 1-1.1 2.4l.5 3.4c.2.8.8 1.1 1.3.7zM37.1 17.2c.9.1 1.3 1 1.1 2.4l-.5 3.4c-.2.8-.8 1.1-1.3.7z" />
        <path d="M29.6 24.4h4.8l.4 2.4c4.4.4 7.6 2.2 9 5.6 1.3 3.2 1.6 6.6 2.5 9.8 2.6.6 6.4 2 7.4 4.6.8 2.2-.4 3.8-3.3 4.6-4.4 1.2-11 1.6-18.4 1.6s-14-.4-18.4-1.6c-2.9-.8-4.1-2.4-3.3-4.6 1-2.6 4.8-4 7.4-4.6.9-3.2 1.2-6.6 2.5-9.8 1.4-3.4 4.6-5.2 9-5.6z" />
        <path d="M10.5 55.2c6.4 2.6 14 3.6 21.5 3.6s15.1-1 21.5-3.6c-1.4 3.4-9.6 5.6-21.5 5.6s-20.1-2.2-21.5-5.6z" opacity=".75" />
      </g>
    </svg>
  );
}
