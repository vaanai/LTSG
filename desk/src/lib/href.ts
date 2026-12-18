// Links that leave React Router (full page loads): a real path on the box, a
// #/path in the demo build (hash routes, any static host).
const HASH = import.meta.env.VITE_DEMO === '1';

export function appHref(path: string): string {
  return HASH ? `${location.pathname}${location.search}#${path}` : path;
}

// Where the desk is now, as a router path ("/items/42?x=1").
export function currentPath(): string {
  return HASH ? (location.hash.slice(1) || '/') : location.pathname + location.search;
}
