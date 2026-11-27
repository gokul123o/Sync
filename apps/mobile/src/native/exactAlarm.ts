import { requireOptionalNativeModule } from 'expo';

/**
 * Thin wrapper over the local Android module in modules/exact-alarm. Every call degrades to a safe
 * value when the module is absent (Expo Go, tests, iOS, desktop), so callers never need to check the platform.
 */
interface ExactAlarmNative {
  canScheduleExactAlarms(): boolean;
  openExactAlarmSettings(): boolean;
  isIgnoringBatteryOptimizations(): boolean;
  openBatterySettings(): boolean;
  getSystemAlarmSounds(): Array<{ title: string; uri: string }>;
  playAlarmSound(uriString: string): boolean;
  stopAlarmSound(): boolean;
}

const native = requireOptionalNativeModule<ExactAlarmNative>('ExactAlarm');

export const exactAlarm = {
  /** false when unknown. */
  isAvailable: native !== null,
  canScheduleExactAlarms: (): boolean | null => (native ? native.canScheduleExactAlarms() : null),
  openExactAlarmSettings: (): boolean => (native ? native.openExactAlarmSettings() : false),
  isIgnoringBatteryOptimizations: (): boolean | null =>
    native ? native.isIgnoringBatteryOptimizations() : null,
  openBatterySettings: (): boolean => (native ? native.openBatterySettings() : false),
  getSystemAlarmSounds: (): Array<{ title: string; uri: string }> =>
    native ? native.getSystemAlarmSounds() : [],
  playAlarmSound: (uriString: string): boolean => (native ? native.playAlarmSound(uriString) : false),
  stopAlarmSound: (): boolean => (native ? native.stopAlarmSound() : false),
};
