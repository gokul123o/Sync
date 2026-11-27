import { create } from 'zustand';

export interface ToastAction {
  label: string;
  run: () => unknown;
}

interface UiState {
  /** Transient message shown by the root toast. `action` is e.g. "Undo". */
  toast: { id: number; text: string; tone: 'info' | 'error'; action?: ToastAction } | null;
  showToast: (text: string, tone?: 'info' | 'error', action?: ToastAction) => void;
  clearToast: () => void;
  online: boolean;
  setOnline: (online: boolean) => void;
}

let toastId = 0;

export const useUi = create<UiState>((set) => ({
  toast: null,
  showToast: (text, tone = 'info', action) => set({ toast: { id: ++toastId, text, tone, action } }),
  clearToast: () => set({ toast: null }),
  online: true,
  setOnline: (online) => set({ online }),
}));
