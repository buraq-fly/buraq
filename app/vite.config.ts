// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const local = {
  host: '127.0.0.1',
  port: 5173,
  strictPort: true,
  allowedHosts: ['app.buraq.localhost', 's.buraq.localhost', 'app.localhost', 's.localhost'],
};

const swTemplatePath = resolve(__dirname, 'src/sw-template.js');

function collectFiles(root: string, current = root): string[] {
  const out: string[] = [];
  for (const name of readdirSync(current).sort()) {
    const full = join(current, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...collectFiles(root, full));
    else if (stat.isFile()) out.push(relative(root, full).split('\\').join('/'));
  }
  return out;
}

function shouldPrecache(rel: string): boolean {
  return (
    rel === 'index.html' ||
    rel === 'manifest.webmanifest' ||
    rel === 'lanternwing.svg' ||
    rel.startsWith('icons/') ||
    rel.startsWith('assets/') ||
    rel.startsWith('art/')
  );
}

/**
 * Generates a deterministic dist/sw.js whose cache version and precache list depend solely on the
 * sorted file names and exact bytes of the build output, preserving reproducible web releases.
 */
function buraqServiceWorker(): Plugin {
  let outDir = resolve(__dirname, 'dist');
  return {
    name: 'buraq-service-worker',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use('/sw.js', (_req, res) => {
        const body = readFileSync(swTemplatePath, 'utf8')
          .replace('__BURAQ_SW_HASH__', JSON.stringify('dev'))
          .replace('__BURAQ_PRECACHE__', '[]');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(body);
      });
    },
    closeBundle() {
      const files = collectFiles(outDir)
        .filter(shouldPrecache)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const hash = createHash('sha256');
      for (const rel of files) {
        hash.update(rel);
        hash.update('\0');
        hash.update(readFileSync(join(outDir, rel)));
      }
      const swHash = hash.digest('hex').slice(0, 16);
      const urls = files.map((rel) => (rel === 'index.html' ? '/' : '/' + rel));
      const body = readFileSync(swTemplatePath, 'utf8')
        .replace('__BURAQ_SW_HASH__', JSON.stringify(swHash))
        .replace('__BURAQ_PRECACHE__', JSON.stringify(urls));
      writeFileSync(join(outDir, 'sw.js'), body, 'utf8');
    },
  };
}

// `--mode desktop` builds the desktop app's window (desktop.html) on its own, without the web
// app's encryption worker or service worker: on the desktop, Rust does that work.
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
    : { plugins: [react(), buraqServiceWorker()], server: local, preview: local },
);
