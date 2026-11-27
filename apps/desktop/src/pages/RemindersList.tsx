import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { addDays, groupItemsByDay, rangeIso, relativeDayLabel, todayString } from '@/domain/agenda';
import type { OccurrenceItem } from '@/domain/model';
import { deviceTimeZone } from '@/domain/time';
import { useCategories, useCompletedList, useDashboard, useItemsInRange } from '~/hooks';
import { Banner, Button, Chip, Empty, Field, ItemCard, SectionLabel, Segmented, Skeleton } from '~/ui/components';

type Tab = 'today' | 'upcoming' | 'overdue' | 'done';

const matches = (i: OccurrenceItem, search: string, category: string) =>
  (!category || i.category.toLowerCase() === category.toLowerCase()) &&
  (!search || `${i.title} ${i.description} ${i.category}`.toLowerCase().includes(search.toLowerCase()));

export function RemindersList() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tz = deviceTimeZone();
  const today = todayString(Date.now(), tz);
  const tab = (['today', 'upcoming', 'overdue', 'done'].includes(params.get('tab') ?? '') ? params.get('tab') : 'today') as Tab;
  const search = params.get('q') ?? '';
  const [category, setCategory] = useState('');
  const categories = useCategories();

  const todayRange = useMemo(() => rangeIso(today, today, tz), [today, tz]);
  const upRange = useMemo(() => rangeIso(addDays(today, 1), addDays(today, 90), tz), [today, tz]);
  const dayQ = useItemsInRange(todayRange.from, todayRange.to);
  const upQ = useItemsInRange(upRange.from, upRange.to, 400);
  const dash = useDashboard();
  const done = useCompletedList();

  const lists: Record<Tab, OccurrenceItem[]> = {
    today: dayQ.data ?? [],
    upcoming: (upQ.data ?? []).filter((i) => i.status === 'active'),
    overdue: dash.data?.overdue ?? [],
    done: done.data?.pages.flat() ?? [],
  };
  const items = lists[tab].filter((i) => matches(i, search, category));
  const loading = (tab === 'today' && dayQ.isLoading) || (tab === 'upcoming' && upQ.isLoading) || (tab === 'overdue' && dash.isLoading) || (tab === 'done' && done.isLoading);
  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  const empty: Record<Tab, { title: string; hint: string }> = {
    today: { title: 'Nothing for today', hint: 'Reminders due today will appear here.' },
    upcoming: { title: 'Nothing upcoming', hint: 'The next 90 days are clear.' },
    overdue: { title: 'Nothing overdue', hint: 'You are all caught up.' },
    done: { title: 'Nothing completed yet', hint: 'Finished reminders are kept here.' },
  };
  const grouped = tab === 'upcoming' ? [...groupItemsByDay(items, tz).entries()].sort(([a], [b]) => a.localeCompare(b)) : null;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Reminders</h1>
        <Button icon="add" onClick={() => navigate('/reminders/new')}>
          New reminder
        </Button>
      </div>
      <div className="row spread">
        <Segmented
          label="Reminder list"
          value={tab}
          onChange={(v) => set({ tab: v === 'today' ? '' : v })}
          options={[
            { value: 'today', label: 'Today', count: lists.today.filter((i) => i.status === 'active').length },
            { value: 'upcoming', label: 'Upcoming' },
            { value: 'overdue', label: 'Overdue', count: lists.overdue.length },
            { value: 'done', label: 'Done' },
          ]}
        />
        <div style={{ minWidth: 280 }}>
          <Field id="filter" label="Filter" placeholder="Title, notes or category" value={search} onChange={(e) => set({ q: e.target.value })} />
        </div>
      </div>
      {(categories.data ?? []).length > 0 ? (
        <div className="chips" role="group" aria-label="Categories">
          {(categories.data ?? []).map((c) => (
            <Chip key={c} selected={category.toLowerCase() === c.toLowerCase()} onClick={() => setCategory(category.toLowerCase() === c.toLowerCase() ? '' : c)}>
              {c}
            </Chip>
          ))}
        </div>
      ) : null}
      {dash.isError || dayQ.isError || upQ.isError || done.isError ? (
        <Banner
          tone="danger"
          action={{
            label: 'Retry',
            onClick: () => {
              void dash.refetch();
              void dayQ.refetch();
              void upQ.refetch();
              void done.refetch();
            },
          }}
        >
          Could not load reminders from this PC.
        </Banner>
      ) : null}
      {loading ? <Skeleton rows={4} /> : null}
      {!loading && items.length === 0 ? (
        <Empty
          icon={tab === 'overdue' ? 'check' : 'reminders'}
          title={search || category ? 'No matches' : empty[tab].title}
          hint={search || category ? 'Try a different search or filter.' : empty[tab].hint}
        >
          {tab === 'today' || tab === 'upcoming' ? <Button onClick={() => navigate('/reminders/new')}>New reminder</Button> : null}
        </Empty>
      ) : null}
      {grouped ? (
        grouped.map(([d, list]) => (
          <div key={d} className="stack" style={{ gap: 0 }}>
            <SectionLabel count={list.length}>{relativeDayLabel(d, today)}</SectionLabel>
            <div className="list">
              {list.map((i) => (
                <ItemCard key={i.occurrence_id} item={i} lead="badge" />
              ))}
            </div>
          </div>
        ))
      ) : (
        <div className="list">
          {items.map((i) => (
            <ItemCard key={i.occurrence_id} item={i} lead="badge" />
          ))}
        </div>
      )}
      {tab === 'done' && done.hasNextPage ? (
        <Button kind="secondary" busy={done.isFetchingNextPage} onClick={() => void done.fetchNextPage()}>
          Load more
        </Button>
      ) : null}
    </div>
  );
}
