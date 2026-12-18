// Light, dark, or follow the system. Stored per browser; the CSS reads
// html[data-theme] and falls back to prefers-color-scheme when it's "system".
export type Theme = 'system' | 'light' | 'dark';
const KEY = 'ltsg.theme';
const BAR = { light: '#f7f5f0', dark: '#121316' };

export function getTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch { return 'system'; }
}

export function setTheme(t: Theme): void {
  try {
    if (t === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch { /* private mode: this visit only */ }
  applyTheme(t);
}

export function applyTheme(t: Theme = getTheme()): void {
  const root = document.documentElement;
  if (t === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
  // The phone's status bar follows the chosen theme, not only the system one.
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = (m.getAttribute('media') ?? '').includes('dark') ? 'dark' : 'light';
    m.content = t === 'system' ? BAR[scheme] : BAR[t];
  }
}
