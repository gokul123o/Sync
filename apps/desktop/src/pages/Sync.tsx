import { reapplyOccurrence, reapplyReminder } from '@/db/repo';
import type { OutboxOp } from '@/domain/ops';
import { discardOp, reissueOp, retryNow } from '@/sync/outbox';
import { useAction, useServices, useSyncStatus } from '~/hooks';
import { useUi } from '~/state';
import { Banner, Button, Card, Loading, Pill } from '~/ui/components';

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : 'never');

function OpCard({ op, onResolved }: { op: OutboxOp; onResolved: () => void }) {
  const s = useServices();
  const keepServer = useAction(async () => {
    await s.db.transaction(async (tx) => {
      await discardOp(tx, op.op_id);
      if (op.entity_type === 'occurrence') await reapplyOccurrence(tx, op.entity_id);
      else await reapplyReminder(tx, op.entity_id);
    });
    onResolved();
  }, 'Your change was discarded');
  const keepMine = useAction(async () => {
    const base = op.conflict?.server_revision ?? op.base_revision ?? 0;
    await s.db.transaction(async (tx) => {
      await reissueOp(tx, op.op_id, base, s.clock);
      if (op.entity_type === 'occurrence') await reapplyOccurrence(tx, op.entity_id);
      else await reapplyReminder(tx, op.entity_id);
    });
    onResolved();
    void s.syncNow('resolve');
  }, 'Your change will be sent again');

  const fields = Object.keys(op.data).filter((k) => k !== 'series_id' && k !== 'original_start');
  const deletedElsewhere = op.conflict?.reason === 'deleted_on_server';
  const tone = op.state === 'pending' ? undefined : op.state === 'blocked' ? 'warn' : 'danger';
  return (
    <Card>
      <div className="row">
        <Pill tone={tone}>
          {op.state === 'pending' ? (op.attempts > 0 ? `Retrying (${op.attempts})` : 'Waiting') : op.state}
        </Pill>
        <strong>{op.label ?? `${op.op_type} ${op.entity_type}`}</strong>
      </div>
      <span className="muted small">Changes: {fields.length ? fields.join(', ') : op.op_type}</span>
      {op.last_error ? (
        <span className="small" style={{ color: 'var(--danger)' }}>
          {op.last_error}
        </span>
      ) : null}
      {op.state === 'pending' && op.next_attempt_at > Date.now() ? (
        <span className="muted small">Next attempt: {new Date(op.next_attempt_at).toLocaleTimeString()}</span>
      ) : null}
      {op.state === 'conflict' ? (
        <>
          <span>
            {deletedElsewhere
              ? 'This reminder was deleted on another device.'
              : `Another device changed ${op.conflict?.conflicting_fields.join(', ') ?? 'it'} first. The newer version is shown in the app.`}
          </span>
          <div className="row">
            <Button kind="secondary" small busy={keepServer.busy} onClick={() => keepServer.run()}>
              Keep newer version
            </Button>
            {!deletedElsewhere ? (
              <Button small busy={keepMine.busy} onClick={() => keepMine.run()}>
                Keep my change
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
      {op.state === 'rejected' ? (
        <div className="row">
          <Button kind="danger" small busy={keepServer.busy} onClick={() => keepServer.run()}>
            Discard this change
          </Button>
        </div>
      ) : null}
      {op.state === 'blocked' ? (
        <span className="muted small">Waiting for an earlier change to the same reminder to be resolved.</span>
      ) : null}
    </Card>
  );
}

export function SyncPage() {
  const s = useServices();
  const q = useSyncStatus();
  const online = useUi((st) => st.online);
  const realtime = useUi((st) => st.realtime);
  const syncNow = useAction(async () => {
    const out = await s.syncNow('manual');
    if (!out.ok) throw new Error(out.error ?? 'Sync failed');
  }, 'Synchronized');
  const retry = useAction(async () => {
    await retryNow(s.db);
    await s.syncNow('retry-now');
  });
  const d = q.data;
  if (!d) return <Loading />;
  return (
    <div className="page">
      <h1>Synchronization</h1>
      {!online ? <Banner tone="warn">Offline. Changes are queued on this PC.</Banner> : null}
      {d.deviceRevoked ? <Banner tone="danger">This PC was revoked. Sign out and sign in again.</Banner> : null}
      <Card>
        <h2>Status</h2>
        <dl className="kv">
          <dt>Connection</dt>
          <dd>{online ? 'Online' : 'Offline'}</dd>
          <dt>Live updates (WebSocket)</dt>
          <dd>
            {realtime === 'connected'
              ? 'Connected'
              : realtime === 'connecting'
                ? 'Connecting'
                : 'Not connected (polling every minute)'}
          </dd>
          <dt>Last successful sync</dt>
          <dd>{when(d.lastSyncAt)}</dd>
          <dt>Waiting to upload</dt>
          <dd>{d.counts.pending}</dd>
          <dt>Need attention</dt>
          <dd>{d.counts.conflict + d.counts.rejected + d.counts.blocked}</dd>
        </dl>
        {d.lastError ? (
          <Banner tone="danger">Last error: {d.lastError}</Banner>
        ) : (
          <span style={{ color: 'var(--ok)' }}>No sync errors.</span>
        )}
        <div className="row">
          <Button busy={syncNow.busy} disabled={!d.signedIn} onClick={() => syncNow.run()}>
            Sync now
          </Button>
          <Button
            kind="secondary"
            busy={retry.busy}
            disabled={!d.signedIn || d.counts.pending === 0}
            onClick={() => retry.run()}
          >
            Retry queued changes
          </Button>
        </div>
      </Card>
      <h2>Queued changes</h2>
      {d.ops.length === 0 ? <span className="muted">Everything is synchronized.</span> : null}
      {d.ops.map((op) => (
        <OpCard key={op.op_id} op={op} onResolved={() => void q.refetch()} />
      ))}
    </div>
  );
}
