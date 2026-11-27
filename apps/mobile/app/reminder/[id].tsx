import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Alert } from 'react-native';
import { useAction, useReminderDetail, useServices } from '@/hooks/data';
import { formatInstant } from '@/domain/time';
import {
  Banner,
  Button,
  Card,
  Empty,
  H,
  Loading,
  OptionSheet,
  Pill,
  Row,
  Screen,
  T,
} from '@/ui/components';
import { ItemRow, PRIORITY_LABEL, snoozeOptions, useItemActions } from '@/ui/ItemRow';
import type { OccurrenceItem } from '@/domain/model';

function OneTimeActions({ item }: { item: OccurrenceItem }) {
  const a = useItemActions(item);
  const [sheet, setSheet] = useState(false);
  return (
    <>
      <Row>
        {item.status === 'active' ? (
          <>
            <Button title="Complete" onPress={() => a.complete.run()} loading={a.complete.busy} />
            <Button title="Snooze" kind="secondary" onPress={() => setSheet(true)} />
          </>
        ) : (
          <Button
            title="Reopen"
            kind="secondary"
            onPress={() => a.reopen.run()}
            loading={a.reopen.busy}
          />
        )}
      </Row>
      <OptionSheet
        visible={sheet}
        title="Snooze until"
        onClose={() => setSheet(false)}
        options={snoozeOptions(item).map((o) => ({
          label: o.label,
          onPress: () => void a.snooze.run(o.until),
        }))}
      />
    </>
  );
}

export default function ReminderDetail() {
  const { id } = useLocalSearchParams<{ id: string; occ?: string }>();
  const router = useRouter();
  const services = useServices();
  const q = useReminderDetail(String(id));
  const remove = useAction(async () => {
    await services!.reminders.remove(String(id));
    router.back();
  }, 'Deleted');

  if (q.isLoading || !services)
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  if (q.isError) {
    return (
      <Screen>
        <Banner
          tone="danger"
          text="Could not load this reminder."
          action={{ label: 'Retry', onPress: () => void q.refetch() }}
        />
      </Screen>
    );
  }
  if (!q.data) {
    return (
      <Screen>
        <Empty
          title="This reminder is gone"
          hint="It was deleted here or on another device."
          action={<Button title="Back" onPress={() => router.back()} />}
        />
      </Screen>
    );
  }
  const { row, ops, occurrences, item } = q.data;
  const problems = ops.filter(
    (o) => o.state === 'conflict' || o.state === 'rejected' || o.state === 'blocked',
  );
  const waiting = ops.some((o) => o.state === 'pending');
  const confirmDelete = () =>
    Alert.alert(
      row.recurrence ? 'Delete the whole series?' : 'Delete reminder?',
      'This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => void remove.run() },
      ],
    );

  return (
    <Screen>
      <Stack.Screen options={{ title: row.recurrence ? 'Repeating reminder' : 'Reminder' }} />
      {problems.length ? (
        <Banner
          tone="danger"
          text="Some changes to this reminder could not be applied."
          action={{ label: 'Review', onPress: () => router.push('/sync') }}
        />
      ) : null}
      <Card>
        <H>{row.title}</H>
        <Row>
          {row.is_completed ? <Pill label="Completed" tone="ok" /> : null}
          {row.recurrence ? <Pill label="Repeats" /> : null}
          {row.category ? <Pill label={row.category} /> : null}
          <Pill
            label={PRIORITY_LABEL[row.priority] ?? 'Normal'}
            tone={row.priority >= 2 ? 'warn' : undefined}
          />
          {waiting || row.local_only ? <Pill label="Waiting to sync" tone="warn" /> : null}
        </Row>
        <T>
          {row.recurrence ? 'First occurrence: ' : 'Due: '}
          {formatInstant(row.due_at, row.timezone, { allDay: row.all_day })}
        </T>
        <T muted small>
          Time zone: {row.timezone}
        </T>
        {row.snoozed_until ? (
          <T small tone="warn">
            Snoozed until {formatInstant(row.snoozed_until, row.timezone)}
          </T>
        ) : null}
        {row.recurrence ? (
          <T muted small>
            Rule: {row.recurrence.rrule}
            {row.recurrence.exdates.length ? ` (${row.recurrence.exdates.length} excluded)` : ''}
          </T>
        ) : null}
        {row.description ? (
          <T>{row.description}</T>
        ) : (
          <T muted small>
            No description.
          </T>
        )}
      </Card>

      {!row.recurrence && item ? <OneTimeActions item={item} /> : null}
      <Row>
        <Button
          title={row.recurrence ? 'Edit series' : 'Edit / reschedule'}
          kind="secondary"
          onPress={() => router.push(`/reminder/edit?id=${row.id}`)}
        />
        <Button title="Delete" kind="danger" onPress={confirmDelete} loading={remove.busy} />
      </Row>

      {row.recurrence ? (
        <>
          <H>Upcoming occurrences</H>
          <T muted small>
            Complete, skip or snooze affects only that occurrence. Editing the series changes all of
            them.
          </T>
          {occurrences.length === 0 ? (
            <Banner
              tone="info"
              text="Occurrences are loaded from the server. Connect to the internet and pull to refresh."
              action={{ label: 'Sync now', onPress: () => void services.syncNow('detail') }}
            />
          ) : null}
          {occurrences.map((o) => (
            <ItemRow key={o.occurrence_id} item={o} />
          ))}
        </>
      ) : null}
    </Screen>
  );
}
