import { zodResolver } from '@hookform/resolvers/zod';
import { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { Platform, Pressable, Switch, Text, View } from 'react-native';
import { useAction, useReminderDetail, useServices } from '@/hooks/data';
import {
  PRIORITIES,
  REPEAT_KINDS,
  WEEKDAY_LABELS,
  alignStartDate,
  defaultFormValues,
  diffPatch,
  formSchema,
  fromRow,
  toPayload,
  type ReminderFormValues,
  type ReminderPayload,
} from '@/domain/reminderForm';
import { deviceTimeZone, pad } from '@/domain/time';
import {
  Banner,
  Button,
  Card,
  Chip,
  Field,
  H,
  Icon,
  Loading,
  Row,
  Screen,
  T,
} from '@/ui/components';
import { usePalette } from '@/ui/theme';

const REPEAT_LABEL: Record<string, string> = {
  none: 'Does not repeat',
  daily: 'Daily',
  weekdays: 'Every weekday',
  weekly: 'Weekly',
  monthly: 'Monthly',
  yearly: 'Yearly',
  custom: 'Custom rule',
};

/** Wall-clock <-> Date for the native picker (the picker works in device-local fields only). */
function toPickerDate(date: string, time: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  return new Date(y, m - 1, d, h, mi, 0, 0);
}

function DateTimeButtons({
  date,
  time,
  allDay,
  onChange,
}: {
  date: string;
  time: string;
  allDay: boolean;
  onChange: (date: string, time: string) => void;
}) {
  const open = (mode: 'date' | 'time') => {
    if (Platform.OS !== 'android') return;
    DateTimePickerAndroid.open({
      value: toPickerDate(date, time),
      mode,
      is24Hour: true,
      onChange: (_e, picked) => {
        if (!picked) return;
        onChange(
          `${picked.getFullYear()}-${pad(picked.getMonth() + 1)}-${pad(picked.getDate())}`,
          `${pad(picked.getHours())}:${pad(picked.getMinutes())}`,
        );
      },
    });
  };
  return (
    <Row>
      <Button
        kind="secondary"
        title={`Date: ${date}`}
        onPress={() => open('date')}
        accessibilityLabel={`Change date, currently ${date}`}
      />
      {!allDay ? (
        <Button
          kind="secondary"
          title={`Time: ${time}`}
          onPress={() => open('time')}
          accessibilityLabel={`Change time, currently ${time}`}
        />
      ) : null}
    </Row>
  );
}

/** Collapsible section header: label on the left, current value and a chevron on the right. */
function Disclosure({
  title,
  summary,
  open,
  onToggle,
}: {
  title: string;
  summary: string;
  open: boolean;
  onToggle: () => void;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}: ${summary}`}
      accessibilityState={{ expanded: open }}
      onPress={onToggle}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 }}
    >
      <View style={{ flex: 1 }}>
        <H>{title}</H>
        <Text numberOfLines={1} style={{ color: p.muted, fontSize: 13 }}>
          {summary}
        </Text>
      </View>
      <View style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}>
        <Icon name="next" size={20} color={p.muted} />
      </View>
    </Pressable>
  );
}

export default function EditReminder() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  const services = useServices();
  const detail = useReminderDetail(id ? String(id) : '');
  const editing = !!id;
  const [showMore, setShowMore] = useState(false);
  const [showRepeat, setShowRepeat] = useState(false);

  const {
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<ReminderFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: defaultFormValues(),
  });

  const existing = detail.data?.row;
  useEffect(() => {
    if (existing) reset(fromRow(existing));
  }, [existing, reset]);

  const v = watch();
  const save = useAction(
    async (values: ReminderFormValues) => {
      const exdates = existing?.recurrence?.exdates ?? [];
      const payload = toPayload(values, exdates);
      if (!editing) {
        await services!.reminders.create(payload);
      } else if (existing) {
        const before: ReminderPayload = {
          title: existing.title,
          description: existing.description,
          category: existing.category,
          due_at: existing.due_at,
          timezone: existing.timezone,
          all_day: existing.all_day,
          priority: existing.priority,
          recurrence: existing.recurrence,
        };
        const patch = diffPatch(before, payload);
        if (Object.keys(patch).length === 0) {
          router.back();
          return;
        }
        await services!.reminders.update(existing.id, patch);
      }
      router.back();
    },
    editing ? 'Saved' : 'Reminder created',
  );

  if (editing && detail.isLoading)
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  if (editing && !existing)
    return (
      <Screen>
        <Banner
          tone="danger"
          text="This reminder no longer exists."
          action={{ label: 'Back', onPress: () => router.back() }}
        />
      </Screen>
    );

  const isSeries = !!existing?.recurrence;
  const aligned = alignStartDate(v);
  const shifted = (v.repeat === 'weekly' || v.repeat === 'weekdays') && aligned !== v.date;

  const hasMore =
    !!v.description || !!v.category || v.priority !== 1 || v.timezone !== deviceTimeZone();
  const moreOpen = showMore || !!errors.description || !!errors.category || !!errors.timezone;
  const repeatOpen = showRepeat || !!errors.custom || !!errors.interval || !!errors.weekdays;

  return (
    <Screen>
      <Stack.Screen options={{ title: editing ? 'Edit reminder' : 'New reminder' }} />
      {isSeries ? (
        <Banner
          tone="info"
          text="You are editing the whole series. To change just one occurrence, open it from the reminder's occurrence list."
        />
      ) : null}

      <Controller
        control={control}
        name="title"
        render={({ field }) => (
          <Field
            label="Title"
            value={field.value}
            onChangeText={field.onChange}
            maxLength={200}
            placeholder="What do you need to remember?"
            error={errors.title?.message}
          />
        )}
      />

      <Card>
        <H>When</H>
        <View
          style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <T>All day</T>
          <Switch
            accessibilityLabel="All day"
            value={v.allDay}
            onValueChange={(x) => setValue('allDay', x)}
          />
        </View>
        <DateTimeButtons
          date={v.date}
          time={v.time}
          allDay={v.allDay}
          onChange={(d, t) => {
            setValue('date', d, { shouldValidate: true });
            setValue('time', t);
          }}
        />
        {errors.date?.message ? (
          <T tone="danger" small>
            {errors.date.message}
          </T>
        ) : null}
      </Card>

      <Card>
        <Disclosure
          title="Repeat"
          summary={REPEAT_LABEL[v.repeat]}
          open={repeatOpen}
          onToggle={() => setShowRepeat(!repeatOpen)}
        />
        {repeatOpen ? (
          <>
            <Row>
              {REPEAT_KINDS.map((k) => (
                <Chip
                  key={k}
                  label={REPEAT_LABEL[k]}
                  selected={v.repeat === k}
                  onPress={() => setValue('repeat', k, { shouldValidate: true })}
                />
              ))}
            </Row>
            {v.repeat !== 'none' && v.repeat !== 'custom' && v.repeat !== 'weekdays' ? (
              <Controller
                control={control}
                name="interval"
                render={({ field }) => (
                  <Field
                    label={`Every N ${v.repeat === 'daily' ? 'days' : v.repeat === 'weekly' ? 'weeks' : v.repeat === 'monthly' ? 'months' : 'years'}`}
                    value={String(field.value)}
                    keyboardType="number-pad"
                    onChangeText={(t) => field.onChange(Number(t.replace(/\D/g, '')) || 1)}
                    error={errors.interval?.message}
                  />
                )}
              />
            ) : null}
            {v.repeat === 'weekly' ? (
              <>
                <Row>
                  {WEEKDAY_LABELS.map((label, i) => (
                    <Chip
                      key={label}
                      label={label}
                      selected={v.weekdays.includes(i)}
                      onPress={() =>
                        setValue(
                          'weekdays',
                          v.weekdays.includes(i)
                            ? v.weekdays.filter((d) => d !== i)
                            : [...v.weekdays, i],
                          { shouldValidate: true },
                        )
                      }
                    />
                  ))}
                </Row>
                {errors.weekdays?.message ? (
                  <T tone="danger" small>
                    {errors.weekdays.message}
                  </T>
                ) : null}
              </>
            ) : null}
            {shifted ? (
              <T small tone="warn">
                The first occurrence moves to {aligned} (the first selected weekday).
              </T>
            ) : null}
            {v.repeat === 'custom' ? (
              <Controller
                control={control}
                name="custom"
                render={({ field }) => (
                  <Field
                    label="RRULE"
                    value={field.value}
                    onChangeText={field.onChange}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    placeholder="FREQ=MONTHLY;BYDAY=2TU"
                    error={errors.custom?.message}
                  />
                )}
              />
            ) : null}
            {v.repeat !== 'none' && v.repeat !== 'custom' ? (
              <>
                <T>Ends</T>
                <Row>
                  <Chip
                    label="Never"
                    selected={v.end === 'never'}
                    onPress={() => setValue('end', 'never')}
                  />
                  <Chip
                    label="On a date"
                    selected={v.end === 'until'}
                    onPress={() => setValue('end', 'until')}
                  />
                  <Chip
                    label="After N times"
                    selected={v.end === 'count'}
                    onPress={() => setValue('end', 'count')}
                  />
                </Row>
                {v.end === 'until' ? (
                  <>
                    <DateTimeButtons
                      date={v.until}
                      time="00:00"
                      allDay
                      onChange={(d) => setValue('until', d, { shouldValidate: true })}
                    />
                    {errors.until?.message ? (
                      <T tone="danger" small>
                        {errors.until.message}
                      </T>
                    ) : null}
                  </>
                ) : null}
                {v.end === 'count' ? (
                  <Controller
                    control={control}
                    name="count"
                    render={({ field }) => (
                      <Field
                        label="Number of occurrences"
                        value={String(field.value)}
                        keyboardType="number-pad"
                        onChangeText={(t) => field.onChange(Number(t.replace(/\D/g, '')) || 1)}
                        error={errors.count?.message}
                      />
                    )}
                  />
                ) : null}
              </>
            ) : null}
            {v.repeat !== 'none' ? (
              <T muted small>
                The server calculates every occurrence, including month ends and daylight-saving
                changes.
              </T>
            ) : null}
          </>
        ) : null}
      </Card>

      <Card>
        <Disclosure
          title="More options"
          summary={hasMore ? 'Notes, category, priority, time zone' : 'Notes, category, priority'}
          open={moreOpen}
          onToggle={() => setShowMore(!moreOpen)}
        />
        {moreOpen ? (
          <>
            <Controller
              control={control}
              name="description"
              render={({ field }) => (
                <Field
                  label="Notes (optional)"
                  value={field.value}
                  onChangeText={field.onChange}
                  multiline
                  error={errors.description?.message}
                />
              )}
            />
            <Controller
              control={control}
              name="category"
              render={({ field }) => (
                <Field
                  label="Category (optional)"
                  value={field.value}
                  onChangeText={field.onChange}
                  maxLength={50}
                  error={errors.category?.message}
                />
              )}
            />
            <T bold>Priority</T>
            <Row>
              {PRIORITIES.map((pr) => (
                <Chip
                  key={pr.value}
                  label={pr.label}
                  selected={v.priority === pr.value}
                  onPress={() => setValue('priority', pr.value)}
                />
              ))}
            </Row>
            <Controller
              control={control}
              name="timezone"
              render={({ field }) => (
                <Field
                  label="Time zone"
                  value={field.value}
                  onChangeText={field.onChange}
                  autoCapitalize="none"
                  autoCorrect={false}
                  error={errors.timezone?.message}
                />
              )}
            />
            <Button
              small
              kind="secondary"
              title="Use this device's zone"
              onPress={() => setValue('timezone', deviceTimeZone(), { shouldValidate: true })}
            />
            <T muted small>
              The reminder fires at this wall-clock time in this zone, including across
              daylight-saving changes.
            </T>
          </>
        ) : null}
      </Card>

      <Button
        title={editing ? 'Save changes' : 'Create reminder'}
        onPress={handleSubmit((vals) => void save.run(vals))}
        loading={isSubmitting || save.busy}
        disabled={!services}
      />
      {!services ? (
        <T muted small>
          Waiting for the app to finish starting. This takes a moment.
        </T>
      ) : null}
      <Button title="Cancel" kind="ghost" onPress={() => router.back()} />
    </Screen>
  );
}
