// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const local = {
  host: '127.0.0.1',
  port: 5173,
  strictPort: true,
  allowedHosts: ['app.buraq.localhost', 's.buraq.localhost', 'app.localhost', 's.localhost'],
};

// `--mode desktop` builds the desktop app's window (desktop.html) on its own, without the web
// app's encryption worker: on the desktop, Rust does that work.
export default defineConfig(({ mode }) =>
  mode === 'desktop'
    ? {
        plugins: [react()],
        clearScreen: false,
        server: { host: '127.0.0.1', port: 5174, strictPort: true },
        build: {
          outDir: 'dist-desktop',
          emptyOutDir: true,
          target: ['es2022', 'safari15'],
          rollupOptions: { input: 'desktop.html' },
        },
      }
    : { plugins: [react()], server: local, preview: local },
);
