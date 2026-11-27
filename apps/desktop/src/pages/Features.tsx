import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { ReminderKind } from '@/api/types';
import { PRESET_ALARM_SOUNDS, soundPreviewer } from '@/domain/alarmSounds';
import {
  BIRTHDAY_ADVANCE_CHOICES,
  KIND_LABELS,
  MEETING_ADVANCE_CHOICES,
  MISSED_AFTER_CHOICES,
  SNOOZE_CHOICES,
  alarmSchema,
  birthdayFormSchema,
  birthdayFromDetails,
  buildAlarm,
  buildBirthday,
  buildDailyAlert,
  buildMedication,
  buildMeeting,
  checkMeetingUrl,
  collectErrors,
  dailyAlertSchema,
  keepStartIfSameSchedule,
  medicationFromRows,
  medicationSchema,
  meetingFormSchema,
  meetingFromRow,
  nextBirthday,
  parseBirthDate,
  patchFromInput,
  planMedicationEdit,
  rruleWeekdays,
  todayIn,
  type AlarmForm,
  type BirthdayForm,
  type DailyAlertForm,
  type FieldErrors,
  type MeetingForm,
  type MedicationForm,
} from '@/domain/features';
import { groupByDay, groupMedication, groupMedicationRows } from '@/domain/featureQueries';
import type { ReminderRow } from '@/domain/model';
import { WEEKDAY_LABELS } from '@/domain/reminderForm';
import { deviceTimeZone, formatInstant, isoToLocalFields } from '@/domain/time';
import { useDoseHistory, useKindRows, useMedicationDoses, useMissedAlarms, useServices } from '~/hooks';
import { ui } from '~/state';
import { openExternal } from '~/tauriApp';
import {
  Banner,
  Button,
  Card,
  Chip,
  Empty,
  Field,
  Icon,
  IconButton,
  KindBadge,
  Loading,
  Pill,
  SectionLabel,
  Skeleton,
  SnoozeMenu,
  TextArea,
} from '~/ui/components';

const KINDS: { kind: ReminderKind; title: string; hint: string }[] = [
  { kind: 'birthday', title: 'Birthdays', hint: 'Yearly reminders with optional advance alerts.' },
  { kind: 'meeting', title: 'Meetings', hint: 'Start/end, time zone, links and advance reminders.' },
  { kind: 'daily_alert', title: 'Daily alerts', hint: 'Scheduled reminders on the days and devices you pick.' },
  { kind: 'alarm', title: 'Alarms', hint: 'One-time or repeating, with snooze.' },
  { kind: 'medication', title: 'Medication', hint: 'Reminders and a private record of Taken / Skipped doses.' },
];
const isKind = (k: string | undefined): k is ReminderKind => KINDS.some((x) => x.kind === k);

function daysText(rrule: string | undefined): string {
  const d = rruleWeekdays(rrule);
  return d.length === 0 || d.length === 7 ? 'Every day' : d.map((i) => WEEKDAY_LABELS[i]).join(' ');
}

// ------------------------------------------------------------------ hub

export function FeaturesHub() {
  return (
    <div className="page">
      <h1>More</h1>
      <div className="list">
        {KINDS.map((k) => (
          <Link key={k.kind} className="row-item" data-kind={k.kind} to={`/more/${k.kind}`}>
            <KindBadge kind={k.kind} />
            <span className="row-main">
              <strong className="row-title">{k.title}</strong>
              <span className="row-meta">{k.hint}</span>
            </span>
            <Icon name="next" size={18} />
          </Link>
        ))}
        <Link className="row-item" to="/history">
          <KindBadge kind="medication" />
          <span className="row-main">
            <strong className="row-title">Medication history</strong>
            <span className="row-meta">What you recorded, by day. Editing or deleting a schedule never removes history.</span>
          </span>
          <Icon name="next" size={18} />
        </Link>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ list

export function KindPage() {
  const { kind } = useParams();
  if (!isKind(kind) || kind === 'reminder') return <Banner tone="danger">Unknown section.</Banner>;
  return <KindList kind={kind} />;
}

/** One schedule in a flat list: kind badge, title, one line of facts, an on/off switch, edit and delete. */
function FeatureRow({
  kind,
  title,
  sub,
  enabled,
  onToggle,
  onEdit,
  onDelete,
  pills,
  extra,
}: {
  kind: ReminderKind;
  title: string;
  sub: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  pills?: ReactNode;
  extra?: ReactNode;
}) {
  return (
    <article className={`row-item${enabled ? '' : ' is-done'}`} data-kind={kind}>
      <KindBadge kind={kind} />
      <div className="row-main" style={{ gap: 2 }}>
        <strong className="row-title">{title}</strong>
        <span className="row-meta">{sub}</span>
        {pills || extra ? (
          <span className="row" style={{ marginTop: 4 }}>
            {pills}
            {extra}
          </span>
        ) : null}
      </div>
      <div className="row-actions">
        <label className="switch" style={{ marginRight: 8 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => onToggle(e.target.checked)} aria-label={`${title} on`} />
          <span className="small muted">{enabled ? 'On' : 'Off'}</span>
        </label>
        <IconButton icon="edit" label={`Edit ${title}`} onClick={onEdit} />
        <IconButton icon="trash" label={`Delete ${title}`} onClick={onDelete} />
      </div>
    </article>
  );
}

function KindList({ kind }: { kind: ReminderKind }) {
  const s = useServices();
  const navigate = useNavigate();
  const rows = useKindRows(kind);
  const tz = deviceTimeZone();
  const today = todayIn(Date.now(), tz);

  const toggle = async (rs: ReminderRow[], enabled: boolean) => {
    try {
      for (const r of rs) await s.reminders.setEnabled(r.id, enabled);
    } catch (e) {
      ui.showToast(e instanceof Error ? e.message : 'Could not save', 'error');
    }
  };
  const remove = async (rs: ReminderRow[], name: string) => {
    const note =
      kind === 'medication'
        ? 'The schedule is removed on all your devices. Your recorded history is kept.'
        : 'This removes it on all your devices.';
    if (!window.confirm(`Delete ${name}?\n\n${note}`)) return;
    for (const r of rs) await s.reminders.remove(r.id);
    ui.showToast('Deleted');
  };
  const open = async (raw: string) => {
    const c = checkMeetingUrl(raw);
    if (!c.ok) return ui.showToast(c.reason, 'error');
    try {
      await openExternal(c.url);
    } catch (e) {
      ui.showToast(e instanceof Error ? e.message : String(e), 'error');
    }
  };
  const copy = async (raw: string) => {
    const c = checkMeetingUrl(raw);
    if (!c.ok) return ui.showToast(c.reason, 'error');
    try {
      await navigator.clipboard.writeText(c.url);
      ui.showToast('Link copied');
    } catch {
      ui.showToast('Could not copy the link', 'error');
    }
  };

  const list = rows.data ?? [];
  let cards: ReactNode[] = [];
  if (kind === 'medication') {
    cards = groupMedication(list).map((g) => {
      const first = g[0];
      return (
        <FeatureRow
          key={first.id}
          kind="medication"
          title={first.title}
          sub={`${g.map((r) => isoToLocalFields(r.due_at, r.timezone).time).join(', ')} · ${daysText(first.recurrence?.rrule)}`}
          enabled={first.enabled}
          onToggle={(v) => void toggle(g, v)}
          onEdit={() => navigate(`/more/medication/${first.id}`)}
          onDelete={() => void remove(g, first.title)}
          pills={!first.enabled ? <Pill tone="warn">Off: no reminders</Pill> : null}
        />
      );
    });
  } else {
    const sorted =
      kind === 'birthday'
        ? [...list].sort((a, b) => {
            const na = parseBirthDate(String(a.details.birth_date ?? ''));
            const nb = parseBirthDate(String(b.details.birth_date ?? ''));
            return na && nb ? nextBirthday(na, today).daysUntil - nextBirthday(nb, today).daysUntil : 0;
          })
        : list;
    cards = sorted.map((r) => {
      const d = r.details;
      let sub = '';
      if (kind === 'birthday') {
        const b = parseBirthDate(String(d.birth_date ?? ''));
        if (b) {
          const n = nextBirthday(b, today);
          sub = `${n.daysUntil === 0 ? 'Today' : n.daysUntil === 1 ? 'Tomorrow' : `In ${n.daysUntil} days`} · ${n.date}${n.turns !== null ? ` · turns ${n.turns}` : ''}`;
        }
      } else if (kind === 'meeting') {
        sub = `${formatInstant(r.due_at, r.timezone)} (${r.timezone})${typeof d.location === 'string' && d.location ? ` · ${d.location}` : ''}`;
      } else if (kind === 'daily_alert') {
        sub = `${isoToLocalFields(r.due_at, r.timezone).time} (${r.timezone}) · ${daysText(r.recurrence?.rrule)} · ${((d.devices as string[]) ?? []).join(' + ')}`;
      } else {
        sub = `${isoToLocalFields(r.due_at, r.timezone).time} (${r.timezone}) · ${r.recurrence ? daysText(r.recurrence.rrule) : isoToLocalFields(r.due_at, r.timezone).date}`;
      }
      const url = kind === 'meeting' && typeof d.url === 'string' ? d.url : null;
      return (
        <FeatureRow
          key={r.id}
          kind={kind}
          title={r.title}
          sub={sub}
          enabled={r.enabled}
          onToggle={(v) => void toggle([r], v)}
          onEdit={() => navigate(`/more/${kind}/${r.id}`)}
          onDelete={() => void remove([r], r.title)}
          pills={
            <>
              {kind === 'meeting' && d.meeting_status === 'cancelled' ? <Pill tone="danger">Cancelled</Pill> : null}
              {!r.enabled ? <Pill tone="warn">Off: no reminders</Pill> : null}
              {r.local_only ? <Pill>Waiting to sync</Pill> : null}
            </>
          }
          extra={
            url ? (
              <>
                <Button kind="ghost" small onClick={() => void open(url)}>
                  Open link
                </Button>
                <Button kind="ghost" small onClick={() => void copy(url)}>
                  Copy link
                </Button>
              </>
            ) : null
          }
        />
      );
    });
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>{KINDS.find((k) => k.kind === kind)?.title}</h1>
        <Link className="btn btn-primary" to={`/more/${kind}/new`}>
          <Icon name="add" size={17} /> Add {KIND_LABELS[kind].toLowerCase()}
        </Link>
      </div>
      {kind === 'medication' ? <MedicationDoses /> : null}
      {kind === 'alarm' ? <MissedAlarms /> : null}
      {rows.isLoading ? <Skeleton rows={3} /> : null}
      {!rows.isLoading && list.length === 0 ? (
        <Empty icon={kind === 'birthday' ? 'birthday' : kind === 'meeting' ? 'meeting' : kind === 'alarm' ? 'alarm' : kind === 'medication' ? 'medication' : 'bell'} title={`No ${KIND_LABELS[kind].toLowerCase()}s yet`}>
          <Button onClick={() => navigate(`/more/${kind}/new`)}>Add {KIND_LABELS[kind].toLowerCase()}</Button>
        </Empty>
      ) : null}
      {list.length > 0 ? <SectionLabel count={cards.length}>Schedules</SectionLabel> : null}
      <div className="list">{cards}</div>
    </div>
  );
}

/** A dose that can be recorded now. Taken, Skipped and Snoozed are three distinct, explicit actions. */
function MedicationDoses() {
  const s = useServices();
  const doses = useMedicationDoses();
  const list = (doses.data ?? []).filter((d) => Date.parse(d.effective_at) <= Date.now() + 12 * 3600_000);
  if (list.length === 0) return null;
  const act = async (i: (typeof list)[number], a: 'taken' | 'skipped') => {
    try {
      await s.adherence.record(i, a);
    } catch (e) {
      ui.showToast(e instanceof Error ? e.message : 'Could not save', 'error');
    }
  };
  const snooze = async (i: (typeof list)[number], until: string) => {
    try {
      await s.adherence.record(i, 'snoozed', { snoozeUntilIso: until });
      ui.showToast('Snoozed');
    } catch (e) {
      ui.showToast(e instanceof Error ? e.message : 'Could not save', 'error');
    }
  };
  return (
    <Card>
      <h2>Doses to record</h2>
      <p className="muted small">Only these buttons record a dose. Dismissing a notification does not.</p>
      <div className="list">
        {list.map((d) => {
          const late = Date.parse(d.effective_at) < Date.now();
          return (
            <div key={d.occurrence_id} className="row-item" data-kind="medication">
              <KindBadge kind="medication" />
              <div className="row-main">
                <strong className="row-title">{d.title}</strong>
                <span className="row-meta" style={late ? { color: 'var(--warn)' } : undefined}>
                  {formatInstant(d.effective_at, d.timezone)}
                  {late ? ' · due' : ''}
                </span>
              </div>
              <div className="row-actions">
                <Button small icon="check" onClick={() => void act(d, 'taken')} aria-label={`Mark ${d.title} as taken`}>
                  Taken
                </Button>
                <Button small kind="secondary" icon="skip" onClick={() => void act(d, 'skipped')} aria-label={`Skip ${d.title}`}>
                  Skip
                </Button>
                <SnoozeMenu item={d} onPick={(u) => void snooze(d, u)} />
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function MissedAlarms() {
  const s = useServices();
  const missed = useMissedAlarms();
  const list = missed.data ?? [];
  if (list.length === 0) return null;
  return (
    <Card>
      <h2>Missed alarms</h2>
      <p className="muted small">
        These rang while LifeSync was closed, the PC was asleep or notifications were blocked. They are not re-sent.
      </p>
      <div className="list">
        {list.map((a) => (
          <div key={a.occurrence_id} className="row-item" data-kind="alarm">
            <KindBadge kind="alarm" />
            <div className="row-main">
              <strong className="row-title">{a.title}</strong>
              <span className="row-meta">{formatInstant(a.effective_at, a.timezone)}</span>
            </div>
            <Button small kind="secondary" onClick={() => void s.reminders.complete(a)}>
              Dismiss
            </Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ forms

export function KindFormPage() {
  const { kind, id } = useParams();
  const navigate = useNavigate();
  const rows = useKindRows(isKind(kind) ? kind : 'birthday');
  if (!isKind(kind) || kind === 'reminder') return <Banner tone="danger">Unknown section.</Banner>;
  if (id && rows.isLoading) return <Loading />;
  const existing = id ? groupMedicationRows(rows.data ?? [], id) : undefined;
  if (id && (!existing || existing.length === 0))
    return (
      <div className="page">
        <Banner tone="danger" action={{ label: 'Back', onClick: () => navigate(`/more/${kind}`) }}>
          This item no longer exists.
        </Banner>
      </div>
    );
  const key = `${kind}:${id ?? 'new'}:${existing?.map((r) => r.revision).join('.') ?? ''}`;
  return (
    <div className="page">
      <h1>{`${id ? 'Edit' : 'New'} ${KIND_LABELS[kind].toLowerCase()}`}</h1>
      {kind === 'birthday' ? <BirthdayFormView key={key} existing={existing} /> : null}
      {kind === 'meeting' ? <MeetingFormView key={key} existing={existing} /> : null}
      {kind === 'daily_alert' ? <DailyAlertFormView key={key} existing={existing} /> : null}
      {kind === 'alarm' ? <AlarmFormView key={key} existing={existing} /> : null}
      {kind === 'medication' ? <MedicationFormView key={key} existing={existing} /> : null}
    </div>
  );
}

interface FormProps {
  existing?: ReminderRow[];
}

function useSubmit<T>(
  kind: ReminderKind,
  schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } },
  save: (values: T) => Promise<unknown>,
  success: string,
) {
  const navigate = useNavigate();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent, values: T) => {
    e.preventDefault();
    const r = schema.safeParse(values);
    if (!r.success) {
      setErrors(collectErrors(r.error as Parameters<typeof collectErrors>[0]));
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await save(values);
      ui.showToast(success);
      navigate(`/more/${kind}`);
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : 'Could not save', 'error');
    } finally {
      setBusy(false);
    }
  };
  return { errors, busy, submit };
}

function Err({ text }: { text?: string }) {
  return text ? (
    <span className="error" role="alert">
      {text}
    </span>
  ) : null;
}

function Weekdays({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return (
    <div className="chips" role="group" aria-label="Days of the week">
      {WEEKDAY_LABELS.map((l, i) => (
        <Chip
          key={l}
          selected={value.includes(i)}
          onClick={() => onChange(value.includes(i) ? value.filter((d) => d !== i) : [...value, i])}
        >
          {l}
        </Chip>
      ))}
    </div>
  );
}

function Zone({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <>
      <Field
        id="tz"
        label="Time zone"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        error={error}
        autoCapitalize="none"
      />
      <Button small kind="secondary" onClick={() => onChange(deviceTimeZone())}>
        Use this PC's zone
      </Button>
    </>
  );
}

function Actions({ busy, label, cancelTo }: { busy: boolean; label: string; cancelTo: string }) {
  const navigate = useNavigate();
  return (
    <div className="row">
      <Button type="submit" busy={busy}>
        {label}
      </Button>
      <Button kind="secondary" onClick={() => navigate(cancelTo)}>
        Cancel
      </Button>
    </div>
  );
}

function Check({
  label,
  checked,
  onChange,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
      </span>
      {hint ? <span className="muted small">{hint}</span> : null}
    </label>
  );
}

function BirthdayFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const [f, setF] = useState<BirthdayForm>(() =>
    first
      ? birthdayFromDetails(first.details, first.due_at, first.timezone, first.enabled)
      : {
          name: '',
          month: 1,
          day: 1,
          year: null,
          time: '09:00',
          timezone: deviceTimeZone(),
          advanceDays: [1],
          enabled: true,
        },
  );
  const schema = useMemo(() => birthdayFormSchema(new Date().getFullYear() + 1), []);
  const { errors, busy, submit } = useSubmit<BirthdayForm>(
    'birthday',
    schema,
    async (v) => {
      const input = buildBirthday(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s.reminders.update(first.id, patch);
      } else await s.reminders.create(input);
    },
    first ? 'Saved' : 'Birthday added',
  );
  const set = <K extends keyof BirthdayForm>(k: K, v: BirthdayForm[K]) => setF((p) => ({ ...p, [k]: v }));
  return (
    <form onSubmit={(e) => void submit(e, f)} noValidate>
      <Card>
        <Field
          id="b-name"
          label="Person's name"
          value={f.name}
          maxLength={100}
          onChange={(e) => set('name', e.target.value)}
          error={errors.name}
        />
        <div className="row">
          <Field
            id="b-month"
            label="Month (1-12)"
            type="number"
            min={1}
            max={12}
            value={f.month || ''}
            onChange={(e) => set('month', Number(e.target.value))}
            error={errors.month}
          />
          <Field
            id="b-day"
            label="Day"
            type="number"
            min={1}
            max={31}
            value={f.day || ''}
            onChange={(e) => set('day', Number(e.target.value))}
            error={errors.day}
          />
          <Field
            id="b-year"
            label="Birth year (optional)"
            type="number"
            value={f.year ?? ''}
            onChange={(e) => set('year', e.target.value ? Number(e.target.value) : null)}
            error={errors.year}
          />
        </div>
        <p className="muted small">
          Only the calendar date matters; it never shifts with time zones. A Feb 29 birthday is observed on Feb 28 in
          years without a Feb 29.
        </p>
      </Card>
      <Card>
        <h2>Reminder</h2>
        <Field
          id="b-time"
          label="Time"
          type="time"
          value={f.time}
          onChange={(e) => set('time', e.target.value)}
          error={errors.time}
        />
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <span className="label">Also remind me</span>
        <div className="chips">
          {BIRTHDAY_ADVANCE_CHOICES.map((d) => (
            <Chip
              key={d}
              selected={f.advanceDays.includes(d)}
              onClick={() =>
                set(
                  'advanceDays',
                  f.advanceDays.includes(d) ? f.advanceDays.filter((x) => x !== d) : [...f.advanceDays, d],
                )
              }
            >
              {d === 1 ? '1 day before' : `${d} days before`}
            </Chip>
          ))}
        </div>
        <Check label="Enabled" checked={f.enabled} onChange={(v) => set('enabled', v)} />
      </Card>
      <Actions busy={busy} label={first ? 'Save changes' : 'Add birthday'} cancelTo="/more/birthday" />
    </form>
  );
}

function MeetingFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const tz = deviceTimeZone();
  const [f, setF] = useState<MeetingForm>(() => {
    if (first) return meetingFromRow(first);
    const soon = isoToLocalFields(new Date(Date.now() + 3600_000).toISOString(), tz);
    return {
      title: '',
      description: '',
      date: soon.date,
      time: `${soon.time.slice(0, 2)}:00`,
      endDate: '',
      endTime: '',
      timezone: tz,
      location: '',
      url: '',
      advanceMinutes: [15],
      cancelled: false,
      enabled: true,
    };
  });
  const { errors, busy, submit } = useSubmit<MeetingForm>(
    'meeting',
    meetingFormSchema,
    async (v) => {
      const input = buildMeeting(v);
      if (first) {
        const patch = patchFromInput(first, input);
        if (Object.keys(patch).length) await s.reminders.update(first.id, patch);
      } else await s.reminders.create(input);
    },
    first ? 'Saved' : 'Meeting added',
  );
  const set = <K extends keyof MeetingForm>(k: K, v: MeetingForm[K]) => setF((p) => ({ ...p, [k]: v }));
  return (
    <form onSubmit={(e) => void submit(e, f)} noValidate>
      <Card>
        <Field
          id="m-title"
          label="Title"
          value={f.title}
          maxLength={200}
          onChange={(e) => set('title', e.target.value)}
          error={errors.title}
        />
        <TextArea
          label="Notes (optional)"
          value={f.description}
          onChange={(e) => set('description', e.target.value)}
          error={errors.description}
        />
        <Field
          id="m-loc"
          label="Location (optional)"
          value={f.location}
          maxLength={200}
          onChange={(e) => set('location', e.target.value)}
          error={errors.location}
        />
        <Field
          id="m-url"
          label="Meeting link (optional, https only)"
          value={f.url}
          onChange={(e) => set('url', e.target.value)}
          error={errors.url}
          autoCapitalize="none"
          spellCheck={false}
        />
        <p className="muted small">
          LifeSync never creates meeting links. Links are checked before they can be opened or copied, and open in your
          default browser.
        </p>
      </Card>
      <Card>
        <h2>When</h2>
        <div className="row">
          <Field
            id="m-date"
            label="Start date"
            type="date"
            value={f.date}
            onChange={(e) => set('date', e.target.value)}
            error={errors.date}
          />
          <Field
            id="m-time"
            label="Start time"
            type="time"
            value={f.time}
            onChange={(e) => set('time', e.target.value)}
            error={errors.time}
          />
        </div>
        <div className="row">
          <Field
            id="m-edate"
            label="End date (optional)"
            type="date"
            value={f.endDate}
            onChange={(e) => set('endDate', e.target.value)}
          />
          <Field
            id="m-etime"
            label="End time (optional)"
            type="time"
            value={f.endTime}
            onChange={(e) => set('endTime', e.target.value)}
            error={errors.endTime}
          />
        </div>
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <p className="muted small">Shown and scheduled in {f.timezone}.</p>
      </Card>
      <Card>
        <h2>Reminders</h2>
        <div className="chips">
          {MEETING_ADVANCE_CHOICES.map((m) => (
            <Chip
              key={m}
              selected={f.advanceMinutes.includes(m)}
              onClick={() =>
                set(
                  'advanceMinutes',
                  f.advanceMinutes.includes(m) ? f.advanceMinutes.filter((x) => x !== m) : [...f.advanceMinutes, m],
                )
              }
            >
              {m >= 60 ? `${m / 60} h before` : `${m} min before`}
            </Chip>
          ))}
        </div>
        <Err text={errors.advanceMinutes} />
        <Check
          label="Cancelled"
          checked={f.cancelled}
          onChange={(v) => set('cancelled', v)}
          hint="A cancelled meeting stays in the list but stops all notifications."
        />
        <Check label="Enabled" checked={f.enabled} onChange={(v) => set('enabled', v)} />
      </Card>
      <Actions busy={busy} label={first ? 'Save changes' : 'Add meeting'} cancelTo="/more/meeting" />
    </form>
  );
}

function DailyAlertFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const [f, setF] = useState<DailyAlertForm>(() =>
    first
      ? {
          title: first.title,
          description: first.description,
          time: isoToLocalFields(first.due_at, first.timezone).time,
          timezone: first.timezone,
          weekdays: rruleWeekdays(first.recurrence?.rrule),
          devices: (first.details.devices as DailyAlertForm['devices']) ?? ['android', 'windows'],
          enabled: first.enabled,
        }
      : {
          title: '',
          description: '',
          time: '09:00',
          timezone: deviceTimeZone(),
          weekdays: [],
          devices: ['android', 'windows'],
          enabled: true,
        },
  );
  const { errors, busy, submit } = useSubmit<DailyAlertForm>(
    'daily_alert',
    dailyAlertSchema,
    async (v) => {
      const input = buildDailyAlert(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s.reminders.update(first.id, patch);
      } else await s.reminders.create(input);
    },
    first ? 'Saved' : 'Daily alert added',
  );
  const set = <K extends keyof DailyAlertForm>(k: K, v: DailyAlertForm[K]) => setF((p) => ({ ...p, [k]: v }));
  const toggleDevice = (d: 'android' | 'windows') =>
    set('devices', f.devices.includes(d) ? f.devices.filter((x) => x !== d) : [...f.devices, d]);
  return (
    <form onSubmit={(e) => void submit(e, f)} noValidate>
      <Card>
        <Field
          id="a-title"
          label="Title"
          value={f.title}
          maxLength={200}
          onChange={(e) => set('title', e.target.value)}
          error={errors.title}
        />
        <TextArea
          label="Description (optional)"
          value={f.description}
          onChange={(e) => set('description', e.target.value)}
          error={errors.description}
        />
      </Card>
      <Card>
        <h2>Schedule</h2>
        <Field
          id="a-time"
          label="Time"
          type="time"
          value={f.time}
          onChange={(e) => set('time', e.target.value)}
          error={errors.time}
        />
        <span className="label">Days (none selected = every day)</span>
        <Weekdays value={f.weekdays} onChange={(v) => set('weekdays', v)} />
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <p className="muted small">
          Fires at this wall-clock time in {f.timezone}. If you travel, edit the time zone; the alert does not follow
          the device.
        </p>
      </Card>
      <Card>
        <h2>Devices</h2>
        <div className="chips">
          <Chip selected={f.devices.includes('android')} onClick={() => toggleDevice('android')}>
            Android
          </Chip>
          <Chip selected={f.devices.includes('windows')} onClick={() => toggleDevice('windows')}>
            Windows
          </Chip>
        </div>
        <Err text={errors.devices} />
        <Check label="Enabled" checked={f.enabled} onChange={(v) => set('enabled', v)} />
        <p className="muted small">
          This is an explicit scheduled reminder. LifeSync does not detect when you sign in or use your devices.
        </p>
      </Card>
      <Actions busy={busy} label={first ? 'Save changes' : 'Add alert'} cancelTo="/more/daily_alert" />
    </form>
  );
}

function AlarmFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const [f, setF] = useState<AlarmForm>(() =>
    first
      ? {
          label: first.title,
          time: isoToLocalFields(first.due_at, first.timezone).time,
          timezone: first.timezone,
          repeat: !!first.recurrence,
          weekdays: rruleWeekdays(first.recurrence?.rrule),
          date: isoToLocalFields(first.due_at, first.timezone).date,
          snoozeMinutes: Number(first.details.snooze_minutes ?? 10),
          sound: first.details.sound !== false,
          soundId: typeof first.details.sound_id === 'string' ? first.details.sound_id : 'default',
          soundName: typeof first.details.sound_name === 'string' ? first.details.sound_name : 'Default Chime',
          soundUri: typeof first.details.sound_uri === 'string' ? first.details.sound_uri : '',
          vibrate: first.details.vibrate !== false,
          enabled: first.enabled,
        }
      : {
          label: '',
          time: '07:00',
          timezone: deviceTimeZone(),
          repeat: true,
          weekdays: [0, 1, 2, 3, 4],
          date: todayIn(Date.now() + 86_400_000, deviceTimeZone()),
          snoozeMinutes: 10,
          sound: true,
          soundId: 'default',
          soundName: 'Default Chime',
          soundUri: '',
          vibrate: true,
          enabled: true,
        },
  );

  const [isPlaying, setIsPlaying] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      soundPreviewer.stop();
    };
  }, []);

  const handleTogglePreview = () => {
    if (isPlaying) {
      soundPreviewer.stop();
      setIsPlaying(false);
    } else {
      setIsPlaying(true);
      if (f.soundId === 'custom' && f.soundUri) {
        soundPreviewer.playCustomUri(f.soundUri, () => setIsPlaying(false));
      } else {
        soundPreviewer.playPreset(f.soundId ?? 'default', () => setIsPlaying(false));
      }
    }
  };

  const handleCustomFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const url = URL.createObjectURL(file);
      set('soundId', 'custom');
      set('soundName', file.name);
      set('soundUri', url);
      soundPreviewer.stop();
      setIsPlaying(true);
      soundPreviewer.playCustomUri(url, () => setIsPlaying(false));
    }
  };

  const { errors, busy, submit } = useSubmit<AlarmForm>(
    'alarm',
    alarmSchema,
    async (v) => {
      soundPreviewer.stop();
      const input = buildAlarm(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s.reminders.update(first.id, patch);
      } else await s.reminders.create(input);
    },
    first ? 'Saved' : 'Alarm added',
  );
  const set = <K extends keyof AlarmForm>(k: K, v: AlarmForm[K]) => setF((p) => ({ ...p, [k]: v }));
  return (
    <form onSubmit={(e) => void submit(e, f)} noValidate>
      <Card>
        <Field
          id="al-label"
          label="Label"
          value={f.label}
          maxLength={200}
          onChange={(e) => set('label', e.target.value)}
          error={errors.label}
        />
        <Field
          id="al-time"
          label="Time"
          type="time"
          value={f.time}
          onChange={(e) => set('time', e.target.value)}
          error={errors.time}
        />
        <Check label="Repeat" checked={f.repeat} onChange={(v) => set('repeat', v)} />
        {f.repeat ? (
          <>
            <Weekdays value={f.weekdays} onChange={(v) => set('weekdays', v)} />
            <Err text={errors.weekdays} />
          </>
        ) : (
          <Field
            id="al-date"
            label="Date"
            type="date"
            value={f.date}
            onChange={(e) => set('date', e.target.value)}
            error={errors.date}
          />
        )}
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
      </Card>
      <Card>
        <h2>Snooze and sound</h2>
        <div className="chips">
          {SNOOZE_CHOICES.map((m) => (
            <Chip key={m} selected={f.snoozeMinutes === m} onClick={() => set('snoozeMinutes', m)}>{`${m} min`}</Chip>
          ))}
        </div>
        <Check label="Play sound" checked={f.sound} onChange={(v) => {
          if (!v) {
            soundPreviewer.stop();
            setIsPlaying(false);
          }
          set('sound', v);
        }} />

        {f.sound ? (
          <div style={{ marginTop: 14, marginBottom: 14, padding: '12px 14px', background: 'var(--bg-subtle, rgba(0,0,0,0.03))', borderRadius: 8, border: '1px solid var(--border, rgba(128,128,128,0.2))' }}>
            <label htmlFor="al-sound-select" style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, marginBottom: 8 }}>
              Alarm sound or song
            </label>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                id="al-sound-select"
                value={f.soundId ?? 'default'}
                onChange={(e) => {
                  const id = e.target.value;
                  const item = PRESET_ALARM_SOUNDS.find((p) => p.id === id);
                  if (item) {
                    set('soundId', item.id);
                    set('soundName', item.name);
                    set('soundUri', '');
                    soundPreviewer.stop();
                    setIsPlaying(true);
                    soundPreviewer.playPreset(item.id, () => setIsPlaying(false));
                  }
                }}
                style={{
                  flex: '1 1 200px',
                  padding: '7px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border, #ccc)',
                  background: 'var(--bg, #fff)',
                  color: 'inherit',
                  fontSize: '0.9rem',
                }}
              >
                <optgroup label="Preset Melodies & Tones">
                  {PRESET_ALARM_SOUNDS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} — {item.description}
                    </option>
                  ))}
                </optgroup>
                {f.soundId === 'custom' ? (
                  <optgroup label="Custom Song">
                    <option value="custom">🎵 {f.soundName || 'Custom Song'}</option>
                  </optgroup>
                ) : null}
              </select>

              <button
                type="button"
                onClick={handleTogglePreview}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '7px 14px',
                  borderRadius: 6,
                  border: '1px solid var(--border, #ccc)',
                  background: isPlaying ? 'var(--primary, #2d6a4f)' : 'var(--bg-card, #f5f5f5)',
                  color: isPlaying ? '#fff' : 'inherit',
                  cursor: 'pointer',
                  fontWeight: 600,
                  fontSize: '0.85rem',
                }}
              >
                {isPlaying ? '⏹ Stop preview' : '▶ Preview sound'}
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '7px 12px',
                  borderRadius: 6,
                  border: '1px dashed var(--border, #ccc)',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: '0.85rem',
                }}
              >
                📁 Choose song / audio file...
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                style={{ display: 'none' }}
                onChange={handleCustomFile}
              />
            </div>
            {f.soundId === 'custom' ? (
              <p className="muted small" style={{ marginTop: 8, marginBottom: 0 }}>
                Selected custom song: <strong>{f.soundName}</strong>
              </p>
            ) : null}
          </div>
        ) : null}

        <Check label="Enabled" checked={f.enabled} onChange={(v) => set('enabled', v)} />
        <p className="muted small">
          Windows shows alarms as notifications. They do not wake a sleeping PC and are not delivered while it is off;
          missed alarms are listed here after you return. Snoozing moves only that one ring.
        </p>
      </Card>
      <Actions busy={busy} label={first ? 'Save changes' : 'Add alarm'} cancelTo="/more/alarm" />
    </form>
  );
}

function MedicationFormView({ existing }: FormProps) {
  const s = useServices();
  const group = existing && existing.length ? existing : undefined;
  const tz = deviceTimeZone();
  const [f, setF] = useState<MedicationForm>(() =>
    group
      ? medicationFromRows(group)
      : {
          name: '',
          instructions: '',
          times: ['08:00'],
          startDate: todayIn(Date.now(), tz),
          endDate: '',
          weekdays: [],
          timezone: tz,
          hideOnLockScreen: false,
          missedAfterMinutes: 120,
          snoozeMinutes: 10,
          enabled: true,
        },
  );
  const [newTime, setNewTime] = useState('');
  const { errors, busy, submit } = useSubmit<MedicationForm>(
    'medication',
    medicationSchema,
    async (v) => {
      if (group) {
        const groupId = typeof group[0].details.group_id === 'string' ? group[0].details.group_id : s.clock.uuid();
        const plan = planMedicationEdit(group, v, groupId);
        for (const u of plan.update) await s.reminders.update(u.id, u.patch);
        for (const c of plan.create) await s.reminders.create(c);
        for (const id of plan.remove) await s.reminders.remove(id);
      } else {
        for (const c of buildMedication(v, s.clock.uuid())) await s.reminders.create(c);
      }
    },
    group ? 'Saved' : 'Medication added',
  );
  const set = <K extends keyof MedicationForm>(k: K, v: MedicationForm[K]) => setF((p) => ({ ...p, [k]: v }));
  return (
    <form onSubmit={(e) => void submit(e, f)} noValidate>
      <Card>
        <Field
          id="md-name"
          label="Medication name"
          value={f.name}
          maxLength={200}
          onChange={(e) => set('name', e.target.value)}
          error={errors.name}
        />
        <TextArea
          label="Your notes (optional)"
          value={f.instructions}
          onChange={(e) => set('instructions', e.target.value)}
          error={errors.instructions}
        />
        <p className="muted small">
          LifeSync is a reminder and record-keeping tool. It does not give medical advice or suggest doses; it shows
          exactly what you type.
        </p>
      </Card>
      <Card>
        <h2>Times</h2>
        <div className="chips">
          {f.times.map((t) => (
            <Chip
              key={t}
              selected
              onClick={() =>
                set(
                  'times',
                  f.times.filter((x) => x !== t),
                )
              }
            >{`${t} ✕`}</Chip>
          ))}
        </div>
        <div className="row">
          <Field
            id="md-add"
            label="Add a time"
            type="time"
            value={newTime}
            onChange={(e) => setNewTime(e.target.value)}
          />
          <Button
            kind="secondary"
            small
            onClick={() => {
              if (newTime && !f.times.includes(newTime)) set('times', [...f.times, newTime].sort());
              setNewTime('');
            }}
          >
            Add time
          </Button>
        </div>
        <Err text={errors.times} />
        <span className="label">Days (none selected = every day)</span>
        <Weekdays value={f.weekdays} onChange={(v) => set('weekdays', v)} />
        <div className="row">
          <Field
            id="md-start"
            label="Start date"
            type="date"
            value={f.startDate}
            onChange={(e) => set('startDate', e.target.value)}
            error={errors.startDate}
          />
          <Field
            id="md-end"
            label="End date (optional)"
            type="date"
            value={f.endDate}
            onChange={(e) => set('endDate', e.target.value)}
            error={errors.endDate}
          />
        </div>
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
      </Card>
      <Card>
        <h2>Notifications and privacy</h2>
        <Check
          label="Hide the name and notes in notifications"
          checked={f.hideOnLockScreen}
          onChange={(v) => set('hideOnLockScreen', v)}
          hint="Notifications then say 'LifeSync reminder'. Open the app to see the details."
        />
        <span className="label">Mark a dose as missed after</span>
        <div className="chips">
          {MISSED_AFTER_CHOICES.map((m) => (
            <Chip
              key={m}
              selected={f.missedAfterMinutes === m}
              onClick={() => set('missedAfterMinutes', m)}
            >{`${m} min`}</Chip>
          ))}
        </div>
        <span className="label">Snooze for</span>
        <div className="chips">
          {SNOOZE_CHOICES.map((m) => (
            <Chip key={m} selected={f.snoozeMinutes === m} onClick={() => set('snoozeMinutes', m)}>{`${m} min`}</Chip>
          ))}
        </div>
        <Check
          label="Enabled"
          checked={f.enabled}
          onChange={(v) => set('enabled', v)}
          hint="Disabling stops reminders but keeps the schedule and all history."
        />
        <p className="muted small">
          Dismissing a notification never records a dose. Only Taken, Skipped or Snooze do. Notifications are not
          delivered while the PC is off or asleep.
        </p>
      </Card>
      <Actions busy={busy} label={group ? 'Save changes' : 'Add medication'} cancelTo="/more/medication" />
    </form>
  );
}

// ------------------------------------------------------------------ history

const LABEL = { taken: 'Taken', skipped: 'Skipped', snoozed: 'Snoozed', missed: 'Missed', pending: 'Pending' } as const;
const TONE = { taken: 'ok', skipped: undefined, snoozed: 'warn', missed: 'danger', pending: undefined } as const;

export function HistoryPage() {
  const [days, setDays] = useState(7);
  const range = useMemo(() => {
    const now = Date.now();
    return { from: new Date(now - days * 86_400_000).toISOString(), to: new Date(now + 86_400_000).toISOString() };
  }, [days]);
  const q = useDoseHistory(range.from, range.to);
  const tz = deviceTimeZone();
  const byDay = groupByDay(q.data ?? [], (iso) => isoToLocalFields(iso, tz).date);
  return (
    <div className="page">
      <h1>Medication history</h1>
      <Banner tone="info">
        A record of what you tapped. It is not medical advice. Dismissing a notification records nothing; Missed means
        no Taken/Skipped was recorded in time.
      </Banner>
      <div className="chips" role="group" aria-label="Period">
        {[7, 30, 90].map((d) => (
          <Chip key={d} selected={days === d} onClick={() => setDays(d)}>{`${d} days`}</Chip>
        ))}
      </div>
      {q.isLoading ? <Loading /> : null}
      {!q.isLoading && byDay.length === 0 ? (
        <Empty title="No history in this period" hint="Doses you mark as taken, skipped or snoozed appear here." />
      ) : null}
      {byDay.map(([day, doses]) => (
        <Card key={day}>
          <h2>{day}</h2>
          {doses.map((d) => (
            <div key={d.occurrenceId} className="item">
              <div className="row spread">
                <strong>{d.name}</strong>
                <Pill tone={TONE[d.status]}>{LABEL[d.status]}</Pill>
              </div>
              <span className="muted small">{`Scheduled ${isoToLocalFields(d.scheduledAt, tz).time}`}</span>
              {d.events.map((e) => (
                <span key={e.id} className="muted small">
                  {`${LABEL[e.status]} at ${isoToLocalFields(e.occurred_at, tz).time}${e.local_only ? ' (waiting to sync)' : ''}`}
                </span>
              ))}
            </div>
          ))}
        </Card>
      ))}
    </div>
  );
}
