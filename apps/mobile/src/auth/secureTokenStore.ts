import * as SecureStore from 'expo-secure-store';
import type { Credentials, TokenStore } from './session';

const KEY_ACCESS = 'lifesync.access';
const KEY_REFRESH = 'lifesync.refresh';
const KEY_USER = 'lifesync.user'; // {"userId","email"}: not secret but kept beside the tokens
const KEY_DEVICE = 'lifesync.device';

/** Credentials are stored with expo-secure-store (Android Keystore-backed encrypted preferences). */
export class SecureTokenStore implements TokenStore {
  async getCredentials(): Promise<Credentials | null> {
    const [access, refresh, user] = await Promise.all([
      SecureStore.getItemAsync(KEY_ACCESS),
      SecureStore.getItemAsync(KEY_REFRESH),
      SecureStore.getItemAsync(KEY_USER),
    ]);
    if (!access || !refresh || !user) return null;
    try {
      const u = JSON.parse(user) as { userId: string; email: string };
      return { access, refresh, userId: u.userId, email: u.email };
    } catch {
      return null;
    }
  }

  async setCredentials(c: Credentials): Promise<void> {
    await SecureStore.setItemAsync(KEY_ACCESS, c.access);
    await SecureStore.setItemAsync(KEY_REFRESH, c.refresh);
    await SecureStore.setItemAsync(KEY_USER, JSON.stringify({ userId: c.userId, email: c.email }));
  }

  async clearCredentials(): Promise<void> {
    await Promise.all([
      SecureStore.deleteItemAsync(KEY_ACCESS),
      SecureStore.deleteItemAsync(KEY_REFRESH),
      SecureStore.deleteItemAsync(KEY_USER),
    ]);
  }

  getDeviceId(): Promise<string | null> {
    return SecureStore.getItemAsync(KEY_DEVICE);
  }

  async setDeviceId(id: string | null): Promise<void> {
    if (id) await SecureStore.setItemAsync(KEY_DEVICE, id);
    else await SecureStore.deleteItemAsync(KEY_DEVICE);
  }
}
