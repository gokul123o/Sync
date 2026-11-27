import type { Credentials, TokenStore } from './session';

/** In-memory TokenStore for tests and previews. Never used in the shipped app. */
export class MemoryTokenStore implements TokenStore {
  creds: Credentials | null = null;
  device: string | null = null;
  async getCredentials() {
    return this.creds;
  }
  async setCredentials(c: Credentials) {
    this.creds = c;
  }
  async clearCredentials() {
    this.creds = null;
  }
  async getDeviceId() {
    return this.device;
  }
  async setDeviceId(id: string | null) {
    this.device = id;
  }
}
