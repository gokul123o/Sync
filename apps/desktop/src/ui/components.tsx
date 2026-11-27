import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react';
import { Link } from 'react-router-dom';
import { timeLabel } from '@/domain/agenda';
import { isOverdue, type OccurrenceItem } from '@/domain/model';
import {
  deviceTimeZone,
  formatInstant,
  isoToLocalFields,
  localToIso,
  toIsoUtc,
} from '@/domain/time';
import { useAction, useServices } from '~/hooks';
import { ui } from '~/state';
import { Icon, type IconName } from '~/ui/Icon';

export { Icon, type IconName };

export function Button({
  kind = 'primary',
  small,
  busy,
  icon,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: 'primary' | 'secondary' | 'danger' | 'ghost';
  small?: boolean;
  busy?: boolean;
  icon?: IconName;
}) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
      className={`btn btn-${kind}${small ? ' btn-small' : ''}`}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={small ? 15 : 17} /> : null}
      {children}
    </button>
  );
}

/** Icon-only button. `label` is required: it is the accessible name and the tooltip. */
export function IconButton({
  icon,
  label,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) {
  return (
    <button type="button" {...rest} className={`icon-btn${rest.className ? ` ${rest.className}` : ''}`} aria-label={label} title={label}>
      <Icon name={icon} size={18} />
    </button>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`card ${className}`}>{children}</section>;
}

export function Banner({
  tone = 'info',
  children,
  action,
}: {
  tone?: 'info' | 'warn' | 'danger' | 'ok';
  children: ReactNode;
  action?: { label: string; onClick: () => void };
}) {
  const icon: IconName = tone === 'danger' ? 'alert' : tone === 'warn' ? 'warn' : tone === 'ok' ? 'check' : 'info';
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={`banner banner-${tone}`}>
      <Icon name={icon} size={18} />
      <span className="banner-text">{children}</span>
      {action ? (
        <Button kind="secondary" small onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

/** Small status label. The text carries the meaning; color only reinforces it. */
export function Pill({ children, tone }: { children: ReactNode; tone?: 'danger' | 'warn' | 'ok' }) {
  return <span className={`pill${tone ? ` pill-${tone}` : ''}`}>{children}</span>;
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="loading" role="status" aria-label={label}>
      <span className="spinner" aria-hidden="true" /> {label}...
    </div>
  );
}

/** Placeholder rows while local data loads. Static under prefers-reduced-motion (see CSS). */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skeleton" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton-row">
          <span className="sk sk-time" />
          <span className="sk-col">
            <span className="sk sk-title" />
            <span className="sk sk-meta" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function Empty({
  title,
  hint,
  icon = 'check',
  children,
}: {
  title: string;
  hint?: string;
  icon?: IconName;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-mark" aria-hidden="true">
        <Icon name={icon} size={24} />
      </span>
      <strong>{title}</strong>
      {hint ? <span className="muted">{hint}</span> : null}
      {children}
    </div>
  );
}

export function SectionLabel({
  children,
  count,
  tone,
}: {
  children: ReactNode;
  count?: number;
  tone?: 'danger';
}) {
  return (
    <h2 className={`section-label${tone ? ` is-${tone}` : ''}`}>
      <span>{children}</span>
      {count !== undefined ? <span className="count">{count}</span> : null}
    </h2>
  );
}

export function Segmented<V extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: V; label: string; count?: number }[];
  value: V;
  onChange: (v: V) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="tablist" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={o.value === value}
          className={o.value === value ? 'on' : ''}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.count ? <span className="count">{o.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Field({
  label,
  error,
  hint,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  error?: string;
  hint?: string;
  ref?: React.Ref<HTMLInputElement>;
}) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <input {...rest} aria-invalid={!!error || undefined} aria-describedby={error ? `${rest.id}-err` : undefined} />
      {hint && !error ? <span className="muted small">{hint}</span> : null}
      {error ? (
        <span id={`${rest.id}-err`} className="error" role="alert">
          <Icon name="alert" size={14} /> {error}
        </span>
      ) : null}
    </label>
  );
}

export function TextArea({
  label,
  error,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; error?: string }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <textarea rows={4} {...rest} aria-invalid={!!error || undefined} />
      {error ? (
        <span className="error" role="alert">
          <Icon name="alert" size={14} /> {error}
        </span>
      ) : null}
    </label>
  );
}

export function Chip({
  selected,
  onClick,
  children,
}: {
  selected?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className={`chip${selected ? ' chip-on' : ''}`} aria-pressed={!!selected} onClick={onClick}>
      {selected ? <Icon name="check" size={14} strokeWidth={2.4} /> : null}
      {children}
    </button>
  );
}

/** Collapsible section header: title and current value on the left, a chevron on the right. */
export function Disclosure({
  title,
  summary,
  open,
  onToggle,
}: {
  title: string;
  summary: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" className="disclosure" aria-expanded={open} onClick={onToggle}>
      <span className="disclosure-text">
        <h2>{title}</h2>
        <span className="muted small">{summary}</span>
      </span>
      <span className="disclosure-chev" aria-hidden="true">
        <Icon name="next" size={18} />
      </span>
    </button>
  );
}

export const PRIORITY_LABEL = ['Low', 'Normal', 'High', 'Urgent'];

/** Absolute snooze instants are computed once here, so retries are naturally idempotent. */
export function snoozeOptions(item: OccurrenceItem, now = Date.now()): { label: string; until: string }[] {
  const mk = (min: number) => ({ label: min < 60 ? `${min} minutes` : '1 hour', until: toIsoUtc(now + min * 60_000) });
  const tomorrow = isoToLocalFields(new Date(now + 24 * 3600_000).toISOString(), item.timezone).date;
  return [
    mk(5),
    mk(15),
    mk(30),
    mk(60),
    { label: 'Tomorrow 9:00', until: localToIso(tomorrow, '09:00', item.timezone) },
  ];
}

export function useItemActions(item: OccurrenceItem) {
  const s = useServices();
  // `item` was captured while active; reopen() ignores active items, so undo passes the new status.
  const undo = (text: string, status: 'completed' | 'skipped') =>
    ui.showToast(text, 'info', { label: 'Undo', run: () => s.reminders.reopen({ ...item, status }) });
  const complete = useAction(async () => {
    await s.reminders.complete(item);
    undo(item.recurring ? 'Occurrence completed' : 'Completed', 'completed');
  });
  const reopen = useAction(async () => s.reminders.reopen(item), 'Reopened');
  const skip = useAction(async () => {
    await s.reminders.skip(item);
    undo('Occurrence skipped', 'skipped');
  });
  const snooze = useAction(async (until: string) => s.reminders.snooze(item, until), 'Snoozed');
  return { complete, reopen, skip, snooze };
}

/** Snooze (and, for a series, Skip) in a keyboard-friendly menu: Esc closes, arrows move, click-away closes. */
export function SnoozeMenu({
  item,
  onPick,
  onSkip,
}: {
  item: OccurrenceItem;
  onPick: (until: string) => void;
  onSkip?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    wrap.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      wrap.current?.querySelector<HTMLElement>('button')?.focus();
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...(wrap.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const i = items.indexOf(document.activeElement as HTMLElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  };
  return (
    <span className="menu-wrap" ref={wrap}>
      <IconButton
        icon="clock"
        label={`Snooze ${item.title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      />
      {open ? (
        <div role="menu" className="menu" onKeyDown={onKey}>
          {snoozeOptions(item).map((o) => (
            <button
              key={o.label}
              role="menuitem"
              type="button"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                onPick(o.until);
              }}
            >
              <Icon name="clock" size={15} /> {o.label}
            </button>
          ))}
          {onSkip ? (
            <button
              role="menuitem"
              type="button"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                onSkip();
              }}
            >
              <Icon name="skip" size={15} /> Skip this occurrence
            </button>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}

export const KIND_ICON: Record<OccurrenceItem['kind'], IconName> = {
  reminder: 'bell',
  birthday: 'birthday',
  meeting: 'meeting',
  daily_alert: 'bell',
  alarm: 'alarm',
  medication: 'medication',
};

/** Round tinted badge for a reminder kind. Decorative: the row text already says what it is. */
export function KindBadge({ kind, size = 38 }: { kind: OccurrenceItem['kind']; size?: number }) {
  return (
    <span className="kind-badge" data-kind={kind} style={{ width: size, height: size }} aria-hidden="true">
      <Icon name={KIND_ICON[kind]} size={Math.round(size * 0.48)} />
    </span>
  );
}

/**
 * One line of an agenda.
 *  - lead="time":  time column and a colored bar (Home, Calendar)
 *  - lead="badge": round kind badge, date and time under the title (Reminders)
 * The round control on the right completes or reopens; Snooze/Skip live in the clock menu.
 */
export function ItemCard({
  item,
  compact = false,
  lead = 'time',
  showDate = false,
}: {
  item: OccurrenceItem;
  compact?: boolean;
  lead?: 'time' | 'badge';
  showDate?: boolean;
}) {
  const a = useItemActions(item);
  const tz = deviceTimeZone();
  const overdue = isOverdue(item, Date.now());
  const done = item.status !== 'active';
  const when = formatInstant(item.effective_at, item.timezone, { allDay: item.all_day && !item.snoozed_until });
  const shortDate = new Intl.DateTimeFormat(undefined, {
    timeZone: item.all_day ? item.timezone : tz,
    month: 'short',
    day: 'numeric',
  }).format(new Date(item.effective_at));

  const meta: string[] = [];
  if (lead === 'badge') meta.push(`${shortDate} · ${timeLabel(item, tz)}`);
  if (overdue) meta.push('Overdue');
  if (item.status === 'skipped') meta.push('Skipped');
  if (item.status === 'completed') meta.push('Done');
  if (item.snoozed_until) meta.push('Snoozed');
  if (item.recurring) meta.push('Repeats');
  if (item.priority >= 2) meta.push(PRIORITY_LABEL[item.priority]);
  if (item.category) meta.push(item.category);
  if (item.pending) meta.push('Waiting to sync');

  return (
    <article
      className={`row-item${overdue ? ' is-overdue' : ''}${done ? ' is-done' : ''}`}
      data-kind={item.kind}
      aria-label={`${item.title}, ${when}${overdue ? ', overdue' : ''}`}
    >
      {lead === 'time' ? (
        <>
          <span className="row-time">
            {timeLabel(item, tz)}
            {showDate ? <span className="row-date">{shortDate}</span> : null}
          </span>
          <span className="row-bar" aria-hidden="true" />
        </>
      ) : (
        <KindBadge kind={item.kind} />
      )}
      <Link className="row-main" to={`/reminders/${item.reminder_id}?occ=${item.occurrence_id}`}>
        <strong className={`row-title${item.status === 'completed' ? ' struck' : ''}`}>{item.title}</strong>
        {meta.length > 0 ? <span className="row-meta">{meta.join(' · ')}</span> : null}
      </Link>
      {!compact ? (
        <div className="row-actions">
          {item.status === 'active' ? (
            <SnoozeMenu
              item={item}
              onPick={(u) => void a.snooze.run(u)}
              onSkip={item.recurring ? () => void a.skip.run() : undefined}
            />
          ) : null}
          <button
            type="button"
            role="checkbox"
            aria-checked={item.status === 'completed'}
            aria-label={done ? `Reopen ${item.title}` : `Complete ${item.title}`}
            aria-busy={a.complete.busy || undefined}
            className={`check${item.status === 'completed' ? ' on' : ''}`}
            onClick={() => void (done ? a.reopen.run() : a.complete.run())}
          >
            {item.status === 'completed' ? <Icon name="check" size={15} strokeWidth={3} /> : null}
            {item.status === 'skipped' ? <Icon name="skip" size={13} strokeWidth={2.4} /> : null}
          </button>
        </div>
      ) : null}
    </article>
  );
}
