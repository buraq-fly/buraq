// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// A short, dismissible strip at the top of the window asking people who don't pay to help cover
// the service's running costs. The address comes from the server's plan list, so a server that
// publishes none shows nothing.
import { useState, type MouseEvent } from 'react';
import { HeartHandshake, X } from 'lucide-react';
import { usePlans } from '../lib/plans';
import '../styles/support-banner.css';

const KEY = 'buraq.support.banner';
/** After a dismissal the strip stays away this long. */
const QUIET_DAYS = 30;

function quiet() {
  try {
    const at = Number(localStorage.getItem(KEY));
    return at > 0 && Date.now() - at < QUIET_DAYS * 86_400_000;
  } catch {
    return false;
  }
}

export function SupportBanner({ paying, open }: {
  /** Already paying: nothing to ask. */
  paying: boolean;
  /** Opens the address outside the window, where a plain link can't (the desktop app). */
  open?: (url: string) => void;
}) {
  const url = usePlans()?.catalog.support_url;
  const [hidden, setHidden] = useState(quiet);
  const [closing, setClosing] = useState(false);
  if (!url || paying || hidden) return null;

  function dismiss() {
    try {
      localStorage.setItem(KEY, String(Date.now()));
    } catch {
      /* Hidden for this visit only. */
    }
    setClosing(true);
  }
  const follow = open
    ? (event: MouseEvent) => {
        event.preventDefault();
        open(url);
      }
    : undefined;

  return (
    <aside
      className="support-banner"
      data-closing={closing || undefined}
      aria-label="Support Buraq"
      onAnimationEnd={(event) => {
        if (closing && event.target === event.currentTarget) setHidden(true);
      }}
    >
      <div className="support-banner-in">
        <HeartHandshake size={16} aria-hidden="true" className="support-banner-mark" />
        <p>
          <span className="support-banner-long">Buraq stays free for everyone because people help pay for the servers.</span>
          <span className="support-banner-short">Help keep Buraq free.</span>{' '}
          <a href={url} target="_blank" rel="noopener" onClick={follow}>
            Chip in
          </a>
        </p>
        <button type="button" className="support-banner-close" aria-label="Dismiss for now" onClick={dismiss}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
