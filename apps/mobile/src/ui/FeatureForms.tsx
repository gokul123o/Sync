import { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import { useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, Switch, Text, View } from 'react-native';
import { exactAlarm } from '@/native/exactAlarm';
import { PRESET_ALARM_SOUNDS, soundPreviewer } from '@/domain/alarmSounds';
import { useAction, useServices } from '@/hooks/data';
import {
  BIRTHDAY_ADVANCE_CHOICES,
  MEETING_ADVANCE_CHOICES,
  MISSED_AFTER_CHOICES,
  SNOOZE_CHOICES,
  alarmSchema,
  birthdayFormSchema,
  birthdayFromDetails,
  buildAlarm,
  buildBirthday,
  buildDailyAlert,
  buildMedication,
  buildMeeting,
  collectErrors,
  dailyAlertSchema,
  medicationFromRows,
  medicationSchema,
  meetingFormSchema,
  meetingFromRow,
  keepStartIfSameSchedule,
  patchFromInput,
  planMedicationEdit,
  rruleWeekdays,
  todayIn,
  type AlarmForm,
  type BirthdayForm,
  type DailyAlertForm,
  type FieldErrors,
  type MeetingForm,
  type MedicationForm,
} from '@/domain/features';
import type { ReminderRow } from '@/domain/model';
import { WEEKDAY_LABELS } from '@/domain/reminderForm';
import { deviceTimeZone, isoToLocalFields, pad } from '@/domain/time';
import { Button, Card, Chip, Field, H, Icon, Row, T } from './components';

// ------------------------------------------------------------------ shared pieces

function toPickerDate(date: string, time: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = (time || '00:00').split(':').map(Number);
  return new Date(y, m - 1, d, h, mi, 0, 0);
}

function PickDate({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Button
      kind="secondary"
      title={`${label}: ${value || 'not set'}`}
      accessibilityLabel={`Change ${label}, currently ${value || 'not set'}`}
      onPress={() => {
        if (Platform.OS !== 'android') return;
        DateTimePickerAndroid.open({
          value: toPickerDate(value || todayIn(Date.now(), deviceTimeZone()), '00:00'),
          mode: 'date',
          onChange: (_e, p) => {
            if (p) onChange(`${p.getFullYear()}-${pad(p.getMonth() + 1)}-${pad(p.getDate())}`);
          },
        });
      }}
    />
  );
}

function PickTime({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Button
      kind="secondary"
      title={`${label}: ${value || 'not set'}`}
      accessibilityLabel={`Change ${label}, currently ${value || 'not set'}`}
      onPress={() => {
        if (Platform.OS !== 'android') return;
        DateTimePickerAndroid.open({
          value: toPickerDate('2000-01-01', value || '09:00'),
          mode: 'time',
          is24Hour: true,
          onChange: (_e, p) => {
            if (p) onChange(`${pad(p.getHours())}:${pad(p.getMinutes())}`);
          },
        });
      }}
    />
  );
}

function Toggle({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
}) {
  return (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <T>{label}</T>
        <Switch accessibilityLabel={label} value={value} onValueChange={onChange} />
      </View>
      {hint ? (
        <T muted small>
          {hint}
        </T>
      ) : null}
    </View>
  );
}

function Weekdays({
  value,
  onChange,
  error,
}: {
  value: number[];
  onChange: (v: number[]) => void;
  error?: string;
}) {
  return (
    <View style={{ gap: 4 }}>
      <Row>
        {WEEKDAY_LABELS.map((l, i) => (
          <Chip
            key={l}
            label={l}
            selected={value.includes(i)}
            onPress={() =>
              onChange(value.includes(i) ? value.filter((d) => d !== i) : [...value, i])
            }
          />
        ))}
      </Row>
      {error ? (
        <T tone="danger" small>
          {error}
        </T>
      ) : null}
    </View>
  );
}

function Zone({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string;
}) {
  return (
    <>
      <Field
        label="Time zone"
        value={value}
        onChangeText={onChange}
        autoCapitalize="none"
        autoCorrect={false}
        error={error}
      />
      <Button
        small
        kind="secondary"
        title="Use this device's zone"
        onPress={() => onChange(deviceTimeZone())}
      />
    </>
  );
}

function SaveBar({
  onSave,
  busy,
  label,
  disabled,
}: {
  onSave: () => void;
  busy: boolean;
  label: string;
  disabled?: boolean;
}) {
  const router = useRouter();
  return (
    <>
      <Button title={label} onPress={onSave} loading={busy} disabled={disabled} />
      <Button title="Cancel" kind="secondary" onPress={() => router.back()} />
    </>
  );
}

function useSubmit<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } },
  save: (values: T) => Promise<unknown>,
  success: string,
) {
  const router = useRouter();
  const [errors, setErrors] = useState<FieldErrors>({});
  const action = useAction(async (values: T) => {
    await save(values);
    router.back();
  }, success);
  const submit = (values: T) => {
    const r = schema.safeParse(values);
    if (!r.success) {
      setErrors(collectErrors(r.error as Parameters<typeof collectErrors>[0]));
      return;
    }
    setErrors({});
    void action.run(values);
  };
  return { errors, submit, busy: action.busy };
}

interface FormProps {
  existing?: ReminderRow[];
}

// ------------------------------------------------------------------ birthday

export function BirthdayFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const now = Date.now();
  const [f, setF] = useState<BirthdayForm>(() =>
    first
      ? birthdayFromDetails(first.details, first.due_at, first.timezone, first.enabled)
      : {
          name: '',
          month: 1,
          day: 1,
          year: null,
          time: '09:00',
          timezone: deviceTimeZone(),
          advanceDays: [1],
          enabled: true,
        },
  );
  const schema = useMemo(() => birthdayFormSchema(new Date(now).getFullYear() + 1), [now]);
  const { errors, submit, busy } = useSubmit<BirthdayForm>(
    schema,
    async (v) => {
      const input = buildBirthday(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s!.reminders.update(first.id, patch);
      } else await s!.reminders.create(input);
    },
    first ? 'Saved' : 'Birthday added',
  );
  const set = <K extends keyof BirthdayForm>(k: K, v: BirthdayForm[K]) =>
    setF((p) => ({ ...p, [k]: v }));
  return (
    <>
      <Card>
        <Field
          label="Person's name"
          value={f.name}
          onChangeText={(t) => set('name', t)}
          maxLength={100}
          error={errors.name}
        />
        <Row>
          <View style={{ flex: 1 }}>
            <Field
              label="Month (1-12)"
              keyboardType="number-pad"
              value={String(f.month)}
              onChangeText={(t) => set('month', Number(t.replace(/\D/g, '')) || 0)}
              error={errors.month}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Field
              label="Day"
              keyboardType="number-pad"
              value={String(f.day)}
              onChangeText={(t) => set('day', Number(t.replace(/\D/g, '')) || 0)}
              error={errors.day}
            />
          </View>
        </Row>
        <Field
          label="Birth year (optional)"
          keyboardType="number-pad"
          value={f.year === null ? '' : String(f.year)}
          onChangeText={(t) =>
            set('year', t.replace(/\D/g, '') ? Number(t.replace(/\D/g, '')) : null)
          }
          error={errors.year}
        />
        <T muted small>
          Only the calendar date matters: it never shifts because of time zones. A Feb 29 birthday
          is observed on Feb 28 in years without a Feb 29.
        </T>
      </Card>
      <Card>
        <H>Reminder</H>
        <PickTime label="Time" value={f.time} onChange={(v) => set('time', v)} />
        {errors.time ? (
          <T tone="danger" small>
            {errors.time}
          </T>
        ) : null}
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <T>Also remind me</T>
        <Row>
          {BIRTHDAY_ADVANCE_CHOICES.map((d) => (
            <Chip
              key={d}
              label={d === 1 ? '1 day before' : `${d} days before`}
              selected={f.advanceDays.includes(d)}
              onPress={() =>
                set(
                  'advanceDays',
                  f.advanceDays.includes(d)
                    ? f.advanceDays.filter((x) => x !== d)
                    : [...f.advanceDays, d],
                )
              }
            />
          ))}
        </Row>
        <Toggle label="Enabled" value={f.enabled} onChange={(v) => set('enabled', v)} />
      </Card>
      <SaveBar
        label={first ? 'Save changes' : 'Add birthday'}
        busy={busy}
        disabled={!s}
        onSave={() => submit(f)}
      />
    </>
  );
}

// ------------------------------------------------------------------ meeting

export function MeetingFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const tz = deviceTimeZone();
  const [f, setF] = useState<MeetingForm>(() => {
    if (first) return meetingFromRow(first);
    const soon = isoToLocalFields(new Date(Date.now() + 3600_000).toISOString(), tz);
    return {
      title: '',
      description: '',
      date: soon.date,
      time: `${soon.time.slice(0, 2)}:00`,
      endDate: '',
      endTime: '',
      timezone: tz,
      location: '',
      url: '',
      advanceMinutes: [15],
      cancelled: false,
      enabled: true,
    };
  });
  const { errors, submit, busy } = useSubmit<MeetingForm>(
    meetingFormSchema,
    async (v) => {
      const input = buildMeeting(v);
      if (first) {
        const patch = patchFromInput(first, input);
        if (Object.keys(patch).length) await s!.reminders.update(first.id, patch);
      } else await s!.reminders.create(input);
    },
    first ? 'Saved' : 'Meeting added',
  );
  const set = <K extends keyof MeetingForm>(k: K, v: MeetingForm[K]) =>
    setF((p) => ({ ...p, [k]: v }));
  return (
    <>
      <Card>
        <Field
          label="Title"
          value={f.title}
          onChangeText={(t) => set('title', t)}
          maxLength={200}
          error={errors.title}
        />
        <Field
          label="Notes (optional)"
          value={f.description}
          onChangeText={(t) => set('description', t)}
          multiline
          error={errors.description}
        />
        <Field
          label="Location (optional)"
          value={f.location}
          onChangeText={(t) => set('location', t)}
          maxLength={200}
          error={errors.location}
        />
        <Field
          label="Meeting link (optional, https only)"
          value={f.url}
          onChangeText={(t) => set('url', t)}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          error={errors.url}
        />
        <T muted small>
          LifeSync never creates meeting links. Links are checked before they can be opened or
          copied.
        </T>
      </Card>
      <Card>
        <H>When</H>
        <Row>
          <PickDate label="Start date" value={f.date} onChange={(v) => set('date', v)} />
          <PickTime label="Start time" value={f.time} onChange={(v) => set('time', v)} />
        </Row>
        <Row>
          <PickDate label="End date" value={f.endDate} onChange={(v) => set('endDate', v)} />
          <PickTime label="End time" value={f.endTime} onChange={(v) => set('endTime', v)} />
          {f.endDate || f.endTime ? (
            <Button
              small
              kind="secondary"
              title="No end"
              onPress={() => setF((p) => ({ ...p, endDate: '', endTime: '' }))}
            />
          ) : null}
        </Row>
        {errors.date || errors.time || errors.endTime ? (
          <T tone="danger" small>
            {errors.date ?? errors.time ?? errors.endTime}
          </T>
        ) : null}
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <T muted small>
          Shown and scheduled in {f.timezone}.
        </T>
      </Card>
      <Card>
        <H>Reminders</H>
        <Row>
          {MEETING_ADVANCE_CHOICES.map((m) => (
            <Chip
              key={m}
              label={m >= 60 ? `${m / 60} h before` : `${m} min before`}
              selected={f.advanceMinutes.includes(m)}
              onPress={() =>
                set(
                  'advanceMinutes',
                  f.advanceMinutes.includes(m)
                    ? f.advanceMinutes.filter((x) => x !== m)
                    : [...f.advanceMinutes, m],
                )
              }
            />
          ))}
        </Row>
        {errors.advanceMinutes ? (
          <T tone="danger" small>
            {errors.advanceMinutes}
          </T>
        ) : null}
        <Toggle
          label="Cancelled"
          value={f.cancelled}
          onChange={(v) => set('cancelled', v)}
          hint="A cancelled meeting stays in the list but stops all notifications."
        />
        <Toggle label="Enabled" value={f.enabled} onChange={(v) => set('enabled', v)} />
      </Card>
      <SaveBar
        label={first ? 'Save changes' : 'Add meeting'}
        busy={busy}
        disabled={!s}
        onSave={() => submit(f)}
      />
    </>
  );
}

// ------------------------------------------------------------------ daily alert

export function DailyAlertFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const [f, setF] = useState<DailyAlertForm>(() =>
    first
      ? {
          title: first.title,
          description: first.description,
          time: isoToLocalFields(first.due_at, first.timezone).time,
          timezone: first.timezone,
          weekdays: rruleWeekdays(first.recurrence?.rrule),
          devices: (first.details.devices as DailyAlertForm['devices']) ?? ['android', 'windows'],
          enabled: first.enabled,
        }
      : {
          title: '',
          description: '',
          time: '09:00',
          timezone: deviceTimeZone(),
          weekdays: [],
          devices: ['android', 'windows'],
          enabled: true,
        },
  );
  const { errors, submit, busy } = useSubmit<DailyAlertForm>(
    dailyAlertSchema,
    async (v) => {
      const input = buildDailyAlert(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s!.reminders.update(first.id, patch);
      } else await s!.reminders.create(input);
    },
    first ? 'Saved' : 'Daily alert added',
  );
  const set = <K extends keyof DailyAlertForm>(k: K, v: DailyAlertForm[K]) =>
    setF((p) => ({ ...p, [k]: v }));
  const toggleDevice = (d: 'android' | 'windows') =>
    set('devices', f.devices.includes(d) ? f.devices.filter((x) => x !== d) : [...f.devices, d]);
  return (
    <>
      <Card>
        <Field
          label="Title"
          value={f.title}
          onChangeText={(t) => set('title', t)}
          maxLength={200}
          error={errors.title}
        />
        <Field
          label="Description (optional)"
          value={f.description}
          onChangeText={(t) => set('description', t)}
          multiline
          error={errors.description}
        />
      </Card>
      <Card>
        <H>Schedule</H>
        <PickTime label="Time" value={f.time} onChange={(v) => set('time', v)} />
        <T>Days (none selected = every day)</T>
        <Weekdays value={f.weekdays} onChange={(v) => set('weekdays', v)} error={errors.weekdays} />
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
        <T muted small>
          Fires at this wall-clock time in {f.timezone}. If you travel, edit the time zone; the
          alert does not follow the device.
        </T>
      </Card>
      <Card>
        <H>Devices</H>
        <Row>
          <Chip
            label="Android"
            selected={f.devices.includes('android')}
            onPress={() => toggleDevice('android')}
          />
          <Chip
            label="Windows"
            selected={f.devices.includes('windows')}
            onPress={() => toggleDevice('windows')}
          />
        </Row>
        {errors.devices ? (
          <T tone="danger" small>
            {errors.devices}
          </T>
        ) : null}
        <Toggle label="Enabled" value={f.enabled} onChange={(v) => set('enabled', v)} />
        <T muted small>
          This is an explicit scheduled reminder. LifeSync does not detect when you sign in or use
          your devices.
        </T>
      </Card>
      <SaveBar
        label={first ? 'Save changes' : 'Add alert'}
        busy={busy}
        disabled={!s}
        onSave={() => submit(f)}
      />
    </>
  );
}

// ------------------------------------------------------------------ alarm

export function AlarmFormView({ existing }: FormProps) {
  const s = useServices();
  const first = existing?.[0];
  const [f, setF] = useState<AlarmForm>(() =>
    first
      ? {
          label: first.title,
          time: isoToLocalFields(first.due_at, first.timezone).time,
          timezone: first.timezone,
          repeat: !!first.recurrence,
          weekdays: rruleWeekdays(first.recurrence?.rrule),
          date: isoToLocalFields(first.due_at, first.timezone).date,
          snoozeMinutes: Number(first.details.snooze_minutes ?? 10),
          sound: first.details.sound !== false,
          soundId: typeof first.details.sound_id === 'string' ? first.details.sound_id : 'default',
          soundName: typeof first.details.sound_name === 'string' ? first.details.sound_name : 'Default Chime',
          soundUri: typeof first.details.sound_uri === 'string' ? first.details.sound_uri : '',
          vibrate: first.details.vibrate !== false,
          enabled: first.enabled,
        }
      : {
          label: '',
          time: '07:00',
          timezone: deviceTimeZone(),
          repeat: true,
          weekdays: [0, 1, 2, 3, 4],
          date: todayIn(Date.now() + 86_400_000, deviceTimeZone()),
          snoozeMinutes: 10,
          sound: true,
          soundId: 'default',
          soundName: 'Default Chime',
          soundUri: '',
          vibrate: true,
          enabled: true,
        },
  );

  const [systemSounds, setSystemSounds] = useState<Array<{ title: string; uri: string }>>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    try {
      const sounds = exactAlarm.getSystemAlarmSounds();
      if (sounds && sounds.length > 0) {
        setSystemSounds(sounds);
      }
    } catch {
      // ignore
    }
    return () => {
      try {
        exactAlarm.stopAlarmSound();
        soundPreviewer.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const handleStopPreview = () => {
    try {
      exactAlarm.stopAlarmSound();
      soundPreviewer.stop();
    } catch {
      // ignore
    }
    setIsPlaying(false);
    setPlayingId(null);
  };

  const handlePlaySound = (soundId: string, uri?: string) => {
    if (isPlaying && playingId === soundId) {
      handleStopPreview();
      return;
    }
    handleStopPreview();
    setIsPlaying(true);
    setPlayingId(soundId);

    if (uri && uri.length > 0) {
      const ok = exactAlarm.playAlarmSound(uri);
      if (!ok) {
        soundPreviewer.playCustomUri(uri, () => {
          setIsPlaying(false);
          setPlayingId(null);
        });
      }
    } else {
      const ok = exactAlarm.playAlarmSound('default');
      if (!ok) {
        soundPreviewer.playPreset(soundId, () => {
          setIsPlaying(false);
          setPlayingId(null);
        });
      }
    }
  };

  const { errors, submit, busy } = useSubmit<AlarmForm>(
    alarmSchema,
    async (v) => {
      handleStopPreview();
      const input = buildAlarm(v, Date.now());
      if (first) {
        const patch = patchFromInput(first, keepStartIfSameSchedule(first, input));
        if (Object.keys(patch).length) await s!.reminders.update(first.id, patch);
      } else await s!.reminders.create(input);
    },
    first ? 'Saved' : 'Alarm added',
  );
  const set = <K extends keyof AlarmForm>(k: K, v: AlarmForm[K]) => setF((p) => ({ ...p, [k]: v }));
  return (
    <>
      <Card>
        <Field
          label="Label"
          value={f.label}
          onChangeText={(t) => set('label', t)}
          maxLength={200}
          error={errors.label}
        />
        <PickTime label="Time" value={f.time} onChange={(v) => set('time', v)} />
        <Toggle label="Repeat" value={f.repeat} onChange={(v) => set('repeat', v)} />
        {f.repeat ? (
          <Weekdays
            value={f.weekdays}
            onChange={(v) => set('weekdays', v)}
            error={errors.weekdays}
          />
        ) : (
          <PickDate label="Date" value={f.date} onChange={(v) => set('date', v)} />
        )}
        {errors.date ? (
          <T tone="danger" small>
            {errors.date}
          </T>
        ) : null}
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
      </Card>
      <Card>
        <H>Snooze, sound, vibration</H>
        <Row>
          {SNOOZE_CHOICES.map((m) => (
            <Chip
              key={m}
              label={`${m} min`}
              selected={f.snoozeMinutes === m}
              onPress={() => set('snoozeMinutes', m)}
            />
          ))}
        </Row>
        <Toggle label="Sound" value={f.sound} onChange={(v) => {
          if (!v) handleStopPreview();
          set('sound', v);
        }} />

        {f.sound ? (
          <View style={{ marginTop: 6, marginBottom: 12 }}>
            <Text style={{ fontSize: 13, color: '#888', marginBottom: 6 }}>
              Alarm sound / song
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Choose alarm sound or song"
                onPress={() => setPickerOpen(true)}
                style={{
                  flex: 1,
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: 10,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: 'rgba(128,128,128,0.3)',
                }}
              >
                <Icon name="music" size={18} />
                <Text style={{ flex: 1, marginLeft: 8, color: '#fff', fontSize: 14 }} numberOfLines={1}>
                  {f.soundName || 'Default Chime'}
                </Text>
                <Icon name="down" size={16} />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? 'Stop alarm sound test' : 'Test alarm sound'}
                onPress={() => handlePlaySound(f.soundId ?? 'default', f.soundUri)}
                style={{
                  paddingVertical: 10,
                  paddingHorizontal: 14,
                  borderRadius: 8,
                  backgroundColor: isPlaying ? '#2d6a4f' : 'rgba(128,128,128,0.18)',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Icon name={isPlaying ? 'stop' : 'play'} size={15} color={isPlaying ? '#fff' : undefined} />
                <Text style={{ color: isPlaying ? '#fff' : '#ccc', fontWeight: '600', fontSize: 13 }}>
                  {isPlaying ? 'Stop' : 'Test'}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        <Toggle
          label="Vibrate"
          value={f.vibrate}
          onChange={(v) => set('vibrate', v)}
          hint="Sound and vibration follow the notification channel your phone allows."
        />
        <Toggle label="Enabled" value={f.enabled} onChange={(v) => set('enabled', v)} />
        <T muted small>
          Snoozing moves only that one ring. Android may delay alarms in battery saver or Doze; see
          Notifications settings for exact-alarm status.
        </T>
      </Card>
      <SaveBar
        label={first ? 'Save changes' : 'Add alarm'}
        busy={busy}
        disabled={!s}
        onSave={() => submit(f)}
      />

      {pickerOpen ? (
        <Modal
          visible={pickerOpen}
          animationType="slide"
          transparent
          onRequestClose={() => {
            handleStopPreview();
            setPickerOpen(false);
          }}
        >
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' }}>
            <View
              style={{
                backgroundColor: '#1c1c1e',
                borderTopLeftRadius: 16,
                borderTopRightRadius: 16,
                maxHeight: '80%',
                paddingTop: 16,
                paddingHorizontal: 16,
                paddingBottom: 24,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                <Text style={{ fontSize: 18, fontWeight: '700', color: '#fff' }}>Select Alarm Sound</Text>
                <Pressable
                  onPress={() => {
                    handleStopPreview();
                    setPickerOpen(false);
                  }}
                  style={{ padding: 6 }}
                >
                  <Icon name="close" size={20} />
                </Pressable>
              </View>

              <ScrollView style={{ maxHeight: 420 }}>
                <Text style={{ fontSize: 12, color: '#888', marginTop: 8, marginBottom: 6, fontWeight: '700' }}>
                  PRESET MELODIES & TONES
                </Text>
                {PRESET_ALARM_SOUNDS.map((item) => {
                  const isSelected = (f.soundId ?? 'default') === item.id;
                  const isCurrentPlaying = isPlaying && playingId === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      onPress={() => {
                        set('soundId', item.id);
                        set('soundName', item.name);
                        set('soundUri', '');
                        handlePlaySound(item.id, '');
                      }}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        paddingVertical: 12,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        marginBottom: 4,
                        backgroundColor: isSelected ? 'rgba(45, 106, 79, 0.25)' : 'rgba(255,255,255,0.05)',
                      }}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: '#fff', fontWeight: isSelected ? '700' : '400', fontSize: 15 }}>{item.name}</Text>
                        <Text style={{ color: '#888', fontSize: 12, marginTop: 2 }}>{item.description}</Text>
                      </View>
                      <Pressable
                        onPress={(e) => {
                          e.stopPropagation();
                          handlePlaySound(item.id, '');
                        }}
                        style={{ padding: 8 }}
                      >
                        <Icon name={isCurrentPlaying ? 'stop' : 'play'} size={18} color={isCurrentPlaying ? '#52b788' : undefined} />
                      </Pressable>
                    </Pressable>
                  );
                })}

                {systemSounds.length > 0 ? (
                  <>
                    <Text style={{ fontSize: 12, color: '#888', marginTop: 16, marginBottom: 6, fontWeight: '700' }}>
                      DEVICE RINGTONES & SOUNDS ({systemSounds.length})
                    </Text>
                    {systemSounds.map((item, index) => {
                      const soundKey = `sys_${index}`;
                      const isSelected = f.soundUri === item.uri;
                      const isCurrentPlaying = isPlaying && playingId === soundKey;
                      return (
                        <Pressable
                          key={soundKey}
                          onPress={() => {
                            set('soundId', soundKey);
                            set('soundName', item.title);
                            set('soundUri', item.uri);
                            handlePlaySound(soundKey, item.uri);
                          }}
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            paddingVertical: 12,
                            paddingHorizontal: 12,
                            borderRadius: 8,
                            marginBottom: 4,
                            backgroundColor: isSelected ? 'rgba(45, 106, 79, 0.25)' : 'rgba(255,255,255,0.05)',
                          }}
                        >
                          <View style={{ flex: 1 }}>
                            <Text style={{ color: '#fff', fontWeight: isSelected ? '700' : '400', fontSize: 15 }} numberOfLines={1}>
                              {item.title}
                            </Text>
                          </View>
                          <Pressable
                            onPress={(e) => {
                              e.stopPropagation();
                              handlePlaySound(soundKey, item.uri);
                            }}
                            style={{ padding: 8 }}
                          >
                            <Icon name={isCurrentPlaying ? 'stop' : 'play'} size={18} color={isCurrentPlaying ? '#52b788' : undefined} />
                          </Pressable>
                        </Pressable>
                      );
                    })}
                  </>
                ) : null}
              </ScrollView>

              <View style={{ marginTop: 12 }}>
                <Button
                  title="Done"
                  onPress={() => {
                    handleStopPreview();
                    setPickerOpen(false);
                  }}
                />
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ medication

export function MedicationFormView({ existing }: FormProps) {
  const s = useServices();
  const group = existing && existing.length ? existing : undefined;
  const tz = deviceTimeZone();
  const [f, setF] = useState<MedicationForm>(() =>
    group
      ? medicationFromRows(group)
      : {
          name: '',
          instructions: '',
          times: ['08:00'],
          startDate: todayIn(Date.now(), tz),
          endDate: '',
          weekdays: [],
          timezone: tz,
          hideOnLockScreen: false,
          missedAfterMinutes: 120,
          snoozeMinutes: 10,
          enabled: true,
        },
  );
  const [newTime, setNewTime] = useState('');
  const { errors, submit, busy } = useSubmit<MedicationForm>(
    medicationSchema,
    async (v) => {
      if (group) {
        const groupId =
          typeof group[0].details.group_id === 'string'
            ? group[0].details.group_id
            : s!.clock.uuid();
        const plan = planMedicationEdit(group, v, groupId);
        for (const u of plan.update) await s!.reminders.update(u.id, u.patch);
        for (const c of plan.create) await s!.reminders.create(c);
        for (const id of plan.remove) await s!.reminders.remove(id);
      } else {
        for (const c of buildMedication(v, s!.clock.uuid())) await s!.reminders.create(c);
      }
    },
    group ? 'Saved' : 'Medication added',
  );
  const set = <K extends keyof MedicationForm>(k: K, v: MedicationForm[K]) =>
    setF((p) => ({ ...p, [k]: v }));
  return (
    <>
      <Card>
        <Field
          label="Medication name"
          value={f.name}
          onChangeText={(t) => set('name', t)}
          maxLength={200}
          error={errors.name}
        />
        <Field
          label="Your notes (optional)"
          value={f.instructions}
          onChangeText={(t) => set('instructions', t)}
          multiline
          error={errors.instructions}
        />
        <T muted small>
          LifeSync is a reminder and record-keeping tool. It does not give medical advice or suggest
          doses; it shows exactly what you type.
        </T>
      </Card>
      <Card>
        <H>Times</H>
        <Row>
          {f.times.map((t) => (
            <Chip
              key={t}
              label={`${t}  ✕`}
              selected
              onPress={() =>
                set(
                  'times',
                  f.times.filter((x) => x !== t),
                )
              }
            />
          ))}
        </Row>
        <Row>
          <PickTime
            label="Add time"
            value={newTime}
            onChange={(v) => {
              if (!f.times.includes(v)) set('times', [...f.times, v].sort());
              setNewTime('');
            }}
          />
        </Row>
        {errors.times ? (
          <T tone="danger" small>
            {errors.times}
          </T>
        ) : null}
        <T>Days (none selected = every day)</T>
        <Weekdays value={f.weekdays} onChange={(v) => set('weekdays', v)} error={errors.weekdays} />
        <Row>
          <PickDate label="Start" value={f.startDate} onChange={(v) => set('startDate', v)} />
          <PickDate label="End (optional)" value={f.endDate} onChange={(v) => set('endDate', v)} />
          {f.endDate ? (
            <Button small kind="secondary" title="No end" onPress={() => set('endDate', '')} />
          ) : null}
        </Row>
        {errors.startDate || errors.endDate ? (
          <T tone="danger" small>
            {errors.startDate ?? errors.endDate}
          </T>
        ) : null}
        <Zone value={f.timezone} onChange={(v) => set('timezone', v)} error={errors.timezone} />
      </Card>
      <Card>
        <H>Notifications and privacy</H>
        <Toggle
          label="Hide the name and notes on the lock screen"
          value={f.hideOnLockScreen}
          onChange={(v) => set('hideOnLockScreen', v)}
          hint="Notifications then say 'LifeSync reminder'. Open the app to see the details."
        />
        <T>Mark a dose as missed after</T>
        <Row>
          {MISSED_AFTER_CHOICES.map((m) => (
            <Chip
              key={m}
              label={`${m} min`}
              selected={f.missedAfterMinutes === m}
              onPress={() => set('missedAfterMinutes', m)}
            />
          ))}
        </Row>
        <T>Snooze for</T>
        <Row>
          {SNOOZE_CHOICES.map((m) => (
            <Chip
              key={m}
              label={`${m} min`}
              selected={f.snoozeMinutes === m}
              onPress={() => set('snoozeMinutes', m)}
            />
          ))}
        </Row>
        <Toggle
          label="Enabled"
          value={f.enabled}
          onChange={(v) => set('enabled', v)}
          hint="Disabling stops reminders but keeps the schedule and all history."
        />
        <T muted small>
          Dismissing a notification never records a dose. Only Taken, Skipped or Snooze do.
        </T>
      </Card>
      <SaveBar
        label={group ? 'Save changes' : 'Add medication'}
        busy={busy}
        disabled={!s}
        onSave={() => submit(f)}
      />
    </>
  );
}
