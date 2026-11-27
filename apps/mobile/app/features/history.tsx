import { Stack } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { groupByDay } from '@/domain/featureQueries';
import { deviceTimeZone, isoToLocalFields } from '@/domain/time';
import { useDoseHistory } from '@/hooks/features';
import {
  Banner,
  Empty,
  Icon,
  Loading,
  Screen,
  SectionLabel,
  Segmented,
  type IconName,
} from '@/ui/components';
import { KindBadge } from '@/ui/ItemRow';
import { space, type, usePalette } from '@/ui/theme';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
] as const;

type Status = 'taken' | 'skipped' | 'snoozed' | 'missed' | 'pending';
const LABEL: Record<Status, string> = {
  taken: 'Taken',
  skipped: 'Skipped',
  snoozed: 'Snoozed',
  missed: 'Missed',
  pending: 'Pending',
};
const ICON: Record<Status, IconName> = {
  taken: 'check',
  skipped: 'skip',
  snoozed: 'clock',
  missed: 'alert',
  pending: 'clock',
};

/** Each status has its own icon and word, so the four outcomes never rely on color alone. */
function StatusMark({ status }: { status: Status }) {
  const p = usePalette();
  const color =
    status === 'taken'
      ? p.ok
      : status === 'missed'
        ? p.danger
        : status === 'snoozed'
          ? p.warn
          : p.muted;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
      <Icon name={ICON[status]} size={15} color={color} strokeWidth={2.2} />
      <Text style={{ ...type.meta, fontWeight: '700', color }}>{LABEL[status]}</Text>
    </View>
  );
}

export default function History() {
  const p = usePalette();
  const [days, setDays] = useState<(typeof RANGES)[number]['value']>('7');
  const range = useMemo(() => {
    const now = Date.now();
    return {
      from: new Date(now - Number(days) * 86_400_000).toISOString(),
      to: new Date(now + 86_400_000).toISOString(),
    };
  }, [days]);
  const q = useDoseHistory(range.from, range.to);
  const tz = deviceTimeZone();
  const byDay = groupByDay(q.data ?? [], (iso) => isoToLocalFields(iso, tz).date);

  return (
    <Screen>
      <Stack.Screen options={{ title: 'Medication history' }} />
      <Banner
        tone="info"
        text="A record of what you tapped. It is not medical advice. Dismissing a notification records nothing; Missed means no Taken or Skipped was recorded in time."
      />
      <Segmented value={days} onChange={setDays} options={[...RANGES]} />
      {q.isLoading ? <Loading /> : null}
      {!q.isLoading && byDay.length === 0 ? (
        <Empty
          icon="history"
          title="No history in this period"
          hint="Doses you mark as taken, skipped or snoozed appear here."
        />
      ) : null}
      {byDay.map(([day, doses]) => (
        <View key={day} style={{ gap: 2 }}>
          <SectionLabel count={doses.length}>{day}</SectionLabel>
          {doses.map((d, i) => (
            <View
              key={d.occurrenceId}
              style={{
                flexDirection: 'row',
                gap: space.md,
                paddingVertical: space.md,
                borderTopColor: p.divider,
                borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
              }}
            >
              <KindBadge kind="medication" size={36} />
              <View style={{ flex: 1, gap: 2 }}>
                <View
                  style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}
                >
                  <Text style={{ ...type.bodyStrong, color: p.text, flex: 1 }}>{d.name}</Text>
                  <StatusMark status={d.status as Status} />
                </View>
                <Text style={{ ...type.meta, color: p.muted }}>
                  {`Scheduled ${isoToLocalFields(d.scheduledAt, tz).time}`}
                </Text>
                {d.events.map((e) => (
                  <Text key={e.id} style={{ ...type.meta, color: p.muted }}>
                    {`${LABEL[e.status as Status]} at ${isoToLocalFields(e.occurred_at, tz).time}${e.local_only ? ' (not synced yet)' : ''}`}
                  </Text>
                ))}
              </View>
            </View>
          ))}
        </View>
      ))}
    </Screen>
  );
}
