import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, View } from 'react-native';
import { addDays, groupItemsByDay, rangeIso, relativeDayLabel, todayString } from '@/domain/agenda';
import type { OccurrenceItem } from '@/domain/model';
import { deviceTimeZone } from '@/domain/time';
import {
  useCategories,
  useCompletedList,
  useDashboard,
  useItemsInRange,
  useServices,
} from '@/hooks/data';
import {
  Banner,
  Button,
  Chip,
  Empty,
  Field,
  Row,
  SectionLabel,
  Segmented,
  Skeleton,
} from '@/ui/components';
import { ItemRow } from '@/ui/ItemRow';
import { space, usePalette } from '@/ui/theme';
import { useNow } from '@/ui/useNow';

type Tab = 'today' | 'upcoming' | 'overdue' | 'done';

type Entry =
  | { kind: 'head'; key: string; label: string; count: number }
  | { kind: 'item'; item: OccurrenceItem };

const matches = (i: OccurrenceItem, search: string, category: string) =>
  (!category || i.category.toLowerCase() === category.toLowerCase()) &&
  (!search ||
    `${i.title} ${i.description} ${i.category}`.toLowerCase().includes(search.toLowerCase()));

export default function Reminders() {
  const p = usePalette();
  const router = useRouter();
  const services = useServices();
  const tz = deviceTimeZone();
  const now = useNow(60_000);
  const today = todayString(now, tz);
  const [tab, setTab] = useState<Tab>('today');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const categories = useCategories();

  const todayRange = useMemo(() => rangeIso(today, today, tz), [today, tz]);
  const upRange = useMemo(() => rangeIso(addDays(today, 1), addDays(today, 90), tz), [today, tz]);
  const dayQ = useItemsInRange(todayRange.from, todayRange.to);
  const upQ = useItemsInRange(upRange.from, upRange.to, 400);
  const dash = useDashboard();
  const done = useCompletedList();

  const lists = {
    today: dayQ.data ?? [],
    upcoming: (upQ.data ?? []).filter((i) => i.status === 'active'),
    overdue: dash.data?.overdue ?? [],
    done: done.data?.pages.flat() ?? [],
  };
  const items = lists[tab].filter((i) => matches(i, search, category));
  const loading =
    !services ||
    (tab === 'today' && dayQ.isLoading) ||
    (tab === 'upcoming' && upQ.isLoading) ||
    (tab === 'overdue' && dash.isLoading) ||
    (tab === 'done' && done.isLoading);

  const entries: Entry[] = useMemo(() => {
    if (tab === 'upcoming') {
      const out: Entry[] = [];
      const byDay = groupItemsByDay(items, tz);
      for (const [d, list] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out.push({ kind: 'head', key: d, label: relativeDayLabel(d, today), count: list.length });
        for (const item of list) out.push({ kind: 'item', item });
      }
      return out;
    }
    return items.map((item) => ({ kind: 'item', item }));
  }, [items, tab, tz, today]);

  const count = (t: Tab) => lists[t].filter((i) => i.status === 'active').length;

  const header = (
    <View style={{ gap: space.md, paddingBottom: space.sm }}>
      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { value: 'today', label: 'Today', count: count('today') },
          { value: 'upcoming', label: 'Upcoming' },
          { value: 'overdue', label: 'Overdue', count: lists.overdue.length },
          { value: 'done', label: 'Done' },
        ]}
      />
      <Field
        label="Search"
        value={search}
        onChangeText={setSearch}
        placeholder="Title, notes or category"
        returnKeyType="search"
        autoCorrect={false}
      />
      {(categories.data ?? []).length > 0 ? (
        <Row>
          {(categories.data ?? []).map((c) => (
            <Chip
              key={c}
              label={c}
              selected={category.toLowerCase() === c.toLowerCase()}
              onPress={() => setCategory(category.toLowerCase() === c.toLowerCase() ? '' : c)}
            />
          ))}
        </Row>
      ) : null}
      {dash.isError || dayQ.isError || upQ.isError || done.isError ? (
        <Banner
          tone="danger"
          text="Could not load reminders from this device."
          action={{
            label: 'Retry',
            onPress: () => {
              void dash.refetch();
              void dayQ.refetch();
              void upQ.refetch();
              void done.refetch();
            },
          }}
        />
      ) : null}
    </View>
  );

  const emptyText: Record<Tab, { title: string; hint: string }> = {
    today: { title: 'Nothing for today', hint: 'Reminders due today will appear here.' },
    upcoming: { title: 'Nothing upcoming', hint: 'The next 90 days are clear.' },
    overdue: { title: 'Nothing overdue', hint: 'You are all caught up.' },
    done: { title: 'Nothing completed yet', hint: 'Finished reminders are kept here.' },
  };

  return (
    <View style={{ flex: 1, backgroundColor: p.bg }}>
      <FlatList
        data={entries}
        keyExtractor={(e) => (e.kind === 'head' ? `h:${e.key}` : e.item.occurrence_id)}
        contentContainerStyle={{ padding: space.lg, paddingBottom: 96 }}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        onEndReachedThreshold={0.5}
        onEndReached={() =>
          tab === 'done' &&
          done.hasNextPage &&
          !done.isFetchingNextPage &&
          void done.fetchNextPage()
        }
        refreshing={dash.isRefetching}
        onRefresh={() => void services?.syncNow('pull-to-refresh')}
        ListEmptyComponent={
          loading ? (
            <Skeleton lines={4} />
          ) : (
            <Empty
              icon={tab === 'overdue' ? 'check' : 'reminders'}
              title={search || category ? 'No matches' : emptyText[tab].title}
              hint={search || category ? 'Try a different search or filter.' : emptyText[tab].hint}
              action={
                tab === 'today' || tab === 'upcoming' ? (
                  <Button title="New reminder" onPress={() => router.push('/reminder/edit')} />
                ) : undefined
              }
            />
          )
        }
        renderItem={({ item: e, index }) =>
          e.kind === 'head' ? (
            <SectionLabel count={e.count}>{e.label}</SectionLabel>
          ) : (
            <View
              style={{
                borderTopColor: p.divider,
                borderTopWidth:
                  index === 0 || entries[index - 1]?.kind === 'head' ? 0 : StyleSheet.hairlineWidth,
              }}
            >
              <ItemRow item={e.item} lead="badge" />
            </View>
          )
        }
      />
    </View>
  );
}
