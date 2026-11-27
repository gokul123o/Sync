// Global jest setup: deterministic-enough randomUUID without native modules.
jest.mock('expo-crypto', () => ({ randomUUID: () => globalThis.crypto.randomUUID() }));
