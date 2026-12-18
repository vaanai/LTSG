// Demo mode (built with `--mode demo`, see .env.demo): the whole HQ box runs in
// the page. fetch('/api/...') and EventSource('/api/stream') are answered by the
// same fake box the dev mock server uses (dev/mock-box.mjs), so the desk can be
// tried from any static host with nothing behind it. Never part of the normal
// build: main.tsx only imports this behind import.meta.env.VITE_DEMO.
import { createMockBox, type MockBox, type MockEvent } from '../../dev/mock-box.mjs';
import settings from '../../../config/hq.settings.example.json';

// "Start empty" shows the first run (no projects yet); kept for this tab only.
const EMPTY_KEY = 'ltsg.demo.empty';
const empty = sessionStorage.getItem(EMPTY_KEY) === '1';
const box: MockBox = createMockBox({ settings, empty });
const LATENCY_MS = 120; // a little, so pending states show the way they would on the phone

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The box path a request is for ('/api/board', '/health'), or null when it
// isn't for the box. Under a sub-path host (example.com/ltsg/) the desk still
// asks for /api/..., so only the tail matters.
function boxPath(input: RequestInfo | URL): { path: string; query: URLSearchParams } | null {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw, location.href);
  if (url.origin !== location.origin) return null;
  const i = url.pathname.indexOf('/api/');
  if (i !== -1) return { path: url.pathname.slice(i), query: url.searchParams };
  if (url.pathname.endsWith('/health')) return { path: '/health', query: url.searchParams };
  return null;
}

function installFetch(): void {
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = boxPath(input);
    if (!target) return real(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let body: unknown = {};
    if (typeof init?.body === 'string' && init.body) {
      try { body = JSON.parse(init.body); } catch { return json(400, { error: 'bad JSON' }); }
    }
    await sleep(LATENCY_MS);
    const out = await box.handle({ method, path: target.path, query: target.query, body });
    if (out.text !== undefined) return new Response(out.text, { status: out.status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    // Serialised, so the page never holds the box's own objects.
    return json(out.status, out.json);
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body ?? null), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

// Just enough of EventSource for the desk's live store: 'hq' events, open/error,
// readyState and close. Replays from ?after_id like the real stream.
class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly url: string;
  readonly withCredentials: boolean;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private off: (() => void) | null = null;

  constructor(url: string | URL, init?: EventSourceInit) {
    super();
    this.url = new URL(String(url), location.href).href;
    this.withCredentials = !!init?.withCredentials;
    const after = Number(new URL(this.url).searchParams.get('after_id') ?? NaN);
    setTimeout(() => {
      if (this.readyState === 2) return;
      this.readyState = 1;
      const open = new Event('open');
      this.onopen?.(open);
      this.dispatchEvent(open);
      this.off = box.subscribe(after, (ev: MockEvent) => {
        if (this.readyState !== 1) return;
        const msg = new MessageEvent('hq', { data: JSON.stringify(ev), lastEventId: String(ev.id) });
        this.dispatchEvent(msg);
      });
    }, LATENCY_MS);
  }

  close(): void {
    this.readyState = 2;
    this.off?.();
    this.off = null;
  }
}

function installEventSource(): void {
  const Real = window.EventSource;
  const Demo = function (this: unknown, url: string | URL, init?: EventSourceInit) {
    const u = new URL(String(url), location.href);
    if (u.origin === location.origin && u.pathname.includes('/api/stream')) return new DemoEventSource(url, init);
    return new Real(url, init);
  } as unknown as typeof EventSource;
  Object.assign(Demo, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  window.EventSource = Demo;
}

// The calm ribbon across the top: it's a demo, and a way to start over.
function installRibbon(): void {
  const bar = document.createElement('div');
  bar.className = 'demo-ribbon';
  bar.setAttribute('role', 'note');
  const text = document.createElement('span');
  const b = document.createElement('b');
  b.textContent = 'Demo';
  text.append(b, ' · nothing here is real. Answer, merge, ask: it all stays in this tab.');
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'demo-reset';
  reset.textContent = 'Reset';
  reset.title = 'Start the demo over';
  // The box lives in this page's memory, so a fresh load is a fresh box.
  const restart = (asEmpty: boolean) => {
    box.stop();
    if (asEmpty) sessionStorage.setItem(EMPTY_KEY, '1'); else sessionStorage.removeItem(EMPTY_KEY);
    location.hash = '#/';
    location.reload();
  };
  reset.addEventListener('click', () => restart(empty));
  const other = document.createElement('button');
  other.type = 'button';
  other.className = 'demo-reset';
  other.textContent = empty ? 'Full company' : 'Start empty';
  other.title = empty ? 'Back to the company with work in flight' : 'See the first run: no projects yet';
  other.addEventListener('click', () => restart(!empty));
  bar.append(text, reset, other);
  document.body.prepend(bar);
  document.documentElement.classList.add('is-demo');
}

export function installDemo(): void {
  installFetch();
  installEventSource();
  installRibbon();
}
