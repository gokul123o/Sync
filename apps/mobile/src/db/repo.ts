import type { ApiAdherence, ApiOccurrence, ApiReminder, ReminderKind } from '@/api/types';
import {
  OccurrenceItem,
  OccurrenceRow,
  PLAIN_SERIES,
  ReminderRow,
  SeriesInfo,
  apiOccurrenceToRow,
  apiReminderToRow,
  occurrenceToItem,
  reminderToItem,
} from '@/domain/model';
import {
  OccurrencePatch,
  OutboxOp,
  ReminderPatch,
  applyOccurrencePatch,
  applyReminderPatch,
} from '@/domain/ops';
import type { Db, SqlValue } from './types';

// ------------------------------------------------------------------ kv

export async function getKv(db: Db, key: string): Promise<string | null> {
  return (
    (await db.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', [key]))?.value ?? null
  );
}

export async function setKv(db: Db, key: string, value: string): Promise<void> {
  await db.run(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
  );
}

export async function delKv(db: Db, key: string): Promise<void> {
  await db.run('DELETE FROM kv WHERE key = ?', [key]);
}

export async function getJson<T>(db: Db, key: string, fallback: T): Promise<T> {
  const raw = await getKv(db, key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const setJson = (db: Db, key: string, v: unknown) => setKv(db, key, JSON.stringify(v));

// ------------------------------------------------------------------ row mapping

interface RawReminder {
  id: string;
  title: string;
  description: string;
  category: string;
  due_at: string;
  timezone: string;
  all_day: number;
  priority: number;
  is_completed: number;
  completed_at: string | null;
  snoozed_until: string | null;
  recurrence: string | null;
  kind: string;
  details: string;
  enabled: number;
  revision: number;
  server_json: string | null;
  local_only: number;
}

function parseDetails(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toReminderRow(r: RawReminder): ReminderRow {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    category: r.category,
    due_at: r.due_at,
    timezone: r.timezone,
    all_day: !!r.all_day,
    priority: r.priority,
    is_completed: !!r.is_completed,
    completed_at: r.completed_at,
    snoozed_until: r.snoozed_until,
    recurrence: r.recurrence ? JSON.parse(r.recurrence) : null,
    kind: (r.kind || 'reminder') as ReminderRow['kind'],
    details: parseDetails(r.details),
    enabled: r.enabled !== 0,
    revision: r.revision,
    local_only: !!r.local_only,
  };
}

async function writeReminder(
  db: Db,
  r: ReminderRow,
  serverJson: string | null | undefined,
  deletedLocal = false,
): Promise<void> {
  const existing =
    serverJson === undefined
      ? ((
          await db.get<{ server_json: string | null }>(
            'SELECT server_json FROM reminders WHERE id = ?',
            [r.id],
          )
        )?.server_json ?? null)
      : serverJson;
  await db.run(
    `INSERT INTO reminders (id,title,description,category,due_at,timezone,all_day,priority,is_completed,completed_at,snoozed_until,recurrence,kind,details,enabled,revision,server_json,local_only,deleted_local)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, category=excluded.category,
       due_at=excluded.due_at, timezone=excluded.timezone, all_day=excluded.all_day, priority=excluded.priority,
       is_completed=excluded.is_completed, completed_at=excluded.completed_at, snoozed_until=excluded.snoozed_until,
       recurrence=excluded.recurrence, kind=excluded.kind, details=excluded.details, enabled=excluded.enabled,
       revision=excluded.revision, server_json=excluded.server_json,
       local_only=excluded.local_only, deleted_local=excluded.deleted_local`,
    [
      r.id,
      r.title,
      r.description,
      r.category,
      r.due_at,
      r.timezone,
      r.all_day ? 1 : 0,
      r.priority,
      r.is_completed ? 1 : 0,
      r.completed_at,
      r.snoozed_until,
      r.recurrence ? JSON.stringify(r.recurrence) : null,
      r.kind,
      JSON.stringify(r.details ?? {}),
      r.enabled ? 1 : 0,
      r.revision,
      existing,
      r.local_only ? 1 : 0,
      deletedLocal ? 1 : 0,
    ],
  );
}

export async function getReminder(db: Db, id: string): Promise<ReminderRow | undefined> {
  const r = await db.get<RawReminder>('SELECT * FROM reminders WHERE id = ?', [id]);
  return r ? toReminderRow(r) : undefined;
}

export async function getServerReminder(db: Db, id: string): Promise<ApiReminder | null> {
  const r = await db.get<{ server_json: string | null }>(
    'SELECT server_json FROM reminders WHERE id = ?',
    [id],
  );
  return r?.server_json ? (JSON.parse(r.server_json) as ApiReminder) : null;
}

export interface ReminderFilter {
  search?: string;
  completed?: boolean;
  category?: string;
  /** Only this kind. Without it, specialised kinds are EXCLUDED so they never clutter the plain list. */
  kind?: ReminderKind;
  limit?: number;
  offset?: number;
}

export async function listReminders(db: Db, f: ReminderFilter = {}): Promise<ReminderRow[]> {
  const where: string[] = ['deleted_local = 0'];
  const params: SqlValue[] = [];
  if (f.kind) {
    where.push('kind = ?');
    params.push(f.kind);
  } else {
    where.push("kind = 'reminder'");
  }
  if (f.completed !== undefined) {
    where.push('is_completed = ?');
    params.push(f.completed ? 1 : 0);
  }
  if (f.category) {
    where.push('category = ? COLLATE NOCASE');
    params.push(f.category);
  }
  if (f.search) {
    where.push("(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
    const like = `%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like);
  }
  params.push(f.limit ?? 100, f.offset ?? 0);
  const rows = await db.all<RawReminder>(
    `SELECT * FROM reminders WHERE ${where.join(' AND ')} ORDER BY is_completed ASC, due_at ASC, id ASC LIMIT ? OFFSET ?`,
    params,
  );
  return rows.map(toReminderRow);
}

export async function listCategories(db: Db): Promise<string[]> {
  const rows = await db.all<{ category: string }>(
    "SELECT DISTINCT category FROM reminders WHERE category <> '' ORDER BY category COLLATE NOCASE",
  );
  return rows.map((r) => r.category);
}

// ------------------------------------------------------------------ outbox reads

interface RawOp extends Omit<OutboxOp, 'data' | 'conflict'> {
  data: string;
  conflict_json: string | null;
}

function toOp(r: RawOp): OutboxOp {
  const { conflict_json, data, ...rest } = r;
  return {
    ...rest,
    data: JSON.parse(data),
    conflict: conflict_json ? JSON.parse(conflict_json) : null,
  };
}

export async function activeOpsFor(
  db: Db,
  entityType: string,
  entityId: string,
): Promise<OutboxOp[]> {
  const rows = await db.all<RawOp>(
    `SELECT * FROM outbox WHERE entity_type = ? AND entity_id = ? AND state IN ('pending','blocked') ORDER BY seq`,
    [entityType, entityId],
  );
  return rows.map(toOp);
}

export async function listOutbox(db: Db): Promise<OutboxOp[]> {
  return (await db.all<RawOp>('SELECT * FROM outbox ORDER BY seq')).map(toOp);
}

export async function countOutbox(
  db: Db,
): Promise<{ pending: number; conflict: number; rejected: number; blocked: number }> {
  const rows = await db.all<{ state: string; n: number }>(
    'SELECT state, COUNT(*) AS n FROM outbox GROUP BY state',
  );
  const m = Object.fromEntries(rows.map((r) => [r.state, r.n]));
  return {
    pending: m.pending ?? 0,
    conflict: m.conflict ?? 0,
    rejected: m.rejected ?? 0,
    blocked: m.blocked ?? 0,
  };
}

// ------------------------------------------------------------------ recompute effective state

/** Rebuild one reminder's effective row = last server snapshot + its still-active pending ops. */
export async function reapplyReminder(
  db: Db,
  id: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  const ops = await activeOpsFor(db, 'reminder', id);
  const server = await getServerReminder(db, id);
  let base: ReminderRow | null = server ? apiReminderToRow(server) : null;
  let deleted = false;
  for (const op of ops) {
    if (op.op_type === 'create' && !base) {
      const d = op.data as unknown as ReminderPatch & {
        title: string;
        due_at: string;
        timezone: string;
      };
      base = {
        id,
        title: d.title,
        description: d.description ?? '',
        category: d.category ?? '',
        due_at: d.due_at,
        timezone: d.timezone,
        all_day: d.all_day ?? false,
        priority: d.priority ?? 1,
        is_completed: false,
        completed_at: null,
        snoozed_until: null,
        recurrence: d.recurrence ?? null,
        kind: d.kind ?? 'reminder',
        details: d.details ?? {},
        enabled: d.enabled ?? true,
        revision: 0,
        local_only: true,
      };
    } else if (op.op_type === 'update' && base) {
      base = applyReminderPatch(base, op.data as ReminderPatch, nowIso);
    } else if (op.op_type === 'delete') {
      deleted = true;
    }
  }
  if (!base) {
    // Only a locally created reminder whose create op is gone (rejected/discarded): nothing to show.
    await db.run('DELETE FROM reminders WHERE id = ?', [id]);
    return;
  }
  // A pending delete only HIDES the row (so a rejected/conflicting delete can restore it).
  await writeReminder(db, { ...base, local_only: !server }, server ? undefined : null, deleted);
}

export async function reapplyOccurrence(
  db: Db,
  occurrenceId: string,
  nowIso = new Date().toISOString(),
): Promise<void> {
  const raw = await db.get<{ server_json: string | null }>(
    'SELECT server_json FROM occurrences WHERE occurrence_id = ?',
    [occurrenceId],
  );
  if (!raw?.server_json) return;
  const server = JSON.parse(raw.server_json) as ApiOccurrence;
  let row = apiOccurrenceToRow(server);
  for (const op of await activeOpsFor(db, 'occurrence', occurrenceId)) {
    row = applyOccurrencePatch(row, op.data as OccurrencePatch, nowIso, server);
  }
  await writeOccurrence(db, row, raw.server_json);
}

async function writeOccurrence(db: Db, o: OccurrenceRow, serverJson: string): Promise<void> {
  await db.run(
    `INSERT INTO occurrences (occurrence_id,series_id,original_start,timezone,all_day,scheduled_at,effective_at,overdue_at,snoozed_until,status,completed_at,title,description,category,priority,override_revision,series_revision,server_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(occurrence_id) DO UPDATE SET series_id=excluded.series_id, original_start=excluded.original_start, timezone=excluded.timezone,
       all_day=excluded.all_day, scheduled_at=excluded.scheduled_at, effective_at=excluded.effective_at, overdue_at=excluded.overdue_at,
       snoozed_until=excluded.snoozed_until, status=excluded.status, completed_at=excluded.completed_at, title=excluded.title,
       description=excluded.description, category=excluded.category, priority=excluded.priority,
       override_revision=excluded.override_revision, series_revision=excluded.series_revision, server_json=excluded.server_json`,
    [
      o.occurrence_id,
      o.series_id,
      o.original_start,
      o.timezone,
      o.all_day ? 1 : 0,
      o.scheduled_at,
      o.effective_at,
      o.overdue_at,
      o.snoozed_until,
      o.status,
      o.completed_at,
      o.title,
      o.description,
      o.category,
      o.priority,
      o.override_revision,
      o.series_revision,
      serverJson,
    ],
  );
}

// ------------------------------------------------------------------ applying authoritative server data

const NOT_DELETED_SERIES = 'series_id NOT IN (SELECT id FROM reminders WHERE deleted_local = 1)';

export const OCC_REFRESH_KEY = 'occ_refresh_needed';

/** Schedule-defining fields: if they change, cached occurrences of the series are invalid. */
function scheduleSignature(r: ApiReminder | null): string {
  return r
    ? JSON.stringify([r.recurrence, r.due_at, r.timezone, r.all_day, r.deleted_at !== null])
    : '';
}

export async function applyServerReminder(
  db: Db,
  snap: ApiReminder,
): Promise<{ scheduleChanged: boolean }> {
  const prev = await getServerReminder(db, snap.id);
  if (prev && prev.revision > snap.revision) return { scheduleChanged: false }; // stale snapshot
  if (snap.deleted_at) {
    await db.run('DELETE FROM reminders WHERE id = ?', [snap.id]);
    await db.run('DELETE FROM occurrences WHERE series_id = ?', [snap.id]);
    return { scheduleChanged: true };
  }
  const row = apiReminderToRow(snap);
  await writeReminder(db, row, JSON.stringify(snap));
  const changed = scheduleSignature(prev) !== scheduleSignature(snap);
  if (changed && (prev?.recurrence || snap.recurrence)) {
    await db.run('DELETE FROM occurrences WHERE series_id = ?', [snap.id]);
    await setKv(db, OCC_REFRESH_KEY, '1');
  }
  await reapplyReminder(db, snap.id);
  return { scheduleChanged: changed };
}

export async function applyServerOccurrence(db: Db, snap: ApiOccurrence): Promise<void> {
  const prev = await db.get<{ server_json: string | null }>(
    'SELECT server_json FROM occurrences WHERE occurrence_id = ?',
    [snap.occurrence_id],
  );
  if (prev?.server_json) {
    const p = JSON.parse(prev.server_json) as ApiOccurrence;
    if ((p.revision ?? p.override_revision) > (snap.revision ?? snap.override_revision)) return;
  }
  await writeOccurrence(db, apiOccurrenceToRow(snap), JSON.stringify(snap));
  await reapplyOccurrence(db, snap.occurrence_id);
}

/** Replace cached recurring occurrences inside [fromIso, toIso) with an authoritative feed result. */
export async function replaceOccurrenceWindow(
  db: Db,
  items: ApiOccurrence[],
  fromIso: string,
  toIso: string,
  prune = true,
): Promise<void> {
  if (prune) {
    const keep = new Set(items.map((i) => i.occurrence_id));
    const inRange = await db.all<{ occurrence_id: string }>(
      `SELECT occurrence_id FROM occurrences WHERE (effective_at >= ? AND effective_at < ?) OR (scheduled_at >= ? AND scheduled_at < ?)`,
      [fromIso, toIso, fromIso, toIso],
    );
    for (const r of inRange) {
      if (!keep.has(r.occurrence_id))
        await db.run('DELETE FROM occurrences WHERE occurrence_id = ?', [r.occurrence_id]);
    }
  }
  for (const it of items) {
    if (!it.recurring) continue; // one-time reminders are projected from the reminders table
    const seriesExists = await db.get('SELECT 1 AS x FROM reminders WHERE id = ?', [
      it.series_id ?? it.reminder_id,
    ]);
    if (!seriesExists) continue; // series arrives via pull; the next refresh picks the occurrences up
    await writeOccurrence(db, apiOccurrenceToRow(it), JSON.stringify(it));
    await reapplyOccurrence(db, it.occurrence_id);
  }
}

// ------------------------------------------------------------------ unified item queries

interface RawOcc extends Omit<OccurrenceRow, 'all_day'> {
  all_day: number;
}

function toOccRow(r: RawOcc): OccurrenceRow {
  return { ...r, all_day: !!r.all_day };
}

/** kind/details/enabled of the series behind cached occurrences (read live, so edits apply at once). */
async function seriesInfo(db: Db, rows: RawOcc[]): Promise<Map<string, SeriesInfo>> {
  const ids = [...new Set(rows.map((r) => r.series_id))];
  const out = new Map<string, SeriesInfo>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const found = await db.all<{ id: string; kind: string; details: string; enabled: number }>(
      `SELECT id, kind, details, enabled FROM reminders WHERE id IN (${chunk.map(() => '?').join(',')})`,
      chunk,
    );
    for (const f of found) {
      out.set(f.id, {
        kind: (f.kind || 'reminder') as SeriesInfo['kind'],
        details: parseDetails(f.details),
        enabled: f.enabled !== 0,
      });
    }
  }
  return out;
}

async function occToItems(db: Db, rows: RawOcc[], pend: Set<string>): Promise<OccurrenceItem[]> {
  const info = await seriesInfo(db, rows);
  return rows.map((r) =>
    occurrenceToItem(toOccRow(r), pend.has(r.occurrence_id), info.get(r.series_id) ?? PLAIN_SERIES),
  );
}

async function pendingEntityIds(db: Db): Promise<Set<string>> {
  const rows = await db.all<{ entity_id: string }>(
    "SELECT DISTINCT entity_id FROM outbox WHERE state IN ('pending','blocked','conflict')",
  );
  return new Set(rows.map((r) => r.entity_id));
}

export interface ItemFilter {
  status?: 'active' | 'completed' | 'skipped';
  /** effective_at >= from */
  from?: string;
  /** effective_at < to */
  to?: string;
  /** overdue_at <= overdueBefore (active only) */
  overdueBefore?: string;
  limit?: number;
}

/** Recurring occurrences + one-time reminders as one list ordered by effective time. */
export async function listItems(db: Db, f: ItemFilter = {}): Promise<OccurrenceItem[]> {
  const pend = await pendingEntityIds(db);
  const occWhere: string[] = [NOT_DELETED_SERIES];
  const remWhere: string[] = ['recurrence IS NULL', 'deleted_local = 0'];
  const oP: SqlValue[] = [];
  const rP: SqlValue[] = [];
  if (f.status) {
    occWhere.push('status = ?');
    oP.push(f.status);
    remWhere.push('is_completed = ?');
    rP.push(f.status === 'completed' ? 1 : 0);
    if (f.status === 'skipped') remWhere.push('0=1');
  }
  if (f.from) {
    occWhere.push('effective_at >= ?');
    oP.push(f.from);
    remWhere.push('COALESCE(snoozed_until, due_at) >= ?');
    rP.push(f.from);
  }
  if (f.to) {
    occWhere.push('effective_at < ?');
    oP.push(f.to);
    remWhere.push('COALESCE(snoozed_until, due_at) < ?');
    rP.push(f.to);
  }
  const limit = f.limit ?? 500;
  const occ = await occToItems(
    db,
    await db.all<RawOcc>(
      `SELECT * FROM occurrences WHERE ${occWhere.join(' AND ')} ORDER BY effective_at ASC LIMIT ?`,
      [...oP, limit],
    ),
    pend,
  );
  const rem = (
    await db.all<RawReminder>(
      `SELECT * FROM reminders WHERE ${remWhere.join(' AND ')} ORDER BY COALESCE(snoozed_until, due_at) ASC LIMIT ?`,
      [...rP, limit],
    )
  ).map((r) => ({
    ...reminderToItem(toReminderRow(r)),
    pending: pend.has(r.id) || !!r.local_only,
  }));
  let items = [...occ, ...rem];
  if (f.overdueBefore)
    items = items.filter((i) => i.status === 'active' && i.overdue_at <= f.overdueBefore!);
  items.sort(
    (a, b) =>
      a.effective_at.localeCompare(b.effective_at) ||
      a.occurrence_id.localeCompare(b.occurrence_id),
  );
  return items.slice(0, limit);
}

export async function listCompletedItems(
  db: Db,
  limit = 50,
  offset = 0,
): Promise<OccurrenceItem[]> {
  const pend = await pendingEntityIds(db);
  const occ = await occToItems(
    db,
    await db.all<RawOcc>(
      `SELECT * FROM occurrences WHERE status = 'completed' AND ${NOT_DELETED_SERIES} ORDER BY completed_at DESC LIMIT ?`,
      [limit + offset],
    ),
    pend,
  );
  const rem = (
    await db.all<RawReminder>(
      'SELECT * FROM reminders WHERE is_completed = 1 AND recurrence IS NULL AND deleted_local = 0 ORDER BY completed_at DESC LIMIT ?',
      [limit + offset],
    )
  ).map((r) => ({ ...reminderToItem(toReminderRow(r)), pending: pend.has(r.id) }));
  return [...occ, ...rem]
    .sort((a, b) => (b.completed_at ?? '').localeCompare(a.completed_at ?? ''))
    .slice(offset, offset + limit);
}

export async function listSeriesOccurrences(
  db: Db,
  seriesId: string,
  fromIso: string,
  limit = 10,
): Promise<OccurrenceItem[]> {
  const pend = await pendingEntityIds(db);
  const rows = await db.all<RawOcc>(
    `SELECT * FROM occurrences WHERE series_id = ? AND effective_at >= ? AND ${NOT_DELETED_SERIES} ORDER BY effective_at ASC LIMIT ?`,
    [seriesId, fromIso, limit],
  );
  return occToItems(db, rows, pend);
}

export async function getItem(db: Db, occurrenceId: string): Promise<OccurrenceItem | undefined> {
  const o = await db.get<RawOcc>('SELECT * FROM occurrences WHERE occurrence_id = ?', [
    occurrenceId,
  ]);
  if (o) return (await occToItems(db, [o], await pendingEntityIds(db)))[0];
  const r = await getReminder(db, occurrenceId);
  if (!r || r.recurrence) return undefined;
  return {
    ...reminderToItem(r),
    pending: r.local_only || (await pendingEntityIds(db)).has(occurrenceId),
  };
}

// ------------------------------------------------------------------ medication adherence (append-only)

export interface AdherenceRow {
  id: string;
  medication_id: string;
  medication_name: string;
  occurrence_id: string;
  original_start: string;
  scheduled_at: string;
  status: ApiAdherence['status'];
  occurred_at: string;
  snoozed_until: string | null;
  revision: number;
  /** Not yet confirmed by the server (still in the outbox). */
  local_only: boolean;
}

interface RawAdherence extends Omit<AdherenceRow, 'local_only'> {
  local_only: number;
}

const toAdherence = (r: RawAdherence): AdherenceRow => ({ ...r, local_only: !!r.local_only });

async function writeAdherence(db: Db, a: AdherenceRow, serverJson: string | null): Promise<void> {
  await db.run(
    `INSERT INTO adherence (id,medication_id,medication_name,occurrence_id,original_start,scheduled_at,status,occurred_at,snoozed_until,revision,local_only,server_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET medication_id=excluded.medication_id, medication_name=excluded.medication_name,
       occurrence_id=excluded.occurrence_id, original_start=excluded.original_start, scheduled_at=excluded.scheduled_at,
       status=excluded.status, occurred_at=excluded.occurred_at, snoozed_until=excluded.snoozed_until,
       revision=excluded.revision, local_only=excluded.local_only, server_json=excluded.server_json`,
    [
      a.id,
      a.medication_id,
      a.medication_name,
      a.occurrence_id,
      a.original_start,
      a.scheduled_at,
      a.status,
      a.occurred_at,
      a.snoozed_until,
      a.revision,
      a.local_only ? 1 : 0,
      serverJson,
    ],
  );
}

/** Insert the optimistic local row for a pending adherence create (same transaction as the outbox op). */
export async function putLocalAdherence(
  db: Db,
  a: Omit<AdherenceRow, 'revision' | 'local_only'>,
): Promise<void> {
  await writeAdherence(db, { ...a, revision: 0, local_only: true }, null);
}

/** Authoritative server event. `replacesId`: the local row this one supersedes (server-side dedupe). */
export async function applyServerAdherence(
  db: Db,
  snap: ApiAdherence,
  replacesId?: string,
): Promise<void> {
  if (replacesId && replacesId !== snap.id) {
    await db.run('DELETE FROM adherence WHERE id = ? AND local_only = 1', [replacesId]);
  }
  // The same dose may exist locally (own pending row) under another id: the server copy wins.
  await db.run(
    `DELETE FROM adherence WHERE local_only = 1 AND occurrence_id = ? AND status = ? AND id <> ? AND status IN ('taken','skipped','missed')`,
    [snap.occurrence_id, snap.status, snap.id],
  );
  await writeAdherence(
    db,
    {
      id: snap.id,
      medication_id: snap.medication_id,
      medication_name: snap.medication_name,
      occurrence_id: snap.occurrence_id,
      original_start: snap.original_start,
      scheduled_at: snap.scheduled_at,
      status: snap.status,
      occurred_at: snap.occurred_at,
      snoozed_until: snap.snoozed_until,
      revision: snap.revision,
      local_only: false,
    },
    JSON.stringify(snap),
  );
}

export interface AdherenceFilter {
  medicationId?: string;
  fromIso?: string;
  toIso?: string;
  limit?: number;
  offset?: number;
}

/** Newest dose first; events of one dose are adjacent. */
export async function listAdherence(db: Db, f: AdherenceFilter = {}): Promise<AdherenceRow[]> {
  const where: string[] = ['1=1'];
  const params: SqlValue[] = [];
  if (f.medicationId) {
    where.push('medication_id = ?');
    params.push(f.medicationId);
  }
  if (f.fromIso) {
    where.push('scheduled_at >= ?');
    params.push(f.fromIso);
  }
  if (f.toIso) {
    where.push('scheduled_at < ?');
    params.push(f.toIso);
  }
  params.push(f.limit ?? 500, f.offset ?? 0);
  const rows = await db.all<RawAdherence>(
    `SELECT * FROM adherence WHERE ${where.join(' AND ')} ORDER BY scheduled_at DESC, occurred_at DESC, id ASC LIMIT ? OFFSET ?`,
    params,
  );
  return rows.map(toAdherence);
}

export async function adherenceForOccurrence(
  db: Db,
  occurrenceId: string,
): Promise<AdherenceRow[]> {
  return (
    await db.all<RawAdherence>(
      'SELECT * FROM adherence WHERE occurrence_id = ? ORDER BY occurred_at ASC, id ASC',
      [occurrenceId],
    )
  ).map(toAdherence);
}

export type DoseStatus = 'pending' | 'taken' | 'skipped' | 'snoozed' | 'missed';

/**
 * Effective status of ONE dose from its events (mirrors the server, docs/phase-5-features.md):
 * latest of Taken/Skipped, else Missed, else Snoozed, else Pending. Never inferred from a dismissal.
 */
export function effectiveDoseStatus(
  events: Pick<AdherenceRow, 'status' | 'occurred_at'>[],
): DoseStatus {
  const final = events
    .filter((e) => e.status === 'taken' || e.status === 'skipped')
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
  if (final.length) return final[0].status as DoseStatus;
  if (events.some((e) => e.status === 'missed')) return 'missed';
  if (events.some((e) => e.status === 'snoozed')) return 'snoozed';
  return 'pending';
}

/** Rebuild a pending local adherence row after a mirror reset (its create op is still queued). */
export async function reapplyAdherence(db: Db, id: string): Promise<void> {
  const row = await db.get<{ server_json: string | null; local_only: number }>(
    'SELECT server_json, local_only FROM adherence WHERE id = ?',
    [id],
  );
  const op = await db.get<{ data: string }>(
    `SELECT data FROM outbox WHERE entity_type = 'adherence' AND entity_id = ?`,
    [id],
  );
  if (!row && op) {
    const d = JSON.parse(op.data) as Record<string, string | null>;
    await writeAdherence(
      db,
      {
        id,
        medication_id: String(d.medication_id),
        medication_name: String(d.medication_name),
        occurrence_id: String(d.occurrence_id ?? ''),
        original_start: String(d.original_start),
        scheduled_at: String(d.scheduled_at),
        status: d.status as AdherenceRow['status'],
        occurred_at: String(d.occurred_at),
        snoozed_until: (d.snoozed_until as string | null) ?? null,
        revision: 0,
        local_only: true,
      },
      null,
    );
  }
}

/** Wipe all user data (sign-out as a different user). Keeps schema. */
export async function wipeAll(db: Db): Promise<void> {
  for (const t of [
    'reminders',
    'occurrences',
    'adherence',
    'outbox',
    'notif_map',
    'action_log',
    'kv',
  ]) {
    await db.run(`DELETE FROM ${t}`);
  }
}
