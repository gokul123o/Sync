import { useEffect, useState } from 'react';

/** Re-renders every `ms` with the current time, so "in 12 min" and "today" stay honest. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** "in 25 min", "in 3 h", "now", or "" when it is not within the next day. */
export function untilLabel(targetMs: number, nowMs: number): string {
  const min = Math.round((targetMs - nowMs) / 60_000);
  if (min < 0) return '';
  if (min < 1) return 'now';
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `in ${h} h` : `in ${h} h ${min % 60} min`;
  return '';
}
