// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from './lib/query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/rethink-sans/wght.css';
import '@fontsource/baskervville/latin-400-italic.css';
import './styles/tokens.css';
import './styles/app.css';
import { App } from './App';
import { receiveOrigin, receiving, senderOrigin } from './lib/origins';
import { initPwa } from './lib/pwa';

const canonicalOrigin = receiving || location.pathname.startsWith('/t/') ? receiveOrigin : senderOrigin;
if (location.origin !== canonicalOrigin) {
  location.replace(canonicalOrigin + location.pathname + location.search + location.hash);
} else {
  initPwa();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={createQueryClient()}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
