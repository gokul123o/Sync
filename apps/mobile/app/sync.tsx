import { useRouter } from 'expo-router';
import { reapplyOccurrence, reapplyReminder } from '@/db/repo';
import type { OutboxOp } from '@/domain/ops';
import { discardOp, reissueOp, retryNow } from '@/sync/outbox';
import { useAction, useServices, useSyncStatus } from '@/hooks/data';
import { useUi } from '@/store/ui';
import { Banner, Button, Card, H, Loading, Pill, Row, Screen, T } from '@/ui/components';

function when(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString() : 'never';
}

function OpCard({ op, onResolved }: { op: OutboxOp; onResolved: () => void }) {
  const s = useServices();
  const keepServer = useAction(async () => {
    await s!.db.transaction(async (tx) => {
      await discardOp(tx, op.op_id);
      if (op.entity_type === 'occurrence') await reapplyOccurrence(tx, op.entity_id);
      else await reapplyReminder(tx, op.entity_id);
    });
    onResolved();
  }, 'Your change was discarded');
  const keepMine = useAction(async () => {
    const base = op.conflict?.server_revision ?? op.base_revision ?? 0;
    await s!.db.transaction(async (tx) => {
      await reissueOp(tx, op.op_id, base, s!.clock);
      if (op.entity_type === 'occurrence') await reapplyOccurrence(tx, op.entity_id);
      else await reapplyReminder(tx, op.entity_id);
    });
    onResolved();
    void s!.syncNow('resolve');
  }, 'Your change will be sent again');

  const fields = Object.keys(op.data).filter((k) => k !== 'series_id' && k !== 'original_start');
  const tone = op.state === 'pending' ? undefined : op.state === 'blocked' ? 'warn' : 'danger';
  const deletedElsewhere = op.conflict?.reason === 'deleted_on_server';
  return (
    <Card>
      <Row>
        <Pill
          label={
            op.state === 'pending'
              ? op.attempts > 0
                ? `Retrying (${op.attempts})`
                : 'Waiting'
              : op.state
          }
          tone={tone}
        />
        <T bold>{op.label ?? `${op.op_type} ${op.entity_type}`}</T>
      </Row>
      <T muted small>
        Changes: {fields.length ? fields.join(', ') : op.op_type}
      </T>
      {op.last_error ? (
        <T small tone={op.state === 'pending' ? 'warn' : 'danger'}>
          {op.last_error}
        </T>
      ) : null}
      {op.state === 'pending' && op.next_attempt_at > Date.now() ? (
        <T muted small>
          Next attempt: {new Date(op.next_attempt_at).toLocaleTimeString()}
        </T>
      ) : null}
      {op.state === 'conflict' ? (
        <>
          <T small>
            {deletedElsewhere
              ? 'This reminder was deleted on another device.'
              : `Another device changed ${op.conflict?.conflicting_fields.join(', ') ?? 'it'} first. The newer version is shown in the app.`}
          </T>
          <Row>
            <Button
              small
              kind="secondary"
              title="Keep newer version"
              onPress={() => keepServer.run()}
              loading={keepServer.busy}
            />
            {!deletedElsewhere ? (
              <Button
                small
                title="Keep my change"
                onPress={() => keepMine.run()}
                loading={keepMine.busy}
              />
            ) : null}
          </Row>
        </>
      ) : null}
      {op.state === 'rejected' ? (
        <Button
          small
          kind="danger"
          title="Discard this change"
          onPress={() => keepServer.run()}
          loading={keepServer.busy}
        />
      ) : null}
      {op.state === 'blocked' ? (
        <T muted small>
          Waiting for an earlier change on the same reminder to be resolved.
        </T>
      ) : null}
    </Card>
  );
}

export default function SyncScreen() {
  const router = useRouter();
  const s = useServices();
  const q = useSyncStatus();
  const online = useUi((st) => st.online);
  const syncNow = useAction(async () => {
    const out = await s!.syncNow('manual');
    if (!out.ok) throw new Error(out.error ?? 'Sync failed');
  }, 'Synchronized');
  const retry = useAction(async () => {
    await retryNow(s!.db);
    await s!.syncNow('retry-now');
  });
  const d = q.data;
  if (!d)
    return (
      <Screen>
        <Loading />
      </Screen>
    );

  return (
    <Screen onRefresh={() => void q.refetch()} refreshing={q.isFetching}>
      {!online ? <Banner tone="warn" text="Offline. Changes are queued on this device." /> : null}
      {d.deviceRevoked ? (
        <Banner
          tone="danger"
          text="This device was revoked. Sign out and sign in again."
          action={{ label: 'Open settings', onPress: () => router.push('/settings') }}
        />
      ) : null}
      <Card>
        <H>Status</H>
        <T>Last successful sync: {when(d.lastSyncAt)}</T>
        <T>Waiting to upload: {d.counts.pending}</T>
        <T>Need attention: {d.counts.conflict + d.counts.rejected + d.counts.blocked}</T>
        {d.lastError ? (
          <Banner tone="danger" text={`Last error: ${d.lastError}`} />
        ) : (
          <T tone="ok" small>
            No sync errors.
          </T>
        )}
        <Row>
          <Button
            title="Sync now"
            onPress={() => syncNow.run()}
            loading={syncNow.busy}
            disabled={!d.signedIn}
          />
          <Button
            kind="secondary"
            title="Retry queued changes"
            onPress={() => retry.run()}
            loading={retry.busy}
            disabled={!d.signedIn || d.counts.pending === 0}
          />
        </Row>
      </Card>
      <H>Queued changes</H>
      {d.ops.length === 0 ? <T muted>Everything is synchronized.</T> : null}
      {d.ops.map((op) => (
        <OpCard key={op.op_id} op={op} onResolved={() => void q.refetch()} />
      ))}
    </Screen>
  );
}
