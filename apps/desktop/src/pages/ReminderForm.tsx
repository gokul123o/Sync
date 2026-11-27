import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  PRIORITIES,
  REPEAT_KINDS,
  WEEKDAY_LABELS,
  alignStartDate,
  defaultFormValues,
  diffPatch,
  formSchema,
  fromRow,
  toPayload,
  type ReminderFormValues,
  type ReminderPayload,
} from '@/domain/reminderForm';
import { deviceTimeZone } from '@/domain/time';
import { useReminderDetail, useServices } from '~/hooks';
import { ui } from '~/state';
import { Banner, Button, Card, Chip, Disclosure, Field, Loading, TextArea } from '~/ui/components';

const REPEAT_LABEL: Record<string, string> = {
  none: 'Does not repeat',
  daily: 'Daily',
  weekdays: 'Every weekday',
  weekly: 'Weekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
  custom: 'Custom rule',
};

export function ReminderForm() {
  const { id } = useParams();
  const editing = !!id;
  const navigate = useNavigate();
  const s = useServices();
  const detail = useReminderDetail(id ?? '');
  const existing = detail.data?.row;
  const [v, setV] = useState<ReminderFormValues>(() => defaultFormValues());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [showRepeat, setShowRepeat] = useState(false);

  useEffect(() => {
    if (existing) setV(fromRow(existing));
  }, [existing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target as HTMLElement)?.closest('[role="menu"]')) navigate(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  const set = <K extends keyof ReminderFormValues>(k: K, value: ReminderFormValues[K]) =>
    setV((cur) => ({ ...cur, [k]: value }));

  if (editing && detail.isLoading) return <Loading />;
  if (editing && !existing) {
    return (
      <div className="page">
        <Banner tone="danger" action={{ label: 'Back', onClick: () => navigate('/reminders') }}>
          This reminder no longer exists.
        </Banner>
      </div>
    );
  }

  const aligned = alignStartDate(v);
  const shifted = (v.repeat === 'weekly' || v.repeat === 'weekdays') && aligned !== v.date;
  const isSeries = !!existing?.recurrence;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = formSchema.safeParse(v);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path[0])] ??= i.message;
      setErrors(next);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const payload = toPayload(parsed.data, existing?.recurrence?.exdates ?? []);
      if (!editing) {
        await s.reminders.create(payload);
        ui.showToast('Reminder created');
      } else if (existing) {
        const before: ReminderPayload = {
          title: existing.title,
          description: existing.description,
          category: existing.category,
          due_at: existing.due_at,
          timezone: existing.timezone,
          all_day: existing.all_day,
          priority: existing.priority,
          recurrence: existing.recurrence,
        };
        const patch = diffPatch(before, payload);
        if (Object.keys(patch).length > 0) {
          await s.reminders.update(existing.id, patch);
          ui.showToast('Saved');
        }
      }
      navigate(editing ? `/reminders/${id}` : '/reminders');
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : 'Could not save', 'error');
    } finally {
      setBusy(false);
    }
  };

  const hasMore =
    !!v.description || !!v.category || v.priority !== 1 || v.timezone !== deviceTimeZone();
  const moreOpen = showMore || !!errors.description || !!errors.category || !!errors.timezone;
  const repeatOpen = showRepeat || !!errors.custom || !!errors.interval || !!errors.weekdays || isSeries;

  const unit =
    v.repeat === 'daily' ? 'days' : v.repeat === 'weekly' ? 'weeks' : v.repeat === 'monthly' ? 'months' : 'years';
  return (
    <form className="page" onSubmit={submit} noValidate>
      <h1>{editing ? 'Edit reminder' : 'New reminder'}</h1>
      {isSeries ? (
        <Banner tone="info">
          You are editing the whole series. To change one occurrence, open it from the occurrence list.
        </Banner>
      ) : null}
      <Field
        id="title"
        label="Title"
        autoFocus
        maxLength={200}
        placeholder="What do you need to remember?"
        value={v.title}
        onChange={(e) => set('title', e.target.value)}
        error={errors.title}
      />

      <Card>
        <h2>When</h2>
        <label className="switch">
          <input type="checkbox" checked={v.allDay} onChange={(e) => set('allDay', e.target.checked)} />
          All day
        </label>
        <div className="grid-2">
          <Field
            id="date"
            label="Date"
            type="date"
            value={v.date}
            onChange={(e) => set('date', e.target.value)}
            error={errors.date}
          />
          {!v.allDay ? (
            <Field
              id="time"
              label="Time"
              type="time"
              value={v.time}
              onChange={(e) => set('time', e.target.value)}
              error={errors.time}
            />
          ) : null}
        </div>
      </Card>

      <Card>
        <Disclosure
          title="Repeat"
          summary={REPEAT_LABEL[v.repeat]}
          open={repeatOpen}
          onToggle={() => setShowRepeat(!repeatOpen)}
        />
        {repeatOpen ? (
          <>
        <div className="row" role="group" aria-label="Repeat">
          {REPEAT_KINDS.map((k) => (
            <Chip key={k} selected={v.repeat === k} onClick={() => set('repeat', k)}>
              {REPEAT_LABEL[k]}
            </Chip>
          ))}
        </div>
        {v.repeat !== 'none' && v.repeat !== 'custom' && v.repeat !== 'weekdays' ? (
          <Field
            id="interval"
            label={`Every N ${unit}`}
            type="number"
            min={1}
            max={1000}
            value={v.interval}
            onChange={(e) => set('interval', Math.max(1, Number(e.target.value) || 1))}
            error={errors.interval}
          />
        ) : null}
        {v.repeat === 'weekly' ? (
          <>
            <div className="row" role="group" aria-label="Weekdays">
              {WEEKDAY_LABELS.map((label, i) => (
                <Chip
                  key={label}
                  selected={v.weekdays.includes(i)}
                  onClick={() =>
                    set('weekdays', v.weekdays.includes(i) ? v.weekdays.filter((d) => d !== i) : [...v.weekdays, i])
                  }
                >
                  {label}
                </Chip>
              ))}
            </div>
            {errors.weekdays ? <span className="error">{errors.weekdays}</span> : null}
          </>
        ) : null}
        {shifted ? (
          <span className="small" style={{ color: 'var(--warn)' }}>
            The first occurrence moves to {aligned} (the first selected weekday).
          </span>
        ) : null}
        {v.repeat === 'custom' ? (
          <Field
            id="rrule"
            label="RRULE"
            placeholder="FREQ=MONTHLY;BYDAY=2TU"
            value={v.custom}
            onChange={(e) => set('custom', e.target.value)}
            error={errors.custom}
          />
        ) : null}
        {v.repeat !== 'none' && v.repeat !== 'custom' ? (
          <>
            <strong>Ends</strong>
            <div className="row" role="group" aria-label="Ends">
              <Chip selected={v.end === 'never'} onClick={() => set('end', 'never')}>
                Never
              </Chip>
              <Chip selected={v.end === 'until'} onClick={() => set('end', 'until')}>
                On a date
              </Chip>
              <Chip selected={v.end === 'count'} onClick={() => set('end', 'count')}>
                After N times
              </Chip>
            </div>
            {v.end === 'until' ? (
              <Field
                id="until"
                label="End date"
                type="date"
                value={v.until}
                onChange={(e) => set('until', e.target.value)}
                error={errors.until}
              />
            ) : null}
            {v.end === 'count' ? (
              <Field
                id="count"
                label="Number of occurrences"
                type="number"
                min={1}
                max={5000}
                value={v.count}
                onChange={(e) => set('count', Math.max(1, Number(e.target.value) || 1))}
                error={errors.count}
              />
            ) : null}
          </>
        ) : null}
        {v.repeat !== 'none' ? (
          <span className="muted small">
            The server calculates every occurrence, including month ends and daylight-saving changes.
          </span>
        ) : null}
          </>
        ) : null}
      </Card>

      <Card>
        <Disclosure
          title="More options"
          summary={hasMore ? 'Notes, category, priority, time zone' : 'Notes, category, priority'}
          open={moreOpen}
          onToggle={() => setShowMore(!moreOpen)}
        />
        {moreOpen ? (
          <>
        <TextArea
          id="desc"
          label="Notes (optional)"
          value={v.description}
          onChange={(e) => set('description', e.target.value)}
          error={errors.description}
        />
        <Field
          id="cat"
          label="Category (optional)"
          maxLength={50}
          value={v.category}
          onChange={(e) => set('category', e.target.value)}
          error={errors.category}
        />
            <Field
              id="cat"
              label="Category (optional)"
              maxLength={50}
              value={v.category}
              onChange={(e) => set('category', e.target.value)}
              error={errors.category}
            />
            <strong>Priority</strong>
        <div className="row" role="group" aria-label="Priority">
          {PRIORITIES.map((p) => (
            <Chip key={p.value} selected={v.priority === p.value} onClick={() => set('priority', p.value)}>
              {p.label}
            </Chip>
          ))}
        </div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <div style={{ flex: 1 }}>
            <Field
              id="tz"
              label="Time zone"
              autoCapitalize="none"
              spellCheck={false}
              value={v.timezone}
              onChange={(e) => set('timezone', e.target.value)}
              error={errors.timezone}
              hint="IANA name, e.g. Asia/Kolkata. The reminder fires at this wall-clock time, including across daylight-saving changes."
            />
          </div>
          <Button kind="secondary" small onClick={() => set('timezone', deviceTimeZone())}>
            Use this PC&apos;s zone
          </Button>
        </div>
          </>
        ) : null}
      </Card>

      <div className="row">
        <Button type="submit" busy={busy}>
          {editing ? 'Save changes' : 'Create reminder'}
        </Button>
        <Button kind="secondary" onClick={() => navigate(-1)}>
          Cancel (Esc)
        </Button>
      </div>
    </form>
  );
}
