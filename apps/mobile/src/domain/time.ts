/**
 * Time helpers. These convert and format instants; they do NOT expand recurrence rules
 * (occurrences always come from the backend).
 */

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const partsCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsCache.set(tz, f);
  }
  return f;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Wall-clock parts of an instant in `tz`. */
export function localParts(instantMs: number, tz: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(instantMs))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

/** UTC offset (ms) of `tz` at an instant: local wall time minus UTC. */
export function tzOffsetMs(instantMs: number, tz: string): number {
  const p = localParts(instantMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Local wall time in `tz` -> UTC instant (ms), using the backend's DST policy
 * (docs/recurrence-and-timezones.md): a nonexistent time is shifted forward by the gap
 * (pre-transition offset), an ambiguous time resolves to the first (earlier) instant.
 */
export function zonedToInstant(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz: string,
): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const candidates = new Set<number>([
    tzOffsetMs(guess - 24 * 3600_000, tz),
    tzOffsetMs(guess + 24 * 3600_000, tz),
    tzOffsetMs(guess, tz),
  ]);
  const valid: number[] = [];
  for (const off of candidates) {
    const t = guess - off;
    if (tzOffsetMs(t, tz) === off) valid.push(t);
  }
  if (valid.length > 0) return Math.min(...valid); // ambiguous -> earlier instant
  // Gap: use the offset in force before the transition (the smaller one).
  return guess - Math.min(...candidates);
}

/** Whole-second ISO-8601 UTC (the backend stores seconds; sub-second input is truncated server-side). */
export function toIsoUtc(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** Aware ISO string with explicit "Z" for a local date+time in `tz`. */
export function localToIso(date: string, time: string, tz: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  return toIsoUtc(zonedToInstant(y, mo, d, h, mi, tz));
}

export function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** {date: "YYYY-MM-DD", time: "HH:mm"} of an ISO instant in `tz`. */
export function isoToLocalFields(iso: string, tz: string): { date: string; time: string } {
  const p = localParts(Date.parse(iso), tz);
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

export function formatInstant(iso: string, tz: string, opts: { allDay?: boolean } = {}): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(opts.allDay ? {} : { hour: 'numeric', minute: '2-digit' }),
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function formatTimeOnly(iso: string, tz: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}
