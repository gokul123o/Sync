import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { getServices } from '@/services';

export const BACKGROUND_TASK = 'lifesync-background-sync';

/**
 * Periodic WorkManager job (Android minimum interval is 15 minutes; the OS decides the real cadence).
 * It pushes pending operations, pulls changes and reconciles notifications, which also slides the
 * scheduling horizon forward. It is a safety net, NOT what makes reminders fire: scheduled
 * notifications are owned by the OS alarm service and do not need this app to be running.
 *
 * defineTask must run at module load (top level) so it is registered when the headless JS context starts.
 */
TaskManager.defineTask(BACKGROUND_TASK, async () => {
  try {
    const s = await getServices();
    if (!(await s.session.isSignedIn())) return BackgroundTask.BackgroundTaskResult.Success;
    await s.syncNow('background');
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

export async function registerBackgroundSync(): Promise<void> {
  try {
    if (await TaskManager.isTaskRegisteredAsync(BACKGROUND_TASK)) return;
    await BackgroundTask.registerTaskAsync(BACKGROUND_TASK, { minimumInterval: 12 * 60 });
  } catch (e) {
    console.warn('Background sync could not be registered', e);
  }
}
