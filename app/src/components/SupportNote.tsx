// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState } from 'react';
import { X } from 'lucide-react';
import { usePlans } from '../lib/plans';

const KEY = 'buraq.support';
const QUIET_DAYS = 60;

/** Counts finished uploads on this device. The note waits for the third. */
export function countSend() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    localStorage.setItem(KEY, JSON.stringify({ ...saved, sends: (Number(saved.sends) || 0) + 1 }));
  } catch {
    /* Storage is optional. */
  }
}

function due() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    return Number(saved.sends) >= 3 && Date.now() - (Number(saved.seen) || 0) > QUIET_DAYS * 864e5;
  } catch {
    return false;
  }
}

function quiet() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    localStorage.setItem(KEY, JSON.stringify({ ...saved, seen: Date.now() }));
  } catch {
    /* Storage is optional. */
  }
}

/** Shown once the job is done, never during it. Dismissing it silences it for two months. */
export function SupportNote({ onExplore }: { onExplore: () => void }) {
  const [open, setOpen] = useState(due);
  const chipIn = usePlans()?.catalog.support_url;
  if (!open) return null;
  const close = () => {
    quiet();
    setOpen(false);
  };
  return (
    <aside className="support-note" aria-label="Support Buraq">
      <p>
        <strong>Free, because members chip in.</strong> Pro pays for the servers behind every transfer.
      </p>
      <button
        type="button"
        className="plain"
        aria-haspopup="dialog"
        onClick={() => {
          close();
          onExplore();
        }}
      >
        See Pro
      </button>
      {chipIn && (
        <a className="plain" href={chipIn} target="_blank" rel="noopener noreferrer" onClick={quiet}>
          Chip in
        </a>
      )}
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={close}>
        <X size={16} aria-hidden="true" />
      </button>
    </aside>
  );
}
