import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';

// The platform-neutral sync core (API client, session, outbox, sync engine, repository, planner,
// reconciler, domain logic) is shared with the Android app and lives in ../mobile/src.
// Those files import it as "@/..."; desktop-only code uses "~/...".
const shared = path.resolve(__dirname, '../mobile/src');

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, 'VITE_');
  const apiUrl = env.VITE_API_URL ?? '';
  return {
    plugins: [react()],
    clearScreen: false,
    resolve: {
      alias: [
        { find: /^@\//, replacement: `${shared}/` },
        { find: /^~\//, replacement: `${path.resolve(__dirname, 'src')}/` },
      ],
      // Shared files live outside this package: make sure they use THIS package's dependencies.
      dedupe: ['zod'],
    },
    // The shared config reads process.env.EXPO_PUBLIC_API_URL; map it to the desktop variable.
    define: {
      'process.env.EXPO_PUBLIC_API_URL': JSON.stringify(apiUrl),
    },
    server: {
      port: 1420,
      strictPort: true,
      fs: { allow: [__dirname, shared] },
      // Rust build output is locked while compiling; never watch it.
      watch: { ignored: ['**/src-tauri/**'] },
    },
    build: { target: 'es2022', sourcemap: false },
  };
});
