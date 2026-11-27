import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import type { ReminderKind } from '@/api/types';
import { KIND_LABELS } from '@/domain/features';
import { groupMedicationRows } from '@/domain/featureQueries';
import { useServices } from '@/hooks/data';
import { useKindRows } from '@/hooks/features';
import { Banner, Loading, Screen } from '@/ui/components';
import {
  AlarmFormView,
  BirthdayFormView,
  DailyAlertFormView,
  MeetingFormView,
  MedicationFormView,
} from '@/ui/FeatureForms';

const KINDS: ReminderKind[] = ['birthday', 'meeting', 'daily_alert', 'alarm', 'medication'];

export default function EditFeature() {
  const params = useLocalSearchParams<{ kind?: string; id?: string }>();
  const kind = (
    KINDS.includes(params.kind as ReminderKind) ? params.kind : 'birthday'
  ) as ReminderKind;
  const id = params.id ? String(params.id) : undefined;
  const router = useRouter();
  const services = useServices();
  const rows = useKindRows(kind);

  if (id && (rows.isLoading || !services))
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  const existing = id ? groupMedicationRows(rows.data ?? [], id) : undefined;
  if (id && (!existing || existing.length === 0))
    return (
      <Screen>
        <Banner
          tone="danger"
          text="This item no longer exists."
          action={{ label: 'Back', onPress: () => router.back() }}
        />
      </Screen>
    );

  const key = `${kind}:${id ?? 'new'}:${existing?.map((r) => r.revision).join('.') ?? ''}`;
  return (
    <Screen>
      <Stack.Screen
        options={{ title: `${id ? 'Edit' : 'New'} ${KIND_LABELS[kind].toLowerCase()}` }}
      />
      {kind === 'birthday' ? <BirthdayFormView key={key} existing={existing} /> : null}
      {kind === 'meeting' ? <MeetingFormView key={key} existing={existing} /> : null}
      {kind === 'daily_alert' ? <DailyAlertFormView key={key} existing={existing} /> : null}
      {kind === 'alarm' ? <AlarmFormView key={key} existing={existing} /> : null}
      {kind === 'medication' ? <MedicationFormView key={key} existing={existing} /> : null}
    </Screen>
  );
}
