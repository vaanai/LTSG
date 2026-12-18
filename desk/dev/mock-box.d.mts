// Types for mock-box.mjs, so the desk's demo build can import it.
export interface MockEvent { id: number; [k: string]: unknown }
export interface MockRequest {
  method: string;
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  headers?: Record<string, string | undefined>;
}
export interface MockResponse { status: number; json?: unknown; text?: string; cookie?: string }
export interface MockBox {
  handle(req: MockRequest): Promise<MockResponse>;
  subscribe(afterId: number, fn: (ev: MockEvent) => void): () => void;
  stop(): void;
  authed(headers?: Record<string, string | undefined>): boolean;
}
export function createMockBox(opts?: {
  settings?: unknown;
  token?: string | null;
  tickMs?: number | string;
  empty?: boolean;
  newsTicks?: number | string;
}): MockBox;
