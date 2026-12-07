// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useRef, useState } from 'react';
import { ArchiveRestore, Download, ShieldCheck } from 'lucide-react';
import { PassphraseInput } from './PassphraseInput';
import { backupName, NotABackup, seal, unseal, WrongPassphrase, type Saved } from '../lib/backup';

type Mode = { name: 'closed' } | { name: 'backup' } | { name: 'restore'; file: File } | { name: 'done'; text: string };

/**
 * Back up this browser's active transfers to an encrypted file, or bring them back from one:
 * for a new computer, or a browser whose data was cleared.
 */
export function LinksBackup({
  items,
  account,
  onRestore,
}: {
  items: Saved[];
  /** Who is signed in here, if anyone. */
  account: string | null;
  onRestore: (items: Saved[]) => number;
}) {
  const [mode, setMode] = useState<Mode>({ name: 'closed' });
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  function reset(next: Mode = { name: 'closed' }) {
    setPass('');
    setAgain('');
    setError('');
    setMode(next);
  }

  async function backup() {
    setError('');
    if (pass.length < 8) return setError('Use a passphrase of at least 8 characters.');
    if (pass !== again) return setError('The two passphrases are different.');
    setBusy(true);
    try {
      const file = await seal(items, pass, account);
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = backupName();
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      reset({
        name: 'done',
        text: `Saved ${link.download}. Keep it, and its passphrase, somewhere private.`,
      });
    } catch {
      setError('The backup could not be made in this browser.');
    } finally {
      setBusy(false);
    }
  }

  async function restore(file: File) {
    setError('');
    setBusy(true);
    try {
      const backup = await unseal(file, pass);
      const saved = backup.links;
      const live = saved.filter((item) => item.expires > Date.now());
      const added = onRestore(live);
      const ended = saved.length - live.length;
      // Not a lock, since anyone with a link can use it anyway; just no surprises.
      const elsewhere =
        backup.account && backup.account.toLowerCase() !== account?.toLowerCase()
          ? ` These were made while signed in as ${backup.account}${account ? `; you are signed in as ${account} here` : ''}. They still work, and closing one uses its own token.`
          : '';
      reset({
        name: 'done',
        text:
          (added
            ? `Restored ${added} link${added === 1 ? '' : 's'}.`
            : 'Nothing new to restore: these links are already here.') +
          (ended ? ` ${ended} had ended and ${ended === 1 ? 'was' : 'were'} left out.` : '') +
          elsewhere,
      });
    } catch (e) {
      setError(e instanceof WrongPassphrase || e instanceof NotABackup ? e.message : 'The backup could not be opened.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="links-backup" data-tour="links-backup">
      <input
        ref={picker}
        type="file"
        accept=".buraq,application/json"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) reset({ name: 'restore', file });
        }}
      />
      {mode.name === 'closed' || mode.name === 'done' ? (
        <>
          {mode.name === 'done' && (
            <p className="links-backup-done" role="status">
              <ShieldCheck size={16} aria-hidden="true" />
              {mode.text}
            </p>
          )}
          <div className="links-backup-actions">
            <button type="button" className="plain" disabled={!items.length} onClick={() => reset({ name: 'backup' })}>
              <Download size={15} />
              Back up
            </button>
            <button type="button" className="plain" onClick={() => picker.current?.click()}>
              <ArchiveRestore size={15} />
              Restore
            </button>
          </div>
          <p className="links-backup-note">
            Moving to another computer, or clearing this browser? Back up these links to an encrypted file first.
          </p>
        </>
      ) : (
        <form
          className="links-backup-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (mode.name === 'backup') void backup();
            else void restore(mode.file);
          }}
        >
          <h3>{mode.name === 'backup' ? 'Back up your links' : `Restore ${mode.file.name}`}</h3>
          <p>
            {mode.name === 'backup'
              ? 'The file holds every link’s key. Choose a passphrase to lock it; without it the file is useless.'
              : 'Enter the passphrase you chose when you made this backup.'}
          </p>
          <label htmlFor="backup-pass">Passphrase</label>
          <PassphraseInput
            id="backup-pass"
            autoFocus
            required
            autoComplete={mode.name === 'backup' ? 'new-password' : 'current-password'}
            value={pass}
            onChange={(event) => setPass(event.target.value)}
          />
          {mode.name === 'backup' && (
            <>
              <label htmlFor="backup-again">The same passphrase again</label>
              <PassphraseInput
                id="backup-again"
                required
                autoComplete="new-password"
                value={again}
                onChange={(event) => setAgain(event.target.value)}
              />
            </>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="links-backup-actions">
            <button className="primary" disabled={busy}>
              {busy ? 'Working…' : mode.name === 'backup' ? 'Download backup' : 'Restore'}
            </button>
            <button type="button" className="plain" onClick={() => reset()}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
