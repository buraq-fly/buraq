// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useMutation } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link2Off } from 'lucide-react';
import { limitNotice } from '../lib/limit-notice';
import { burn, type Ticket } from '../lib/transfers';

export function CloseLinkDialog({ transfer, unfinished = false, close = () => burn(transfer), onDismiss, onClosed }: {
  transfer: Ticket & { name: string };
  /** The upload behind the link never finished, so closing also gives up on resuming it. */
  unfinished?: boolean;
  close?: () => Promise<unknown>;
  onDismiss: () => void;
  onClosed: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const keepLink = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const closing = useRef(false);
  const closeLink = useMutation({ mutationFn: close });
  const pending = closeLink.isPending;
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    keepLink.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (error) confirmButton.current?.focus();
  }, [error]);

  async function confirm() {
    if (closing.current) return;
    closing.current = true;
    setError('');
    try {
      await closeLink.mutateAsync();
      dialog.current?.close();
      onClosed();
    } catch (e) {
      const notice = limitNotice(e, 'manage');
      setError(notice?.detail ?? (e instanceof Error ? e.message : 'Try again in a moment.'));
      closing.current = false;
    }
  }

  return createPortal(
    <dialog
      className="app-dialog close-link-dialog"
      ref={dialog}
      closedby={pending ? 'none' : undefined}
      aria-labelledby="close-link-title"
      aria-describedby="close-link-name close-link-detail"
      onClick={(event) => {
        if (!pending && event.target === dialog.current) dialog.current?.close();
      }}
      onClose={onDismiss}
      onCancel={(event) => {
        if (closing.current) event.preventDefault();
      }}
    >
      <span className="dialog-symbol is-error" aria-hidden="true"><Link2Off size={20} /></span>
      <h2 id="close-link-title">{unfinished ? 'Give up on this upload?' : 'Close this link?'}</h2>
      <p className="close-link-name" id="close-link-name">{transfer.name}</p>
      <p id="close-link-detail">
        {unfinished
          ? 'Its link stops working and what was already uploaded is deleted. You can’t resume it afterwards.'
          : 'Recipients will lose access and any downloads in progress will stop.'}
      </p>
      {error && <p className="error" role="alert">Couldn’t close this link. {error}</p>}
      <div className="close-link-actions">
        <button className="plain" ref={keepLink} disabled={pending} onClick={() => dialog.current?.close()}>
          {unfinished ? 'Keep it' : 'Keep link'}
        </button>
        <button
          className="primary close-link-confirm"
          ref={confirmButton}
          disabled={pending}
          onClick={() => void confirm()}
        >
          {pending ? 'Closing link…' : 'Close link'}
        </button>
      </div>
      <span className="visually-hidden" role="status">{pending ? 'Closing link…' : ''}</span>
    </dialog>,
    document.body,
  );
}
