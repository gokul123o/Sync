import { z } from 'zod';
import {
  ACTION_COMPLETE,
  ACTION_SKIP,
  ACTION_SNOOZE,
  ACTION_TAKEN,
  type DesiredNotification,
} from '@/notifications/planner';
import { DEFAULT_ACTION, type ResponseLike } from '@/notifications/response';

/**
 * lifesync:// URLs are the ONLY way a Windows toast reaches the app (tap, Snooze, Complete).
 * They are built here for scheduling and strictly validated here on activation: anything that is not
 * exactly this shape is ignored before navigation or any mutation.
 */
const uuid = z.string().uuid();
const schema = z.object({
  a: z.enum(['open', 'snooze', 'complete', 'taken', 'skip']),
  o: uuid,
  r: uuid,
  s: z.union([uuid, z.literal('')]),
  rec: z.enum(['0', '1']),
  t: z.string().regex(/^\d{10,15}$/),
  fp: z.string().max(1000),
  // Phase 5 (optional, so URLs of already-scheduled toasts keep working)
  k: z.enum(['reminder', 'birthday', 'meeting', 'daily_alert', 'alarm', 'medication']).optional(),
  adv: z
    .string()
    .regex(/^[md]\d{1,5}$/)
    .optional(),
});

export interface Activation {
  action: 'open' | 'snooze' | 'complete' | 'taken' | 'skip';
  occurrenceId: string;
  reminderId: string;
  seriesId: string | null;
  recurring: boolean;
  fireAt: number;
  fp: string;
  kind?: NonNullable<z.infer<typeof schema>['k']>;
  advance?: string;
}

export function buildUrl(n: DesiredNotification, action: Activation['action']): string {
  const q = new URLSearchParams({
    a: action,
    o: n.occurrenceId,
    r: n.reminderId,
    s: n.data.seriesId ?? '',
    rec: n.data.recurring ? '1' : '0',
    t: String(n.fireAt),
    fp: n.fingerprint,
    k: n.kind,
  });
  if (n.advance) q.set('adv', n.advance);
  return `lifesync://${action === 'open' ? 'open' : 'action'}?${q.toString()}`;
}

export function parseActivationUrl(raw: string): Activation | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'lifesync:' || (url.hostname !== 'open' && url.hostname !== 'action')) return null;
  const params: Record<string, string> = {};
  for (const [k, v] of url.searchParams) params[k] = v;
  const parsed = schema.safeParse(params);
  if (!parsed.success) return null;
  const p = parsed.data;
  if ((url.hostname === 'open') !== (p.a === 'open')) return null; // host and action must agree
  return {
    action: p.a,
    occurrenceId: p.o,
    reminderId: p.r,
    seriesId: p.s || null,
    recurring: p.rec === '1',
    fireAt: Number(p.t),
    fp: p.fp,
    kind: p.k,
    advance: p.adv,
  };
}

/** Fingerprint stored in a scheduled toast's launch URL (used by the reconciler to detect changes). */
export function fingerprintFromLaunch(launch: string): string | null {
  try {
    return new URL(launch).searchParams.get('fp');
  } catch {
    return null;
  }
}

const ACTION_IDS = {
  open: DEFAULT_ACTION,
  snooze: ACTION_SNOOZE,
  complete: ACTION_COMPLETE,
  taken: ACTION_TAKEN,
  skip: ACTION_SKIP,
} as const;

export function toResponse(a: Activation): ResponseLike {
  return {
    actionIdentifier: ACTION_IDS[a.action],
    notification: {
      // The scheduled fire time identifies THIS notification instance, so a repeated click maps to
      // the same deterministic operation id, while a later (re-scheduled) instance gets its own.
      date: a.fireAt,
      request: {
        identifier: `occ:${a.occurrenceId}${a.advance ? `+${a.advance}` : ''}`,
        content: {
          data: {
            v: 1,
            occurrenceId: a.occurrenceId,
            reminderId: a.reminderId,
            seriesId: a.seriesId,
            recurring: a.recurring,
            fireAt: a.fireAt,
            fp: a.fp,
            ...(a.kind ? { k: a.kind } : {}),
            ...(a.advance ? { adv: a.advance } : {}),
          },
        },
      },
    },
  };
}
