import { useRouter } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSyncStatus } from '@/hooks/data';
import { Icon, SectionLabel, type IconName } from './components';
import { radius, space, type, usePalette } from './theme';

interface Entry {
  icon: IconName;
  title: string;
  hint: string;
  to: string;
}

const PLAN: Entry[] = [
  {
    icon: 'birthday',
    title: 'Birthdays',
    hint: 'Yearly, with advance alerts',
    to: '/features/list?kind=birthday',
  },
  {
    icon: 'meeting',
    title: 'Meetings',
    hint: 'Time zone, links, advance alerts',
    to: '/features/list?kind=meeting',
  },
  {
    icon: 'bell',
    title: 'Daily alerts',
    hint: 'On the days and devices you choose',
    to: '/features/list?kind=daily_alert',
  },
  {
    icon: 'alarm',
    title: 'Alarms',
    hint: 'One-time or repeating, with snooze',
    to: '/features/list?kind=alarm',
  },
  {
    icon: 'medication',
    title: 'Medication',
    hint: 'Schedules and Taken / Skipped doses',
    to: '/features/list?kind=medication',
  },
  {
    icon: 'history',
    title: 'Medication history',
    hint: 'What you recorded, by day',
    to: '/features/history',
  },
];

const APP: Entry[] = [
  {
    icon: 'share',
    title: 'File Sharing',
    hint: 'Direct Wi-Fi transfer with nearby devices',
    to: '/file-transfer',
  },
  { icon: 'sync', title: 'Synchronization', hint: 'Queue, conflicts and retries', to: '/sync' },
  {
    icon: 'bell',
    title: 'Notifications',
    hint: 'Permission, sound and privacy',
    to: '/notifications',
  },
  { icon: 'settings', title: 'Settings', hint: 'Account and this device', to: '/settings' },
];

function Group({ entries, badge }: { entries: Entry[]; badge?: Record<string, string> }) {
  const p = usePalette();
  const router = useRouter();
  return (
    <View
      style={{
        backgroundColor: p.card,
        borderRadius: radius.md,
        borderColor: p.border,
        borderWidth: StyleSheet.hairlineWidth,
        overflow: 'hidden',
      }}
    >
      {entries.map((e, i) => (
        <Pressable
          key={e.title}
          accessibilityRole="button"
          accessibilityLabel={`${e.title}. ${e.hint}${badge?.[e.title] ? `. ${badge[e.title]}` : ''}`}
          onPress={() => router.push(e.to as never)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: space.md,
            minHeight: 64,
            paddingHorizontal: space.lg,
            borderTopColor: p.divider,
            borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
            backgroundColor: pressed ? p.chip : 'transparent',
          })}
        >
          <View
            style={{
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: p.highlight,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name={e.icon} size={18} color={p.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ ...type.bodyStrong, color: p.text }}>{e.title}</Text>
            <Text style={{ ...type.meta, color: p.muted }}>{e.hint}</Text>
          </View>
          {badge?.[e.title] ? (
            <Text style={{ ...type.meta, fontWeight: '700', color: p.danger }}>
              {badge[e.title]}
            </Text>
          ) : null}
          <Icon name="next" size={18} color={p.muted} />
        </Pressable>
      ))}
    </View>
  );
}

/** Secondary navigation: everything that is not a daily destination. */
export function MoreList() {
  const sync = useSyncStatus();
  const c = sync.data?.counts;
  const problems = (c?.conflict ?? 0) + (c?.rejected ?? 0);
  const badge: Record<string, string> = {};
  if (problems > 0) badge.Synchronization = `${problems} need attention`;
  else if ((c?.pending ?? 0) > 0) badge.Synchronization = `${c?.pending} waiting`;
  return (
    <View style={{ gap: space.sm }}>
      <SectionLabel>Plan your life</SectionLabel>
      <Group entries={PLAN} />
      <View style={{ height: space.sm }} />
      <SectionLabel>This app</SectionLabel>
      <Group entries={APP} badge={badge} />
    </View>
  );
}
