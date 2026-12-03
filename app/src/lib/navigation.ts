// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState, type MouseEvent } from 'react';

export interface RouteState {
  identity?: string;
  returnToSend?: boolean;
  /** A terminal code already typed on the short page. Kept out of the address. */
  cliCode?: string;
}
export function navigate(path: string, state: RouteState = {}, replace = false) {
  if (replace) history.replaceState(state, '', path);
  else history.pushState(state, '', path);
  window.dispatchEvent(new Event('buraq:navigate'));
  window.scrollTo({ top: 0, behavior: 'instant' });
}
export function follow(e: MouseEvent<HTMLAnchorElement>, path: string, state: RouteState = {}) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(path, state);
}
function current() {
  return {
    path: location.pathname.replace(/\/$/, '') || '/',
    hash: location.hash,
    search: location.search,
    state: (history.state || {}) as RouteState,
  };
}
export function useRoute() {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const update = () => setRoute(current());
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    window.addEventListener('buraq:navigate', update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
      window.removeEventListener('buraq:navigate', update);
    };
  }, []);
  return route;
}
