/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** '1' in the demo build (`--mode demo`): fake box in the page, hash routes. */
  readonly VITE_DEMO?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
