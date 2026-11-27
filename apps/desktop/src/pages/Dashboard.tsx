import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  WEEKDAY_INITIALS,
  dateHeading,
  dayPart,
  friendlyName,
  groupItemsByDay,
  monthGrid,
  monthTitle,
  rangeIso,
  relativeDayLabel,
  sameMonth,
  timeLabel,
  todayString,
} from '@/domain/agenda';
import { isOverdue } from '@/domain/model';
import { deviceTimeZone, localParts } from '@/domain/time';
import { useDashboard, useItemsInRange, useNotificationStatus, useServices, useSyncStatus } from '~/hooks';
import { useUi } from '~/state';
import { Banner, Button, Empty, Icon, ItemCard, KindBadge, SectionLabel, Skeleton } from '~/ui/components';

function untilLabel(targetMs: number, nowMs: number): string {
  const min = Math.round((targetMs - nowMs) / 60_000);
  if (min < 0) return '';
  if (min < 1) return 'now';
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? (min % 60 === 0 ? `in ${h} h` : `in ${h} h ${min % 60} min`) : '';
}

export function Dashboard() {
  const navigate = useNavigate();
  const s = useServices();
  const online = useUi((st) => st.online);
  const tz = deviceTimeZone();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    void s.session.credentials().then((c) => setEmail(c?.email ?? null));
  }, [s]);

  const today = todayString(now, tz);
  const heading = dateHeading(today);
  const hour = localParts(now, tz).hour;
  const dash = useDashboard();
  const todayRange = useMemo(() => rangeIso(today, today, tz), [today, tz]);
  const day = useItemsInRange(todayRange.from, todayRange.to);
  const grid = useMemo(() => monthGrid(today), [today]);
  const gridRange = useMemo(() => rangeIso(grid[0][0], grid[5][6], tz), [grid, tz]);
  const month = useItemsInRange(gridRange.from, gridRange.to);
  const notif = useNotificationStatus();
  const sync = useSyncStatus();
  const problems = (sync.data?.counts.conflict ?? 0) + (sync.data?.counts.rejected ?? 0);

  const overdue = dash.data?.overdue ?? [];
  // An overdue item that is also due today is shown once, in the Overdue section.
  const overdueIds = new Set(overdue.map((i) => i.occurrence_id));
  const todays = (day.data ?? []).filter((i) => !overdueIds.has(i.occurrence_id));
  const left = todays.filter((i) => i.status === 'active' && !isOverdue(i, now)).length;
  const nextUp = (dash.data?.upcoming ?? []).find((i) => !i.all_day && Date.parse(i.effective_at) >= now);
  const nextAt = nextUp ? Date.parse(nextUp.effective_at) : 0;
  const later = useMemo(() => {
    const byDay = groupItemsByDay(
      (dash.data?.upcoming ?? []).filter((i) => Date.parse(i.effective_at) >= Date.parse(todayRange.to)),
      tz,
    );
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 5);
  }, [dash.data, todayRange.to, tz]);
  const busy = useMemo(() => new Set([...groupItemsByDay(month.data ?? [], tz).keys()]), [month.data, tz]);
  const loading = dash.isLoading || day.isLoading;

  return (
    <div className="page">
      <div className="masthead">
        <div>
          <div className="greeting">Good {dayPart(hour)},</div>
          <h1 className="masthead-name">{friendlyName(email) || 'there'}</h1>
          <div className="masthead-date">
            {heading.weekday}, {heading.day} {heading.month} {heading.year} · {left} left today
            {overdue.length ? ` · ${overdue.length} overdue` : ''}
          </div>
        </div>
        <Button icon="add" onClick={() => navigate('/reminders/new')}>
          New reminder (Ctrl+N)
        </Button>
      </div>

      {!online ? <Banner tone="warn">You are offline. Changes are saved on this PC and will sync when you reconnect.</Banner> : null}
      {notif.data && notif.data.permission !== 'granted' ? (
        <Banner tone="warn" action={{ label: 'Open notification settings', onClick: () => navigate('/notifications') }}>
          Windows notifications are turned off for LifeSync, so reminders will not alert you.
        </Banner>
      ) : null}
      {sync.data?.deviceRevoked ? (
        <Banner tone="danger" action={{ label: 'Open settings', onClick: () => navigate('/settings') }}>
          This PC was removed from your account. Sign out and sign in again.
        </Banner>
      ) : null}
      {problems > 0 ? (
        <Banner tone="danger" action={{ label: 'Review', onClick: () => navigate('/sync') }}>
          {problems} change{problems > 1 ? 's' : ''} need your attention.
        </Banner>
      ) : null}
      {sync.data?.lastError && online ? (
        <Banner tone="warn" action={{ label: 'Retry now', onClick: () => void s.syncNow('retry-banner') }}>
          Last sync failed: {sync.data.lastError}
        </Banner>
      ) : null}
      {dash.isError ? (
        <Banner tone="danger" action={{ label: 'Retry', onClick: () => void dash.refetch() }}>
          Could not load reminders from this PC.
        </Banner>
      ) : null}

      <div className="home-grid">
        <div className="stack">
          {nextUp ? (
            <Link className="next-card" to={`/reminders/${nextUp.reminder_id}?occ=${nextUp.occurrence_id}`}>
              <KindBadge kind={nextUp.kind} size={44} />
              <span className="next-body">
                <span className="eyebrow">Next event</span>
                <span className="next-title">{nextUp.title}</span>
                <span className="muted">
                  {relativeDayLabel(todayString(nextAt, tz), today)} · {timeLabel(nextUp, tz)}
                  {untilLabel(nextAt, now) ? ` · ${untilLabel(nextAt, now)}` : ''}
                </span>
              </span>
              <Icon name="next" size={20} />
            </Link>
          ) : null}

          {loading ? <Skeleton rows={4} /> : null}

          {overdue.length > 0 ? (
            <>
              <SectionLabel tone="danger" count={overdue.length}>
                Overdue
              </SectionLabel>
              <div className="list">
                {overdue.map((i) => (
                  <ItemCard key={i.occurrence_id} item={i} showDate />
                ))}
              </div>
            </>
          ) : null}

          {!loading ? (
            <>
              <SectionLabel count={todays.filter((i) => i.status === 'active').length}>Today&apos;s schedule</SectionLabel>
              {todays.length === 0 ? (
                <Empty icon="home" title="Nothing planned today" hint="A clear day. Add a reminder when something comes up.">
                  <Button onClick={() => navigate('/reminders/new')}>New reminder</Button>
                </Empty>
              ) : (
                <div className="list">
                  {todays.map((i) => (
                    <ItemCard key={i.occurrence_id} item={i} />
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>

        <aside className="stack" aria-label="Upcoming and calendar">
          <SectionLabel>Upcoming</SectionLabel>
          {!loading && later.length === 0 ? <p className="muted">Nothing in the next 7 days.</p> : null}
          {later.map(([d, items]) => (
            <div key={d} className="stack" style={{ gap: 0 }}>
              <div className="muted small" style={{ fontWeight: 600, padding: '4px 0' }}>
                {relativeDayLabel(d, today)}
              </div>
              <div className="list">
                {items.map((i) => (
                  <ItemCard key={i.occurrence_id} item={i} lead="badge" />
                ))}
              </div>
            </div>
          ))}

          <SectionLabel>{monthTitle(today)}</SectionLabel>
          <div className="mini-cal" role="grid" aria-label={`${monthTitle(today)} preview`}>
            {WEEKDAY_INITIALS.map((w, i) => (
              <div key={i} className="dow" aria-hidden="true">
                {w}
              </div>
            ))}
            {grid.flat().map((d) => (
              <button
                key={d}
                type="button"
                className={`mini-day${sameMonth(d, today) ? '' : ' out'}${d === today ? ' today' : ''}${busy.has(d) ? ' has' : ''}`}
                aria-label={`${relativeDayLabel(d, today)}${busy.has(d) ? ', has events' : ''}`}
                onClick={() => navigate(`/calendar?view=day&d=${d}`)}
              >
                {dateHeading(d).day}
              </button>
            ))}
          </div>

          <SectionLabel>Quick actions</SectionLabel>
          <div className="quick-actions">
            <Button kind="secondary" small icon="reminders" onClick={() => navigate('/reminders/new')}>
              Reminder
            </Button>
            <Button kind="secondary" small icon="meeting" onClick={() => navigate('/more/meeting/new')}>
              Meeting
            </Button>
            <Button kind="secondary" small icon="medication" onClick={() => navigate('/more/medication/new')}>
              Medication
            </Button>
            <Button kind="secondary" small icon="alarm" onClick={() => navigate('/more/alarm/new')}>
              Alarm
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
