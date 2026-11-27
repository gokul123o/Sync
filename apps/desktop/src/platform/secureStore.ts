import type { Credentials, TokenStore } from '@/auth/session';
import type { Invoke } from './tauriDb';

/**
 * Credentials live in the Windows Credential Manager (Rust `secret_*` commands, fixed allow-list of
 * entry names). Nothing secret is written to SQLite, localStorage or logs.
 */
export class CredentialManagerStore implements TokenStore {
  constructor(private call: Invoke) {}

  private get(name: string) {
    return this.call<string | null>('secret_get', { name });
  }
  private set(name: string, value: string) {
    return this.call<void>('secret_set', { name, value });
  }
  private del(name: string) {
    return this.call<void>('secret_delete', { name });
  }

  async getCredentials(): Promise<Credentials | null> {
    const [access, refresh, user] = await Promise.all([this.get('access'), this.get('refresh'), this.get('user')]);
    if (!access || !refresh || !user) return null;
    try {
      const u = JSON.parse(user) as { userId: string; email: string };
      return { access, refresh, userId: u.userId, email: u.email };
    } catch {
      return null;
    }
  }

  async setCredentials(c: Credentials): Promise<void> {
    await this.set('access', c.access);
    await this.set('refresh', c.refresh);
    await this.set('user', JSON.stringify({ userId: c.userId, email: c.email }));
  }

  async clearCredentials(): Promise<void> {
    await Promise.all([this.del('access'), this.del('refresh'), this.del('user')]);
  }

  getDeviceId(): Promise<string | null> {
    return this.get('device');
  }

  async setDeviceId(id: string | null): Promise<void> {
    if (id) await this.set('device', id);
    else await this.del('device');
  }
}
