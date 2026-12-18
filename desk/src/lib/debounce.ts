import { useEffect, useMemo, useRef } from 'react';

// A stable callback that runs fn once things go quiet for `ms`.
export function useDebounced(fn: () => void, ms = 500): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return useMemo(() => () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => ref.current(), ms);
  }, [ms]);
}
