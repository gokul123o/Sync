import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAction, useServices } from '@/hooks/data';
import { timeLabel } from '@/domain/agenda';
import { isOverdue, type OccurrenceItem } from '@/domain/model';
import {
  deviceTimeZone,
  formatInstant,
  isoToLocalFields,
  localToIso,
  toIsoUtc,
} from '@/domain/time';
import { useUi } from '@/store/ui';
import { Icon, OptionSheet, type IconName } from './components';
import { radius, type, useKindTint, usePalette } from './theme';

export const PRIORITY_LABEL = ['Low', 'Normal', 'High', 'Urgent'];

/** Snooze choices. Absolute instants are computed once here, so retries are naturally idempotent. */
export function snoozeOptions(
  item: OccurrenceItem,
  now = Date.now(),
): { label: string; until: string }[] {
  const mk = (min: number) => ({
    label: `${min < 60 ? `${min} minutes` : '1 hour'}`,
    until: toIsoUtc(now + min * 60_000),
  });
  const tomorrow = isoToLocalFields(
    new Date(now + 24 * 3600_000).toISOString(),
    item.timezone,
  ).date;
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
  const toast = useUi((st) => st.showToast);
  // `item` was captured while active; reopen() ignores active items, so undo passes the new status.
  const undo = (label: string, status: 'completed' | 'skipped') =>
    toast(label, 'info', {
      label: 'Undo',
      run: () => s!.reminders.reopen({ ...item, status }),
    });
  const complete = useAction(async () => {
    await s!.reminders.complete(item);
    undo(item.recurring ? 'Occurrence completed' : 'Completed', 'completed');
  });
  const reopen = useAction(async () => s!.reminders.reopen(item), 'Reopened');
  const skip = useAction(async () => {
    await s!.reminders.skip(item);
    undo('Occurrence skipped', 'skipped');
  });
  const snooze = useAction(async (until: string) => s!.reminders.snooze(item, until), 'Snoozed');
  return { complete, reopen, skip, snooze, toast };
}

export const KIND_ICON: Record<OccurrenceItem['kind'], IconName> = {
  reminder: 'bell',
  birthday: 'birthday',
  meeting: 'meeting',
  daily_alert: 'bell',
  alarm: 'alarm',
  medication: 'medication',
};

/** Round, softly tinted badge that identifies the kind of reminder. Decorative (the row says the kind). */
export function KindBadge({ kind, size = 40 }: { kind: OccurrenceItem['kind']; size?: number }) {
  const tint = useKindTint(kind);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: tint.bg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Icon name={KIND_ICON[kind]} size={Math.round(size * 0.5)} color={tint.fg} />
    </View>
  );
}

/**
 * One line of an agenda.
 *  - lead="time":  time column + colored bar (Home, Calendar)
 *  - lead="badge": round kind badge + date/time under the title (Reminders)
 * The round control on the right completes (or reopens) the item; Snooze sits beside it.
 */
export function ItemRow({
  item,
  compact = false,
  showDate = false,
  lead = 'time',
}: {
  item: OccurrenceItem;
  compact?: boolean;
  /** Show the date under the time (rows from several days mixed in one list). */
  showDate?: boolean;
  lead?: 'time' | 'badge';
}) {
  const p = usePalette();
  const router = useRouter();
  const a = useItemActions(item);
  const tint = useKindTint(item.kind);
  const [sheet, setSheet] = useState(false);
  const tz = deviceTimeZone();
  const overdue = isOverdue(item, Date.now());
  const done = item.status !== 'active';
  const when = formatInstant(item.effective_at, item.timezone, {
    allDay: item.all_day && !item.snoozed_until,
  });
  const open = () => router.push(`/reminder/${item.reminder_id}?occ=${item.occurrence_id}`);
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

  const sheetOptions = [
    ...snoozeOptions(item).map((o) => ({
      label: o.label,
      icon: 'clock' as const,
      onPress: () => void a.snooze.run(o.until),
    })),
    ...(item.recurring
      ? [{ label: 'Skip this occurrence', icon: 'skip' as const, onPress: () => void a.skip.run() }]
      : []),
  ];

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 64,
        paddingVertical: 6,
        gap: 8,
      }}
    >
      {lead === 'time' ? (
        <>
          <View style={{ width: 60 }}>
            <Text
              numberOfLines={1}
              style={{ ...type.time, color: overdue ? p.danger : done ? p.muted : p.text }}
            >
              {timeLabel(item, tz)}
            </Text>
            {showDate ? <Text style={{ ...type.meta, color: p.muted }}>{shortDate}</Text> : null}
          </View>
          <View
            style={{
              width: 3,
              alignSelf: 'stretch',
              marginVertical: 6,
              borderRadius: 2,
              backgroundColor: overdue ? p.danger : done ? p.border : tint.fg,
            }}
          />
        </>
      ) : (
        <KindBadge kind={item.kind} />
      )}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${item.title}, ${when}${overdue ? ', overdue' : ''}. Open details`}
        onPress={open}
        style={{ flex: 1, minHeight: 48, justifyContent: 'center' }}
      >
        <Text
          numberOfLines={2}
          style={{
            ...type.body,
            fontWeight: '500',
            color: done ? p.muted : p.text,
            textDecorationLine: item.status === 'completed' ? 'line-through' : 'none',
          }}
        >
          {item.title}
        </Text>
        {meta.length > 0 ? (
          <Text numberOfLines={1} style={{ ...type.meta, color: overdue ? p.danger : p.muted }}>
            {meta.join(' · ')}
          </Text>
        ) : null}
      </Pressable>

      {!compact && item.status === 'active' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Snooze ${item.title}`}
          onPress={() => setSheet(true)}
          style={({ pressed }) => ({
            width: 40,
            height: 44,
            borderRadius: radius.pill,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pressed ? p.chip : 'transparent',
          })}
        >
          <Icon name="clock" size={18} color={p.muted} />
        </Pressable>
      ) : null}

      {!compact ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={done ? `Reopen ${item.title}` : `Complete ${item.title}`}
          accessibilityState={{ checked: item.status === 'completed', busy: a.complete.busy }}
          hitSlop={4}
          onPress={() => void (done ? a.reopen.run() : a.complete.run())}
          style={{ width: 44, height: 48, alignItems: 'center', justifyContent: 'center' }}
        >
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 13,
              borderWidth: 1.75,
              borderColor: done ? p.primary : overdue ? p.danger : p.control,
              backgroundColor: item.status === 'completed' ? p.primary : 'transparent',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {item.status === 'completed' ? (
              <Icon name="check" size={15} color={p.onPrimary} strokeWidth={3} />
            ) : item.status === 'skipped' ? (
              <Icon name="skip" size={13} color={p.primary} strokeWidth={2.4} />
            ) : null}
          </View>
        </Pressable>
      ) : null}

      <OptionSheet
        visible={sheet}
        title="Snooze until"
        onClose={() => setSheet(false)}
        options={sheetOptions}
      />
    </View>
  );
}

/** A flat group of rows with hairline separators (the agenda's list surface). */
export function RowGroup({
  items,
  compact,
  showDate,
  lead,
}: {
  items: OccurrenceItem[];
  compact?: boolean;
  showDate?: boolean;
  lead?: 'time' | 'badge';
}) {
  const p = usePalette();
  return (
    <View>
      {items.map((i, idx) => (
        <View
          key={i.occurrence_id}
          style={{
            borderTopColor: p.divider,
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
          }}
        >
          <ItemRow item={i} compact={compact} showDate={showDate} lead={lead} />
        </View>
      ))}
    </View>
  );
}
