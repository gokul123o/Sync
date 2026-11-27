import { useSyncExternalStore } from 'react';
import type { RealtimeState } from '~/realtime';

interface UiState {
  toast: { id: number; text: string; tone: 'info' | 'error'; action?: { label: string; run: () => unknown } } | null;
  online: boolean;
  realtime: RealtimeState;
}

let state: UiState = { toast: null, online: true, realtime: 'stopped' };
const listeners = new Set<() => void>();
let toastId = 0;

function set(patch: Partial<UiState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export const ui = {
  get: () => state,
  showToast: (text: string, tone: 'info' | 'error' = 'info', action?: { label: string; run: () => unknown }) =>
    set({ toast: { id: ++toastId, text, tone, action } }),
  clearToast: () => set({ toast: null }),
  setOnline: (online: boolean) => set({ online }),
  setRealtime: (realtime: RealtimeState) => set({ realtime }),
};

export function useUi<T>(selector: (s: UiState) => T): T {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => selector(state),
  );
}
