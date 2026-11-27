import { useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  WEEKDAY_SHORT,
  addDays,
  addMonths,
  dateHeading,
  groupItemsByDay,
  monthGrid,
  monthTitle,
  rangeIso,
  relativeDayLabel,
  sameMonth,
  todayString,
  weekDates,
  weekTitle,
  type DateString,
} from '@/domain/agenda';
import type { OccurrenceItem } from '@/domain/model';
import { deviceTimeZone, isoToLocalFields } from '@/domain/time';
import { useItemsInRange } from '~/hooks';
import { Banner, Button, Empty, IconButton, ItemCard, SectionLabel, Segmented, Skeleton } from '~/ui/components';

type View = 'day' | 'week' | 'month';
const HOUR_PX = 48;
/** Recurring occurrences are cached ~30 days ahead (see docs/windows-app.md). */
const CACHE_DAYS = 30;

const minutesOf = (iso: string, tz: string) => {
  const [h, m] = isoToLocalFields(iso, tz).time.split(':').map(Number);
  return h * 60 + m;
};

/** Greedy lane assignment so overlapping events sit side by side instead of on top of each other. */
function layout(items: OccurrenceItem[], tz: string) {
  const evs = items
    .map((i) => {
      const start = minutesOf(i.effective_at, tz);
      const dur = Number((i.details as { duration_minutes?: number }).duration_minutes) || 30;
      return { i, start, end: Math.min(start + Math.max(dur, 30), 24 * 60) };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out: { i: OccurrenceItem; start: number; end: number; lane: number; lanes: number }[] = [];
  let cluster: typeof out = [];
  let clusterEnd = -1;
  const flush = () => {
    const lanes = Math.max(1, ...cluster.map((c) => c.lane + 1));
    cluster.forEach((c) => (c.lanes = lanes));
    out.push(...cluster);
    cluster = [];
  };
  for (const e of evs) {
    if (e.start >= clusterEnd && cluster.length) flush();
    const used = new Set(cluster.filter((c) => c.end > e.start).map((c) => c.lane));
    let lane = 0;
    while (used.has(lane)) lane++;
    cluster.push({ ...e, lane, lanes: 1 });
    clusterEnd = Math.max(clusterEnd, e.end);
  }
  flush();
  return out;
}

export function CalendarPage() {
  const navigate = useNavigate();
  const tz = deviceTimeZone();
  const [params, setParams] = useSearchParams();
  const today = todayString(Date.now(), tz);
  const view = (['day', 'week', 'month'].includes(params.get('view') ?? '') ? params.get('view') : 'month') as View;
  const rawDate = params.get('d') ?? '';
  const selected: DateString = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : today;
  const set = (d: DateString, v: View = view) => setParams({ view: v, d }, { replace: true });

  const grid = useMemo(() => monthGrid(selected), [selected]);
  const week = useMemo(() => weekDates(selected), [selected]);
  const first = view === 'month' ? grid[0][0] : view === 'week' ? week[0] : selected;
  const last = view === 'month' ? grid[5][6] : view === 'week' ? week[6] : selected;
  const range = useMemo(() => rangeIso(first, last, tz), [first, last, tz]);
  const q = useItemsInRange(range.from, range.to);
  const byDay = useMemo(() => groupItemsByDay(q.data ?? [], tz), [q.data, tz]);
  const beyondCache = Date.parse(range.to) > Date.now() + CACHE_DAYS * 86_400_000;
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (bodyRef.current && view !== 'month') bodyRef.current.scrollTop = 7 * HOUR_PX;
  }, [view]);

  const step = (dir: -1 | 1) => set(view === 'month' ? addMonths(selected, dir) : view === 'week' ? addDays(selected, 7 * dir) : addDays(selected, dir), view);
  const title =
    view === 'month'
      ? monthTitle(selected)
      : view === 'week'
        ? weekTitle(selected)
        : (() => {
            const h = dateHeading(selected);
            return `${h.weekday}, ${h.day} ${h.month}`;
          })();
  const dayItems = byDay.get(selected) ?? [];

  // Keyboard: arrow keys move the selected day in month view, PageUp/PageDown change month.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = document.activeElement?.tagName;
      if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const move: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
      if (e.key in move && view !== 'day') {
        e.preventDefault();
        set(addDays(selected, move[e.key]));
      } else if (e.key === 'PageDown' || e.key === 'PageUp') {
        e.preventDefault();
        step(e.key === 'PageDown' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const agenda = (
    <div className="stack">
      <SectionLabel count={dayItems.length}>{relativeDayLabel(selected, today)}</SectionLabel>
      {q.isLoading ? <Skeleton rows={3} /> : null}
      {!q.isLoading && dayItems.length === 0 ? (
        <Empty icon="calendar" title="Nothing scheduled" hint={selected < today ? 'No reminders on this day.' : 'A free day.'}>
          <Button kind="secondary" onClick={() => navigate('/reminders/new')}>
            New reminder
          </Button>
        </Empty>
      ) : null}
      <div className="list">
        {dayItems.map((i) => (
          <ItemCard key={i.occurrence_id} item={i} />
        ))}
      </div>
    </div>
  );

  const cols = view === 'week' ? week : [selected];
  const timed = (d: DateString) => (byDay.get(d) ?? []).filter((i) => !(i.all_day && !i.snoozed_until));
  const allDay = (d: DateString) => (byDay.get(d) ?? []).filter((i) => i.all_day && !i.snoozed_until);
  const nowMin = minutesOf(new Date().toISOString(), tz);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Calendar</h1>
        <Button icon="add" onClick={() => navigate('/reminders/new')}>
          New reminder
        </Button>
      </div>

      <div className="cal-toolbar">
        <Segmented
          label="Calendar view"
          value={view}
          onChange={(v) => set(selected, v)}
          options={[
            { value: 'day', label: 'Day' },
            { value: 'week', label: 'Week' },
            { value: 'month', label: 'Month' },
          ]}
        />
        <IconButton icon="back" label={`Previous ${view}`} onClick={() => step(-1)} />
        <h2 className="cal-title" aria-live="polite">
          {title}
        </h2>
        <IconButton icon="next" label={`Next ${view}`} onClick={() => step(1)} />
        <Button kind="secondary" small onClick={() => set(today)} disabled={selected === today}>
          Today
        </Button>
      </div>

      {q.isError ? (
        <Banner tone="danger" action={{ label: 'Retry', onClick: () => void q.refetch() }}>
          Could not load the calendar from this PC.
        </Banner>
      ) : null}
      {beyondCache ? (
        <Banner tone="info">Repeating reminders are shown up to about 30 days ahead. One-time reminders appear on their date.</Banner>
      ) : null}

      <div className={`cal-layout${view === 'month' ? '' : ' single'}`}>
        {view === 'month' ? (
          <div className="month" role="grid" aria-label={title}>
            <div className="month-head" role="row">
              {WEEKDAY_SHORT.map((w) => (
                <div key={w} role="columnheader">
                  {w}
                </div>
              ))}
            </div>
            {grid.map((w) => (
              <div className="month-week" role="row" key={w[0]}>
                {w.map((d) => {
                  const items = byDay.get(d) ?? [];
                  const h = dateHeading(d);
                  return (
                    <button
                      key={d}
                      type="button"
                      role="gridcell"
                      className={`month-cell${sameMonth(d, selected) ? '' : ' out'}${d === today ? ' today' : ''}${d === selected ? ' sel' : ''}`}
                      aria-selected={d === selected}
                      aria-label={`${h.weekday} ${h.day} ${h.month}${d === today ? ', today' : ''}, ${items.length === 0 ? 'no events' : `${items.length} event${items.length > 1 ? 's' : ''}`}`}
                      onClick={() => set(d)}
                      onDoubleClick={() => set(d, 'day')}
                    >
                      <span className="num">{h.day}</span>
                      {items.slice(0, 2).map((i) => (
                        <span key={i.occurrence_id} className={`ev${i.status === 'active' ? '' : ' done'}`} data-kind={i.kind}>
                          {i.title}
                        </span>
                      ))}
                      {items.length > 2 ? <span className="more-ev">+{items.length - 2} more</span> : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <div className="timegrid" style={{ ['--cols' as string]: cols.length }}>
            <div className="tg-head">
              <div />
              {cols.map((d) => {
                const h = dateHeading(d);
                return (
                  <button key={d} type="button" className={`${d === today ? 'today' : ''} ${d === selected ? 'sel' : ''}`} onClick={() => set(d, view)} aria-label={`${h.weekday} ${h.day} ${h.month}`}>
                    <span className="dow">{h.weekday.slice(0, 3)}</span>
                    <span className="num">{h.day}</span>
                  </button>
                );
              })}
            </div>
            <div className="tg-allday">
              <div>All day</div>
              {cols.map((d) => (
                <div key={d}>
                  {allDay(d).map((i) => (
                    <Link key={i.occurrence_id} to={`/reminders/${i.reminder_id}?occ=${i.occurrence_id}`} className={`ev${i.status === 'active' ? '' : ' done'}`} data-kind={i.kind}>
                      {i.title}
                    </Link>
                  ))}
                </div>
              ))}
            </div>
            <div className="tg-body" ref={bodyRef}>
              <div className="tg-hours" aria-hidden="true">
                {Array.from({ length: 24 }, (_, h) => (
                  <div key={h}>{h === 0 ? '' : `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`}</div>
                ))}
              </div>
              {cols.map((d) => (
                <div className="tg-col" key={d}>
                  {d === today ? <div className="now-line" style={{ top: (nowMin / 60) * HOUR_PX }} aria-hidden="true" /> : null}
                  {layout(timed(d), tz).map(({ i, start, end, lane, lanes }) => (
                    <Link
                      key={i.occurrence_id}
                      to={`/reminders/${i.reminder_id}?occ=${i.occurrence_id}`}
                      className={`tg-ev${i.status === 'active' ? '' : ' done'}${end - start <= 30 ? ' short' : ''}`}
                      data-kind={i.kind}
                      style={{
                        top: (start / 60) * HOUR_PX,
                        height: Math.max(((end - start) / 60) * HOUR_PX - 2, 22),
                        left: `calc(${(lane / lanes) * 100}% + 3px)`,
                        width: `calc(${100 / lanes}% - 6px)`,
                        right: 'auto',
                      }}
                    >
                      <strong>{i.title}</strong>
                      <span>{isoToLocalFields(i.effective_at, tz).time}</span>
                    </Link>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}
        {view === 'month' ? agenda : null}
      </div>
      {view !== 'month' ? (
        <p className="muted small">
          Times are shown in {tz}. {view === 'week' ? 'Use the arrow keys to move between days.' : ''}
        </p>
      ) : (
        <p className="muted small">Times are shown in {tz}. Arrow keys move the selected day, Page Up and Page Down change month, double-click a day to open it.</p>
      )}
    </div>
  );
}
