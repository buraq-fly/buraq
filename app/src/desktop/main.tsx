// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/rethink-sans/wght.css';
import '@fontsource/baskervville/latin-400-italic.css';
import '../styles/tokens.css';
import './desktop.css';
import { DesktopApp } from './DesktopApp';
import { desktop } from './api';
import { setPlanSource } from '../lib/plans';
import { createQueryClient, followWindowFocus } from '../lib/query/client';
import { QueryProvider } from '../lib/query/Provider';

// Plans come through the native side, like every other request from this window.
setPlanSource(() => desktop.plans());

const queryClient = createQueryClient({ desktop: true });
followWindowFocus();

if (navigator.platform.startsWith('Mac')) {
  document.documentElement.classList.add('macos');
}

// Follow the system's light or dark live, unless the person picked a theme explicitly.
const scheme = matchMedia('(prefers-color-scheme: dark)');
scheme.addEventListener('change', () => {
  try {
    const saved = localStorage.getItem('buraq.theme');
    if (saved === 'dark' || saved === 'light') return;
  } catch {
    /* Fall back to following the system. */
  }
  document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light';
});

// A desktop app has no use for the browser's own menu or text selection outside fields.
document.addEventListener('contextmenu', (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest('input, textarea, [data-selectable]')) event.preventDefault();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryProvider client={queryClient}>
      <DesktopApp />
    </QueryProvider>
  </StrictMode>,
);
