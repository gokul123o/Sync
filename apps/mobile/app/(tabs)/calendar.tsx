import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  WEEKDAY_INITIALS,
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
import { deviceTimeZone } from '@/domain/time';
import { useItemsInRange, useServices } from '@/hooks/data';
import {
  Banner,
  Empty,
  IconButton,
  Screen,
  SectionLabel,
  Segmented,
  Skeleton,
} from '@/ui/components';
import { RowGroup } from '@/ui/ItemRow';
import { radius, space, type, usePalette } from '@/ui/theme';
import { useNow } from '@/ui/useNow';

type Mode = 'day' | 'week' | 'month';
/** Recurring occurrences are cached ~30 days ahead (see docs/android-app.md). */
const CACHE_DAYS = 30;

export default function Calendar() {
  const p = usePalette();
  const router = useRouter();
  const services = useServices();
  const tz = deviceTimeZone();
  const now = useNow(60_000);
  const today = todayString(now, tz);
  const [mode, setMode] = useState<Mode>('month');
  const [selected, setSelected] = useState<DateString>(today);

  const grid = useMemo(() => monthGrid(selected), [selected]);
  const week = useMemo(() => weekDates(selected), [selected]);
  const first = mode === 'month' ? grid[0][0] : mode === 'week' ? week[0] : selected;
  const last = mode === 'month' ? grid[5][6] : mode === 'week' ? week[6] : selected;
  const range = useMemo(() => rangeIso(first, last, tz), [first, last, tz]);
  const q = useItemsInRange(range.from, range.to, 1000);
  const byDay = useMemo(() => groupItemsByDay(q.data ?? [], tz), [q.data, tz]);

  const step = (dir: -1 | 1) =>
    setSelected(
      mode === 'month'
        ? addMonths(selected, dir)
        : mode === 'week'
          ? addDays(selected, 7 * dir)
          : addDays(selected, dir),
    );
  const title =
    mode === 'month'
      ? monthTitle(selected)
      : mode === 'week'
        ? weekTitle(selected)
        : (() => {
            const h = dateHeading(selected);
            return `${h.weekday}, ${h.month.slice(0, 3)} ${h.day}`;
          })();
  const beyondCache = Date.parse(range.to) > now + CACHE_DAYS * 86_400_000;
  const dayItems = byDay.get(selected) ?? [];

  const Cell = ({ d, muted }: { d: DateString; muted?: boolean }) => {
    const items = byDay.get(d) ?? [];
    const open = items.filter((i) => i.status === 'active').length;
    const isSel = d === selected;
    const isToday = d === today;
    const h = dateHeading(d);
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${h.weekday} ${h.day} ${h.month}${isToday ? ', today' : ''}, ${
          items.length === 0 ? 'no events' : `${items.length} event${items.length > 1 ? 's' : ''}`
        }`}
        accessibilityState={{ selected: isSel }}
        onPress={() => setSelected(d)}
        style={{ flex: 1, height: 52, alignItems: 'center', justifyContent: 'center', gap: 3 }}
      >
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 17,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: isSel ? p.primary : 'transparent',
            borderWidth: isToday && !isSel ? 1.5 : 0,
            borderColor: p.primary,
          }}
        >
          <Text
            style={{
              ...type.body,
              fontSize: 15,
              fontVariant: ['tabular-nums'],
              fontWeight: isSel || isToday ? '700' : '400',
              color: isSel ? p.onPrimary : muted ? p.muted : p.text,
              opacity: muted && !isSel ? 0.6 : 1,
            }}
          >
            {h.day}
          </Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 3, height: 5 }}>
          {Array.from({ length: Math.min(items.length, 3) }, (_, i) => (
            <View
              key={i}
              style={{
                width: 5,
                height: 5,
                borderRadius: 2.5,
                backgroundColor: open > i ? p.primary : 'transparent',
                borderWidth: open > i ? 0 : 1,
                borderColor: p.muted,
              }}
            />
          ))}
        </View>
      </Pressable>
    );
  };

  return (
    <Screen style={{ gap: space.md }}>
      <Segmented
        value={mode}
        onChange={setMode}
        options={[
          { value: 'day', label: 'Day' },
          { value: 'week', label: 'Week' },
          { value: 'month', label: 'Month' },
        ]}
      />

      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <IconButton name="back" label={`Previous ${mode}`} onPress={() => step(-1)} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${title}. Go to today`}
          onPress={() => setSelected(today)}
          style={{ flex: 1, alignItems: 'center', minHeight: 44, justifyContent: 'center' }}
        >
          <Text accessibilityRole="header" style={{ ...type.title, fontSize: 20, color: p.text }}>
            {title}
          </Text>
          {selected !== today ? (
            <Text style={{ ...type.meta, color: p.primary, fontWeight: '600' }}>Back to today</Text>
          ) : null}
        </Pressable>
        <IconButton name="next" label={`Next ${mode}`} onPress={() => step(1)} />
      </View>

      {mode !== 'day' ? (
        <View>
          <View style={{ flexDirection: 'row' }}>
            {WEEKDAY_INITIALS.map((w, i) => (
              <Text
                key={i}
                accessibilityElementsHidden
                style={{
                  flex: 1,
                  textAlign: 'center',
                  ...type.meta,
                  color: p.muted,
                  fontWeight: '600',
                }}
              >
                {w}
              </Text>
            ))}
          </View>
          {mode === 'month' ? (
            grid.map((w, i) => (
              <View key={i} style={{ flexDirection: 'row' }}>
                {w.map((d) => (
                  <Cell key={d} d={d} muted={!sameMonth(d, selected)} />
                ))}
              </View>
            ))
          ) : (
            <View style={{ flexDirection: 'row' }}>
              {week.map((d) => (
                <Cell key={d} d={d} />
              ))}
            </View>
          )}
        </View>
      ) : null}

      {q.isError ? (
        <Banner
          tone="danger"
          text="Could not load the calendar from this device."
          action={{ label: 'Retry', onPress: () => void q.refetch() }}
        />
      ) : null}
      {beyondCache ? (
        <Banner
          tone="info"
          text="Repeating reminders are shown up to about 30 days ahead. One-time reminders appear on their date."
        />
      ) : null}
      {q.isLoading || !services ? <Skeleton lines={3} /> : null}

      {/* Agenda beneath the calendar */}
      {mode === 'week' ? (
        week.map((d) => {
          const items = byDay.get(d) ?? [];
          if (items.length === 0 && d !== selected) return null;
          return (
            <View key={d} style={{ gap: 2 }}>
              <SectionLabel count={items.length}>{relativeDayLabel(d, today)}</SectionLabel>
              {items.length === 0 ? (
                <Text style={{ ...type.meta, color: p.muted, paddingVertical: space.sm }}>
                  Nothing scheduled.
                </Text>
              ) : (
                <RowGroup items={items} />
              )}
            </View>
          );
        })
      ) : q.isLoading ? null : (
        <View style={{ gap: 2 }}>
          {mode === 'month' ? (
            <SectionLabel count={dayItems.length}>{relativeDayLabel(selected, today)}</SectionLabel>
          ) : null}
          {dayItems.length === 0 ? (
            <Empty
              icon="calendar"
              title="Nothing scheduled"
              hint={selected < today ? 'No reminders on this day.' : 'A free day.'}
              action={
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push('/reminder/edit')}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 16,
                    borderRadius: radius.pill,
                    borderWidth: 1,
                    borderColor: p.border,
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ color: p.primary, fontWeight: '600' }}>New reminder</Text>
                </Pressable>
              }
            />
          ) : (
            <RowGroup items={dayItems} />
          )}
        </View>
      )}

      <Text style={{ ...type.meta, color: p.muted }}>Times are shown in {tz}.</Text>
    </Screen>
  );
}
