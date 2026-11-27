import { useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  dateHeading,
  friendlyName,
  dayPart,
  groupItemsByDay,
  rangeIso,
  relativeDayLabel,
  timeLabel,
  todayString,
} from '@/domain/agenda';
import { isOverdue } from '@/domain/model';
import { deviceTimeZone, localParts } from '@/domain/time';
import {
  useDashboard,
  useItemsInRange,
  useNotificationStatus,
  useServices,
  useSyncStatus,
} from '@/hooks/data';
import { useUi } from '@/store/ui';
import {
  Banner,
  BrandMark,
  Button,
  Empty,
  Icon,
  Screen,
  SectionLabel,
  Skeleton,
  T,
  type IconName,
} from '@/ui/components';
import { KindBadge, RowGroup } from '@/ui/ItemRow';
import { radius, space, type, usePalette } from '@/ui/theme';
import { untilLabel, useNow } from '@/ui/useNow';

const QUICK: { label: string; icon: IconName; to: string }[] = [
  { label: 'Calendar', icon: 'calendar', to: '/calendar' },
  { label: 'Reminders', icon: 'reminders', to: '/reminders' },
  { label: 'Alarms', icon: 'alarm', to: '/features/list?kind=alarm' },
  { label: 'Medication', icon: 'medication', to: '/features/list?kind=medication' },
];

function syncLine(
  online: boolean,
  s: { lastSyncAt: number | null; counts: { pending: number } } | undefined,
  now: number,
) {
  if (!online) return 'Offline · changes are saved on this phone';
  if (!s) return '';
  if (s.counts.pending > 0)
    return `${s.counts.pending} change${s.counts.pending > 1 ? 's' : ''} waiting to sync`;
  if (!s.lastSyncAt) return 'Not synced yet';
  const min = Math.floor((now - s.lastSyncAt) / 60_000);
  return min < 1
    ? 'Synced just now'
    : min < 60
      ? `Synced ${min} min ago`
      : 'Synced over an hour ago';
}

export default function Today() {
  const router = useRouter();
  const p = usePalette();
  const services = useServices();
  const online = useUi((s) => s.online);
  const now = useNow();
  const tz = deviceTimeZone();
  const today = todayString(now, tz);
  const heading = dateHeading(today);
  const hour = localParts(now, tz).hour;

  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    void services?.session.credentials().then((c) => setEmail(c?.email ?? null));
  }, [services]);
  const name = friendlyName(email);

  const dash = useDashboard();
  const todayRange = useMemo(() => rangeIso(today, today, tz), [today, tz]);
  const day = useItemsInRange(todayRange.from, todayRange.to);
  const notif = useNotificationStatus();
  const sync = useSyncStatus();
  const counts = sync.data?.counts;
  const problems = (counts?.conflict ?? 0) + (counts?.rejected ?? 0);

  const overdue = dash.data?.overdue ?? [];
  // An overdue item that is also due today is shown once, in the Overdue section.
  const overdueIds = new Set(overdue.map((i) => i.occurrence_id));
  const todays = (day.data ?? []).filter((i) => !overdueIds.has(i.occurrence_id));
  const todayActive = todays.filter((i) => i.status === 'active' && !isOverdue(i, now));
  const nextUp = (dash.data?.upcoming ?? []).find(
    (i) => !i.all_day && Date.parse(i.effective_at) >= now,
  );
  const nextAt = nextUp ? Date.parse(nextUp.effective_at) : 0;

  const later = useMemo(() => {
    const byDay = groupItemsByDay(
      (dash.data?.upcoming ?? []).filter(
        (i) => Date.parse(i.effective_at) >= Date.parse(todayRange.to),
      ),
      tz,
    );
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 4);
  }, [dash.data, todayRange.to, tz]);

  const loading = dash.isLoading || day.isLoading || !services;
  const sub = `${todayActive.length} left today${overdue.length ? ` · ${overdue.length} overdue` : ''}`;

  return (
    <Screen
      onRefresh={() => void services?.syncNow('pull-to-refresh')}
      refreshing={dash.isFetching && !dash.isLoading}
      style={{ gap: space.md }}
    >
      {/* Masthead: greeting, then the date as a quiet serif line. */}
      <View
        style={{
          paddingTop: space.md,
          flexDirection: 'row',
          alignItems: 'flex-start',
          gap: space.md,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ ...type.body, color: p.muted }}>Good {dayPart(hour)},</Text>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={{ ...type.display, fontSize: 38, lineHeight: 44, color: p.text }}
          >
            {name || 'there'}
          </Text>
          <Text style={{ ...type.time, color: p.muted }}>
            {heading.weekday.slice(0, 3)}, {heading.day} {heading.month.slice(0, 3)} {heading.year}
            {' · '}
            {sub}
          </Text>
        </View>
        <BrandMark size={44} />
      </View>

      {!online ? (
        <Banner
          tone="warn"
          text="You are offline. Changes are saved on this device and will sync when you reconnect."
        />
      ) : null}
      {notif.data && notif.data.permission !== 'granted' ? (
        <Banner
          tone="warn"
          text="Notifications are off, so reminders will not alert you."
          action={{
            label: 'Fix notification settings',
            onPress: () => router.push('/notifications'),
          }}
        />
      ) : null}
      {sync.data?.deviceRevoked ? (
        <Banner
          tone="danger"
          text="This device was removed from your account. Sign out and sign in again."
          action={{ label: 'Open settings', onPress: () => router.push('/settings') }}
        />
      ) : null}
      {problems > 0 ? (
        <Banner
          tone="danger"
          text={`${problems} change${problems > 1 ? 's' : ''} need your attention.`}
          action={{ label: 'Review', onPress: () => router.push('/sync') }}
        />
      ) : null}
      {sync.data?.lastError && online ? (
        <Banner
          tone="warn"
          text={`Last sync failed: ${sync.data.lastError}`}
          action={{ label: 'Retry now', onPress: () => void services?.syncNow('retry-banner') }}
        />
      ) : null}
      {dash.isError ? (
        <Banner
          tone="danger"
          text="Could not load reminders from this device."
          action={{ label: 'Retry', onPress: () => void dash.refetch() }}
        />
      ) : null}

      {/* Next event: one clear answer to "what is coming?" */}
      {nextUp ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Next event: ${nextUp.title}, ${timeLabel(nextUp, tz)} ${untilLabel(nextAt, now)}`}
          onPress={() => router.push(`/reminder/${nextUp.reminder_id}?occ=${nextUp.occurrence_id}`)}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: space.md,
            backgroundColor: p.card,
            borderColor: p.border,
            borderWidth: 1,
            borderLeftColor: p.accent,
            borderLeftWidth: 4,
            borderRadius: radius.md,
            padding: space.lg,
          }}
        >
          <KindBadge kind={nextUp.kind} size={44} />
          <View style={{ flex: 1, gap: 1 }}>
            <Text style={{ ...type.heading, color: p.primary }}>NEXT EVENT</Text>
            <Text numberOfLines={2} style={{ ...type.bodyStrong, fontSize: 17, color: p.text }}>
              {nextUp.title}
            </Text>
            <Text style={{ ...type.time, color: p.muted }}>
              {relativeDayLabel(todayString(nextAt, tz), today)} · {timeLabel(nextUp, tz)}
              {untilLabel(nextAt, now) ? ` · ${untilLabel(nextAt, now)}` : ''}
            </Text>
          </View>
          <Icon name="next" size={20} color={p.muted} />
        </Pressable>
      ) : null}

      {loading ? <Skeleton lines={4} /> : null}

      {overdue.length > 0 ? (
        <>
          <SectionLabel tone="danger" count={overdue.length}>
            Overdue
          </SectionLabel>
          <RowGroup items={overdue} showDate />
        </>
      ) : null}

      {!loading ? (
        <>
          <SectionLabel count={todays.filter((i) => i.status === 'active').length}>
            Today
          </SectionLabel>
          {todays.length === 0 ? (
            <Empty
              icon="today"
              title="Nothing planned today"
              hint="A clear day. Add a reminder when something comes up."
              action={<Button title="New reminder" onPress={() => router.push('/reminder/edit')} />}
            />
          ) : (
            <RowGroup items={todays} />
          )}
        </>
      ) : null}

      {later.map(([d, items]) => (
        <View key={d} style={{ gap: 2 }}>
          <SectionLabel>{relativeDayLabel(d, today)}</SectionLabel>
          <RowGroup items={items} lead="badge" />
        </View>
      ))}

      {/* Quick access: flat, labelled, one tap. */}
      <View
        style={{
          flexDirection: 'row',
          borderTopColor: p.divider,
          borderTopWidth: 1,
          marginTop: space.md,
          paddingTop: space.sm,
        }}
      >
        {QUICK.map((q) => (
          <Pressable
            key={q.label}
            accessibilityRole="button"
            accessibilityLabel={q.label}
            onPress={() => router.push(q.to as never)}
            style={({ pressed }) => ({
              flex: 1,
              minHeight: 64,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 4,
              borderRadius: radius.md,
              backgroundColor: pressed ? p.chip : 'transparent',
            })}
          >
            <Icon name={q.icon} size={22} color={p.primary} />
            <Text style={{ ...type.meta, color: p.text }}>{q.label}</Text>
          </Pressable>
        ))}
      </View>

      <T muted small>
        {syncLine(online, sync.data, now)}
      </T>
    </Screen>
  );
}
