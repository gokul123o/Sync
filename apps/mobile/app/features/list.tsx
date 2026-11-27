import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Alert, Linking, Share, StyleSheet, Switch, Text, View } from 'react-native';
import type { ReminderKind } from '@/api/types';
import {
  KIND_LABELS,
  checkMeetingUrl,
  nextBirthday,
  parseBirthDate,
  rruleWeekdays,
  todayIn,
} from '@/domain/features';
import { groupMedication } from '@/domain/featureQueries';
import { WEEKDAY_LABELS } from '@/domain/reminderForm';
import type { OccurrenceItem, ReminderRow } from '@/domain/model';
import { deviceTimeZone, formatInstant, isoToLocalFields } from '@/domain/time';
import { useAction, useServices } from '@/hooks/data';
import { useKindRows, useMedicationDoses, useMissedAlarms } from '@/hooks/features';
import { useUi } from '@/store/ui';
import {
  Button,
  Card,
  Empty,
  H,
  IconButton,
  Loading,
  OptionSheet,
  Pill,
  Row,
  SectionLabel,
  Screen,
  T,
} from '@/ui/components';
import { KindBadge, snoozeOptions } from '@/ui/ItemRow';
import { space, type, usePalette } from '@/ui/theme';

const KINDS: ReminderKind[] = ['birthday', 'meeting', 'daily_alert', 'alarm', 'medication'];

function daysText(rrule: string | undefined): string {
  const d = rruleWeekdays(rrule);
  return d.length === 0 || d.length === 7 ? 'Every day' : d.map((i) => WEEKDAY_LABELS[i]).join(' ');
}

/** One schedule in a flat list: kind badge, title, one line of facts, an on/off switch. */
function FeatureRow({
  kind,
  title,
  sub,
  enabled,
  onToggle,
  onEdit,
  onDelete,
  pills,
  children,
}: {
  kind: ReminderKind;
  title: string;
  sub: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  pills?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const p = usePalette();
  return (
    <View style={{ paddingVertical: space.md, gap: space.sm }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
        <KindBadge kind={kind} />
        <View style={{ flex: 1 }}>
          <Text numberOfLines={2} style={{ ...type.bodyStrong, color: enabled ? p.text : p.muted }}>
            {title}
          </Text>
          <Text style={{ ...type.meta, color: p.muted }}>{sub}</Text>
        </View>
        <Switch
          accessibilityLabel={`${title} ${enabled ? 'on' : 'off'}`}
          value={enabled}
          onValueChange={onToggle}
          trackColor={{ true: p.primary, false: p.border }}
          thumbColor={p.card}
        />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingLeft: 52 }}>
        <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{pills}</View>
        {children}
        <IconButton name="edit" label={`Edit ${title}`} size={18} onPress={onEdit} />
        <IconButton name="trash" label={`Delete ${title}`} size={18} onPress={onDelete} />
      </View>
    </View>
  );
}

export default function KindList() {
  const params = useLocalSearchParams<{ kind?: string }>();
  const kind = (
    KINDS.includes(params.kind as ReminderKind) ? params.kind : 'birthday'
  ) as ReminderKind;
  const router = useRouter();
  const p = usePalette();
  const s = useServices();
  const rows = useKindRows(kind);
  const toast = useUi((st) => st.showToast);
  const toggle = useAction(async (r: ReminderRow, enabled: boolean) =>
    s!.reminders.setEnabled(r.id, enabled),
  );

  const confirmDelete = (rs: ReminderRow[], name: string) =>
    Alert.alert(
      `Delete ${name}?`,
      kind === 'medication'
        ? 'The schedule is removed on all your devices. Your recorded history is kept.'
        : 'This removes it on all your devices.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => void Promise.all(rs.map((r) => s!.reminders.remove(r.id))),
        },
      ],
    );

  const openLink = async (raw: string) => {
    const c = checkMeetingUrl(raw);
    if (!c.ok) return toast(c.reason, 'error');
    await Linking.openURL(c.url); // OS browser/app, never a privileged WebView
  };
  const copyLink = async (raw: string) => {
    const c = checkMeetingUrl(raw);
    if (!c.ok) return toast(c.reason, 'error');
    await Share.share({ message: c.url });
  };

  const list = rows.data ?? [];
  const tz = deviceTimeZone();
  const add = () => router.push(`/features/edit?kind=${kind}`);
  let body: React.ReactNode;
  if (rows.isLoading || !s) body = <Loading />;
  else if (list.length === 0)
    body = (
      <Empty
        icon={
          kind === 'birthday'
            ? 'birthday'
            : kind === 'meeting'
              ? 'meeting'
              : kind === 'alarm'
                ? 'alarm'
                : kind === 'medication'
                  ? 'medication'
                  : 'bell'
        }
        title={`No ${KIND_LABELS[kind].toLowerCase()}s yet`}
        action={<Button title={`Add ${KIND_LABELS[kind].toLowerCase()}`} onPress={add} />}
      />
    );
  else if (kind === 'medication') {
    body = groupMedication(list).map((g) => {
      const first = g[0];
      const times = g.map((r) => isoToLocalFields(r.due_at, r.timezone).time).join(', ');
      return (
        <FeatureRow
          key={first.id}
          kind="medication"
          title={first.title}
          sub={`${times} · ${daysText(first.recurrence?.rrule)}`}
          enabled={first.enabled}
          onToggle={(v) => void Promise.all(g.map((r) => toggle.run(r, v)))}
          onEdit={() => router.push(`/features/edit?kind=medication&id=${first.id}`)}
          onDelete={() => confirmDelete(g, first.title)}
          pills={!first.enabled ? <Pill label="Off: no reminders" tone="warn" /> : null}
        />
      );
    });
  } else {
    const sorted =
      kind === 'birthday'
        ? [...list].sort((a, b) => {
            const na = parseBirthDate(String(a.details.birth_date ?? ''));
            const nb = parseBirthDate(String(b.details.birth_date ?? ''));
            const today = todayIn(Date.now(), tz);
            return na && nb
              ? nextBirthday(na, today).daysUntil - nextBirthday(nb, today).daysUntil
              : 0;
          })
        : list;
    body = sorted.map((r) => {
      const d = r.details;
      let sub = '';
      if (kind === 'birthday') {
        const b = parseBirthDate(String(d.birth_date ?? ''));
        if (b) {
          const n = nextBirthday(b, todayIn(Date.now(), tz));
          sub = `${n.daysUntil === 0 ? 'Today' : n.daysUntil === 1 ? 'Tomorrow' : `In ${n.daysUntil} days`} · ${n.date}${n.turns !== null ? ` · turns ${n.turns}` : ''}`;
        }
      } else if (kind === 'meeting') {
        sub = `${formatInstant(r.due_at, r.timezone)} (${r.timezone})${typeof d.location === 'string' && d.location ? ` · ${d.location}` : ''}`;
      } else if (kind === 'daily_alert') {
        sub = `${isoToLocalFields(r.due_at, r.timezone).time} (${r.timezone}) · ${daysText(r.recurrence?.rrule)} · ${((d.devices as string[]) ?? []).join(' + ')}`;
      } else {
        sub = `${isoToLocalFields(r.due_at, r.timezone).time} (${r.timezone}) · ${r.recurrence ? daysText(r.recurrence.rrule) : isoToLocalFields(r.due_at, r.timezone).date}`;
      }
      const cancelled = kind === 'meeting' && d.meeting_status === 'cancelled';
      const url = kind === 'meeting' && typeof d.url === 'string' ? d.url : null;
      return (
        <FeatureRow
          key={r.id}
          kind={kind}
          title={r.title}
          sub={sub}
          enabled={r.enabled}
          onToggle={(v) => void toggle.run(r, v)}
          onEdit={() => router.push(`/features/edit?kind=${kind}&id=${r.id}`)}
          onDelete={() => confirmDelete([r], r.title)}
          pills={
            <>
              {cancelled ? <Pill label="Cancelled" tone="danger" /> : null}
              {!r.enabled ? <Pill label="Off: no reminders" tone="warn" /> : null}
              {r.local_only ? <Pill label="Not synced yet" /> : null}
              {url ? (
                <>
                  <Button small kind="ghost" title="Open link" onPress={() => void openLink(url)} />
                  <Button small kind="ghost" title="Copy link" onPress={() => void copyLink(url)} />
                </>
              ) : null}
            </>
          }
        />
      );
    });
  }

  return (
    <Screen>
      <Stack.Screen
        options={{
          title: `${KIND_LABELS[kind]}s`,
          headerRight: () => (
            <IconButton name="add" label={`Add ${KIND_LABELS[kind].toLowerCase()}`} onPress={add} />
          ),
        }}
      />
      {kind === 'medication' ? <MedicationDoses /> : null}
      {kind === 'alarm' ? <MissedAlarms /> : null}
      {list.length > 0 ? <SectionLabel count={list.length}>Schedules</SectionLabel> : null}
      <View
        style={{
          borderTopColor: p.divider,
          borderTopWidth: list.length > 0 ? StyleSheet.hairlineWidth : 0,
        }}
      >
        {Array.isArray(body)
          ? body.map((b, i) => (
              <View
                key={i}
                style={{
                  borderTopColor: p.divider,
                  borderTopWidth: i === 0 ? 0 : StyleSheet.hairlineWidth,
                }}
              >
                {b}
              </View>
            ))
          : body}
      </View>
      {list.length > 0 ? (
        <Button
          kind="secondary"
          icon="add"
          title={`Add ${KIND_LABELS[kind].toLowerCase()}`}
          onPress={add}
        />
      ) : null}
    </Screen>
  );
}

/** A dose that can be recorded now. Taken, Skipped and Snoozed are three distinct, explicit actions. */
function DoseCard({ dose }: { dose: OccurrenceItem }) {
  const p = usePalette();
  const s = useServices();
  const [sheet, setSheet] = useState(false);
  const act = useAction(
    async (action: 'taken' | 'skipped') => s!.adherence.record(dose, action),
    undefined,
  );
  const snooze = useAction(
    async (until: string) => s!.adherence.record(dose, 'snoozed', { snoozeUntilIso: until }),
    'Snoozed',
  );
  const late = Date.parse(dose.effective_at) < Date.now();
  return (
    <View style={{ gap: space.sm, paddingVertical: space.sm }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
        <KindBadge kind="medication" />
        <View style={{ flex: 1 }}>
          <Text style={{ ...type.bodyStrong, color: p.text }}>{dose.title}</Text>
          <Text style={{ ...type.time, color: late ? p.warn : p.muted }}>
            {formatInstant(dose.effective_at, dose.timezone)}
            {late ? ' · due' : ''}
          </Text>
        </View>
      </View>
      <Row>
        <Button
          small
          icon="check"
          title="Taken"
          onPress={() => void act.run('taken')}
          loading={act.busy}
        />
        <Button
          small
          kind="secondary"
          icon="skip"
          title="Skip"
          onPress={() => void act.run('skipped')}
        />
        <Button small kind="secondary" icon="clock" title="Snooze" onPress={() => setSheet(true)} />
      </Row>
      <OptionSheet
        visible={sheet}
        title="Remind me again in"
        onClose={() => setSheet(false)}
        options={snoozeOptions(dose).map((o) => ({
          label: o.label,
          icon: 'clock' as const,
          onPress: () => void snooze.run(o.until),
        }))}
      />
    </View>
  );
}

function MedicationDoses() {
  const doses = useMedicationDoses();
  const list = (doses.data ?? []).filter(
    (d) => Date.parse(d.effective_at) <= Date.now() + 12 * 3600_000,
  );
  if (list.length === 0) return null;
  return (
    <Card>
      <H>Doses to record</H>
      <T muted small>
        Only these buttons record a dose. Dismissing a notification does not.
      </T>
      {list.map((d) => (
        <DoseCard key={d.occurrence_id} dose={d} />
      ))}
    </Card>
  );
}

function MissedAlarms() {
  const s = useServices();
  const missed = useMissedAlarms();
  const dismiss = useAction(
    async (item: Parameters<NonNullable<typeof s>['reminders']['complete']>[0]) =>
      s!.reminders.complete(item),
  );
  const list = missed.data ?? [];
  if (list.length === 0) return null;
  return (
    <Card>
      <H>Missed alarms</H>
      <T muted small>
        These rang while the phone was off or notifications were blocked. They are not re-sent.
      </T>
      {list.map((a) => (
        <View key={a.occurrence_id} style={{ gap: 4 }}>
          <T bold>{a.title}</T>
          <T small muted>
            {formatInstant(a.effective_at, a.timezone)}
          </T>
          <Button small kind="secondary" title="Dismiss" onPress={() => void dismiss.run(a)} />
        </View>
      ))}
    </Card>
  );
}
