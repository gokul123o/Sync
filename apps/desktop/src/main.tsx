import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import App from '~/App';
import '~/styles.css';

void invoke('log_from_js', { msg: 'main.tsx loaded' }).catch(() => {});

window.addEventListener('error', (e) => {
  void invoke('log_from_js', { msg: `WINDOW ERROR: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}` }).catch(() => {});
});

window.addEventListener('unhandledrejection', (e) => {
  void invoke('log_from_js', { msg: `UNHANDLED REJECTION: ${e.reason}` }).catch(() => {});
});

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
