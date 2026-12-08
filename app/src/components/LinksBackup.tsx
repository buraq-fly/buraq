// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useRef, useState } from 'react';
import { ArchiveRestore, Download, ShieldCheck } from 'lucide-react';
import { PassphraseInput } from './PassphraseInput';

export const MAX_BACKUP_BYTES = 4_000_000;

export function restoreSummary(restored: number, existing: number, skipped: number): string {
  return `Restored ${restored}. Already saved ${existing}. Skipped ${skipped}.`;
}

type Mode = { name: 'closed' } | { name: 'backup' } | { name: 'restore'; file: File } | { name: 'done'; text: string };

/** The same backup controls for the browser and desktop saved-links lists. */
export function LinksBackup({
  desktop = false,
  hasItems,
  makeBackup,
  restoreBackup,
}: {
  desktop?: boolean;
  hasItems: boolean;
  makeBackup: (passphrase: string) => Promise<Blob>;
  restoreBackup: (file: File, passphrase: string) => Promise<string>;
}) {
  const [mode, setMode] = useState<Mode>({ name: 'closed' });
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const secondary = desktop ? 'd-secondary d-btn-sm' : 'plain';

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
      const file = await makeBackup(pass);
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = `buraq-links-${new Date().toISOString().slice(0, 10)}.buraq`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      reset({
        name: 'done',
        text: `Saved ${link.download}. Keep it, and its passphrase, somewhere private.`,
      });
    } catch {
      setError('The backup could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  async function restore(file: File) {
    setError('');
    setBusy(true);
    try {
      if (file.size > MAX_BACKUP_BYTES) throw new Error('This links backup is too large.');
      const text = await restoreBackup(file, pass);
      reset({ name: 'done', text });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The backup could not be opened.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={desktop ? 'd-card links-backup' : 'links-backup'} data-tour="links-backup">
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
            <button type="button" className={secondary} disabled={!hasItems} onClick={() => reset({ name: 'backup' })}>
              <Download size={15} />
              Back up
            </button>
            <button type="button" className={secondary} onClick={() => picker.current?.click()}>
              <ArchiveRestore size={15} />
              Restore
            </button>
          </div>
          <p className="links-backup-note">
            Back up your links to move them between Web, Desktop, and Android.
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
            <button className={desktop ? 'd-primary d-btn-sm' : 'primary'} disabled={busy}>
              {busy ? 'Working…' : mode.name === 'backup' ? 'Download backup' : 'Restore'}
            </button>
            <button type="button" className={secondary} onClick={() => reset()}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
