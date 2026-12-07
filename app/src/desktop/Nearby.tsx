// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState } from 'react';
import { Check, Copy, Wifi } from 'lucide-react';
import { desktop } from './api';

/** Where a ticket stands with people on the same network. */
export interface NearbyState {
  job: number;
  code: string | null;
  receiving: number;
  received: number;
}

function devices(n: number): string {
  return n === 1 ? '1 device' : `${n} devices`;
}

/** Who is receiving nearby, in a few words. */
export function nearbyStatus(state: Pick<NearbyState, 'receiving' | 'received'>): string | null {
  if (state.receiving > 0) return `Receiving on ${devices(state.receiving)} nearby`;
  if (state.received > 0) return `Received on ${devices(state.received)} nearby`;
  return null;
}

/** The six words, set apart so they can be read out. */
function Words({ code }: { code: string }) {
  const words = code.split('-');
  return (
    <span className="nearby-words" data-selectable aria-label={words.join(' ')}>
      {words.map((word, i) => (
        <span key={i}>{word}</span>
      ))}
    </span>
  );
}

/**
 * The nearby code under a link: for someone on the same network, who can type it into their
 * Buraq instead of opening the link. `only` is the code without a link, when nothing uploads.
 */
export function NearbyCode({ state, only, offline }: { state: NearbyState; only?: boolean; offline?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2200);
    return () => clearTimeout(timer);
  }, [copied]);
  const status = nearbyStatus(state);
  return (
    <div className={'nearby-code' + (only ? ' is-only' : '')} data-tour="nearby-code" role="group" aria-label="Nearby code">
      <div className="nearby-code-head">
        <span className="nearby-pill">
          <Wifi size={13} aria-hidden="true" />
          Nearby code
        </span>
        <span className="nearby-code-status" role="status">
          {status ?? (state.code ? (only ? 'Waiting for someone on this network' : '') : 'Making a code…')}
        </span>
      </div>
      {state.code ? (
        <div className="nearby-code-row">
          <Words code={state.code} />
          <button
            type="button"
            className="d-share-qr"
            aria-label="Copy the nearby code"
            title={copied ? 'Copied' : 'Copy the code'}
            onClick={() => void desktop.copy(state.code!).then(() => setCopied(true))}
          >
            {copied ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />}
          </button>
        </div>
      ) : (
        <div className="nearby-code-row" aria-hidden="true">
          <span className="nearby-words is-pending">
            {Array.from({ length: 6 }, (_, i) => (
              <span key={i} />
            ))}
          </span>
        </div>
      )}
      <p className="nearby-code-sub">
        {offline
          ? 'You’re offline. Someone on this network can still receive it with these words, in Buraq on their computer.'
          : only
            ? 'They type these words into Buraq on a computer on this network. Nothing is uploaded, so there’s no size limit.'
            : 'For someone on this Wi-Fi: they type it into Buraq instead of opening the link. Faster, and works without internet.'}{' '}
        Works while this stays open.
      </p>
    </div>
  );
}

/** Marks a transfer that skipped the internet. */
export function NearbyLine({ text }: { text: string }) {
  return (
    <p className="nearby-line">
      <span
        className="nearby-pill"
        title="It skipped the internet: this came straight from the other computer on your network."
      >
        <Wifi size={13} aria-hidden="true" />
        Nearby
      </span>
      <span>{text}</span>
    </p>
  );
}
