import { Link, useNavigate, useParams } from 'react-router-dom';
import { formatInstant } from '@/domain/time';
import { useAction, useReminderDetail, useServices } from '~/hooks';
import {
  Banner,
  Button,
  Card,
  Empty,
  ItemCard,
  Loading,
  PRIORITY_LABEL,
  Pill,
  SnoozeMenu,
  useItemActions,
} from '~/ui/components';
import type { OccurrenceItem } from '@/domain/model';

function OneTimeActions({ item }: { item: OccurrenceItem }) {
  const a = useItemActions(item);
  return (
    <div className="row">
      {item.status === 'active' ? (
        <>
          <Button busy={a.complete.busy} onClick={() => a.complete.run()}>
            Complete
          </Button>
          <SnoozeMenu item={item} onPick={(u) => void a.snooze.run(u)} />
        </>
      ) : (
        <Button kind="secondary" busy={a.reopen.busy} onClick={() => a.reopen.run()}>
          Reopen
        </Button>
      )}
    </div>
  );
}

export function ReminderDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const s = useServices();
  const q = useReminderDetail(id);
  const remove = useAction(async () => {
    if (!window.confirm('Delete this reminder? This cannot be undone.')) return;
    await s.reminders.remove(id);
    navigate('/reminders');
  }, 'Deleted');

  if (q.isLoading) return <Loading />;
  if (q.isError) {
    return (
      <div className="page">
        <Banner tone="danger" action={{ label: 'Retry', onClick: () => void q.refetch() }}>
          Could not load this reminder.
        </Banner>
      </div>
    );
  }
  if (!q.data) {
    return (
      <div className="page">
        <Empty title="This reminder is gone" hint="It was deleted here or on another device.">
          <Link to="/reminders">Back to reminders</Link>
        </Empty>
      </div>
    );
  }
  const { row, ops, occurrences, item } = q.data;
  const problems = ops.filter((o) => o.state === 'conflict' || o.state === 'rejected' || o.state === 'blocked');
  const waiting = ops.some((o) => o.state === 'pending');
  return (
    <div className="page">
      <div className="page-head">
        <h1>{row.recurrence ? 'Repeating reminder' : 'Reminder'}</h1>
        <Link to="/reminders">Back to list</Link>
      </div>
      {problems.length ? (
        <Banner tone="danger" action={{ label: 'Review', onClick: () => navigate('/sync') }}>
          Some changes to this reminder could not be applied.
        </Banner>
      ) : null}
      <Card>
        <h2>{row.title}</h2>
        <div className="pills">
          {row.is_completed ? <Pill tone="ok">Completed</Pill> : null}
          {row.recurrence ? <Pill>Repeats</Pill> : null}
          {row.category ? <Pill>{row.category}</Pill> : null}
          <Pill tone={row.priority >= 2 ? 'warn' : undefined}>{PRIORITY_LABEL[row.priority] ?? 'Normal'}</Pill>
          {waiting || row.local_only ? <Pill tone="warn">Waiting to sync</Pill> : null}
        </div>
        <span>
          {row.recurrence ? 'First occurrence: ' : 'Due: '}
          {formatInstant(row.due_at, row.timezone, { allDay: row.all_day })}
        </span>
        <span className="muted small">Time zone: {row.timezone}</span>
        {row.snoozed_until ? (
          <span className="small" style={{ color: 'var(--warn)' }}>
            Snoozed until {formatInstant(row.snoozed_until, row.timezone)}
          </span>
        ) : null}
        {row.recurrence ? (
          <span className="muted small">
            Rule: {row.recurrence.rrule}
            {row.recurrence.exdates.length ? ` (${row.recurrence.exdates.length} excluded)` : ''}
          </span>
        ) : null}
        <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
          {row.description || <span className="muted">No description.</span>}
        </p>
      </Card>

      {!row.recurrence && item ? <OneTimeActions item={item} /> : null}
      <div className="row">
        <Button kind="secondary" onClick={() => navigate(`/reminders/${row.id}/edit`)}>
          {row.recurrence ? 'Edit series' : 'Edit / reschedule'}
        </Button>
        <Button kind="danger" busy={remove.busy} onClick={() => remove.run()}>
          Delete
        </Button>
      </div>

      {row.recurrence ? (
        <>
          <h2>Upcoming occurrences</h2>
          <span className="muted small">
            Complete, skip or snooze affects only that occurrence. Editing the series changes all of them.
          </span>
          {occurrences.length === 0 ? (
            <Banner tone="info" action={{ label: 'Sync now', onClick: () => void s.syncNow('detail') }}>
              Occurrences are loaded from the server. Connect and sync to see them.
            </Banner>
          ) : null}
          <div className="list">
            {occurrences.map((o) => (
              <ItemCard key={o.occurrence_id} item={o} />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
