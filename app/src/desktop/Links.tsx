// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Check,
  Clock3,
  Copy,
  Download,
  File as FileIcon,
  KeyRound,
  Link2Off,
  LockKeyhole,
  Mail,
  Play,
  QrCode,
  RotateCw,
  Shield,
} from 'lucide-react';
import { LinksBackup, restoreSummary } from '../components/LinksBackup';
import { PassphraseInput } from '../components/PassphraseInput';
import { QrDialog } from '../components/QrDialog';
import { ViewLoading } from '../components/ViewLoading';
import { useGuideCue } from '../components/Guide';
import { linksLockCue } from '../components/guide-cues';
import { desktop, on, problem, size, type LinkRow, type Problem } from './api';
import { ProblemNote } from './SendPane';
import { changeSavedLinksAccess, desktopLinks } from './queries';
import { downloadsLeft, isUnlimited } from '../lib/downloads';
import { mailHint, mailHref } from '../lib/mail';

function rowExhausted(row: LinkRow): boolean {
  if (row.exhausted || row.state === 'exhausted') return true;
  if (
    (row.state === 'active' || row.state === 'recovered_managed') &&
    row.downloads !== null &&
    row.maxDownloads !== null &&
    !isUnlimited(row.maxDownloads)
  ) {
    return row.downloads >= row.maxDownloads;
  }
  return false;
}

/** The desktop app's saved links, shown as a full workspace view. */
export function LinksPane({ onChanged }: { onChanged: () => void }) {
  const client = useQueryClient();
  const { data: list, dataUpdatedAt, error: loadError, isFetching: loading, refetch } = useQuery(desktopLinks);
  const mounted = useRef(true);
  const load = useCallback(async () => {
    await client.cancelQueries({ queryKey: desktopLinks.queryKey });
    if (mounted.current) await refetch();
  }, [client, refetch]);
  const closeLink = useMutation({ mutationFn: desktop.closeLink });
  const resume = useMutation({ mutationFn: desktop.resumeUpload });
  const [closing, setClosing] = useState<string | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [qrId, setQrId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [actionIssue, setIssue] = useState<Problem | null>(null);
  const issue = actionIssue ?? (loadError ? problem(loadError) : null);
  const [passAction, setPassAction] = useState<'enable' | 'disable' | 'unlock' | null>(null);
  const [pass, setPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const passBusy = useRef(false);
  const [saving, setSaving] = useState(false);
  const rows = list?.rows;
  const qrRow = qrId ? rows?.find((r) => r.id === qrId) ?? null : null;

  useEffect(() => {
    if (!dataUpdatedAt) return;
    setNowTick(Date.now());
    onChanged();
  }, [dataUpdatedAt, onChanged]);

  useEffect(() => {
    mounted.current = true;
    const refresh = () => void refetch({ cancelRefetch: false });
    const subscription = on.linksChanged(refresh);
    const closedSub = on.linkClosed((id) => {
      setQrId((cur) => cur === id ? null : cur);
      void load();
    });
    const tick = setInterval(() => setNowTick(Date.now()), 15_000);
    window.addEventListener('focus', refresh);
    return () => {
      mounted.current = false;
      clearInterval(tick);
      void client.cancelQueries({ queryKey: desktopLinks.queryKey });
      client.setQueryData(desktopLinks.queryKey, (current) => current?.protected ? {
        ...current, locked: true, rows: current.rows.map((row) => ({ ...row, link: null })),
      } : current);
      void changeSavedLinksAccess(desktop.hideSavedLinks).catch(() => {});
      void subscription.then((stop) => stop()).catch(() => {});
      void closedSub.then((stop) => stop()).catch(() => {});
      window.removeEventListener('focus', refresh);
    };
  }, [client, load, refetch]);

  useEffect(() => {
    if (!qrId) return;
    if (
      list?.locked ||
      !qrRow ||
      !qrRow.link ||
      qrRow.state === 'closing' ||
      rowExhausted(qrRow) ||
      (qrRow.expires > 0 && qrRow.expires * 1000 <= nowTick)
    ) {
      setQrId(null);
    }
  }, [qrId, qrRow, list?.locked, nowTick]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2200);
    return () => clearTimeout(timer);
  }, [copied]);

  async function close(row: LinkRow) {
    setClosing(row.id);
    setIssue(null);
    try {
      await closeLink.mutateAsync(row.id);
      setQrId((cur) => cur === row.id ? null : cur);
      await client.cancelQueries({ queryKey: desktopLinks.queryKey });
      client.setQueryData(desktopLinks.queryKey, (current) => current && {
        ...current, rows: current.rows.filter((other) => other.id !== row.id),
      });
      setConfirming(null);
      await load();
    } catch (error) {
      setIssue(problem(error));
    } finally {
      setClosing(null);
    }
  }

  async function resumeRow(row: LinkRow) {
    setResuming(row.id);
    setIssue(null);
    try {
      await resume.mutateAsync(row.id);
    } catch (error) {
      setIssue(problem(error));
    } finally {
      setResuming(null);
    }
  }

  async function changeProtection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passBusy.current || !passAction) return;
    if (passAction === 'enable' && pass !== confirmPass) {
      setIssue(problem('The two passphrases don’t match.'));
      return;
    }
    const chosen = pass;
    setPass('');
    setConfirmPass('');
    passBusy.current = true;
    setSaving(true);
    setIssue(null);
    try {
      await changeSavedLinksAccess(() => {
        if (passAction === 'unlock') return desktop.unlockSavedLinks(chosen);
        if (passAction === 'enable') return desktop.setSavedLinksPassphrase(null, chosen);
        return desktop.setSavedLinksPassphrase(chosen, null);
      });
      setPassAction(null);
      setQrId(null);
      await load();
    } catch (error) {
      setIssue(problem(error));
    } finally {
      passBusy.current = false;
      setSaving(false);
    }
  }

  async function lockNow() {
    if (passBusy.current) return;
    passBusy.current = true;
    await client.cancelQueries({ queryKey: desktopLinks.queryKey });
    setQrId(null);
    client.setQueryData(desktopLinks.queryKey,
      (current) =>
        current && {
          ...current,
          locked: true,
          rows: current.rows.map((row) => ({ ...row, link: null })),
        },
    );
    try {
      await changeSavedLinksAccess(desktop.hideSavedLinks);
      await load();
    } catch (error) {
      setIssue(problem(error));
    } finally {
      passBusy.current = false;
    }
  }

  useGuideCue(
    !loading && !!list && !list.storageIssue && !list.protected && !passAction && !qrRow && (rows?.length ?? 0) > 0
      ? linksLockCue()
      : null,
  );

  return (
    <div className="d-page d-links-page">
      <header className="d-page-head">
        <div>
          <p className="d-eyebrow">Active transfers</p>
          <h1>
            Your <em>links.</em>
          </h1>
          <p className="d-lede">Links sent from this app on this computer stay here until they end.</p>
        </div>
        <button type="button" className="d-secondary" disabled={loading} onClick={() => void load()}>
          <RotateCw size={15} className={loading ? 'd-spin' : undefined} aria-hidden="true" />
          Refresh
        </button>
      </header>

      {list?.locked && (
        <div className="d-locked-banner" role="status">
          <LockKeyhole size={17} aria-hidden="true" />
          <p>Saved links are locked. Unlock to copy a link, show its QR code, or resume an upload.</p>
          {!passAction && (
            <button
              type="button"
              className="d-primary"
              onClick={() => {
                setIssue(null);
                setPassAction('unlock');
              }}
            >
              Unlock
            </button>
          )}
        </div>
      )}

      {issue && <ProblemNote problem={issue} />}

      <section className="d-card d-links-card" aria-label="Active links">
        {!rows ? (
          loading && <ViewLoading label="Checking your links…" compact />
        ) : rows.length === 0 ? (
          <p className="d-empty">No open links. Links you send from this app appear here until they end.</p>
        ) : (
          <ul className="d-links-list">
            {rows.map((row) => {
              const exhausted = rowExhausted(row);
              const expired = row.expires > 0 && row.expires * 1000 <= nowTick;
              const isClosing = row.state === 'closing';
              const shareBlocked = exhausted || expired || isClosing;
              const left =
                (row.state === 'active' || row.state === 'recovered_managed' || row.state === 'exhausted') &&
                row.downloads !== null &&
                row.maxDownloads !== null
                  ? Math.max(0, row.maxDownloads - row.downloads)
                  : null;
              return (
                <li key={row.id}>
                  <div className="d-link-item">
                    <div className="d-link-info">
                      <div className="d-link-name">
                        <FileIcon size={17} aria-hidden="true" />
                        <strong data-selectable>{row.name || 'Transfer'}</strong>
                      </div>
                      <div className="d-link-meta">
                        {row.state !== 'recovered' && <span>{size(row.size)}</span>}
                        {exhausted ? (
                          <span className="d-pill is-empty">
                            <Download size={12} aria-hidden="true" />
                            Last download in progress
                          </span>
                        ) : (
                          left !== null &&
                          row.maxDownloads !== null && (
                            <span className="d-pill">
                              <Download size={12} aria-hidden="true" />
                              {downloadsLeft(left, row.maxDownloads)}
                            </span>
                          )
                        )}
                        {row.locked && (
                          <span className="d-pill">
                            <KeyRound size={12} aria-hidden="true" />
                            Passphrase
                          </span>
                        )}
                        {row.state === 'uploading' && <span className="d-pill">Still uploading</span>}
                        {row.state === 'failed' && <span className="d-pill is-empty">Upload stopped</span>}
                        {row.state === 'closing' && <span className="d-pill is-empty">Closing when online</span>}
                        {row.state === 'unknown' && <span className="d-pill">Could not check</span>}
                        {(row.state === 'active' || row.state === 'recovered_managed' || row.state === 'exhausted') &&
                          row.expires > 0 && (
                            <span className="d-link-expiry">
                              <Clock3 size={13} aria-hidden="true" />
                              {ends(row.expires, nowTick)}
                            </span>
                          )}
                      </div>
                    </div>
                    <div className="d-link-actions">
                      {row.resumable && !isClosing && (
                        <button
                          type="button"
                          className="d-secondary d-btn-sm"
                          disabled={resuming === row.id}
                          aria-label={`Resume uploading ${row.name}`}
                          onClick={() => void resumeRow(row)}
                        >
                          <Play size={14} aria-hidden="true" />
                          {resuming === row.id ? 'Resuming…' : 'Resume'}
                        </button>
                      )}
                      {row.link && !shareBlocked && (
                        <>
                          <button
                            type="button"
                            className="d-secondary d-btn-sm"
                            aria-label={copied === row.id ? 'Copied' : `Copy the link to ${row.name}`}
                            onClick={() => void desktop.copy(row.link!).then(() => setCopied(row.id))}
                          >
                            {copied === row.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                            {copied === row.id ? 'Copied' : 'Copy'}
                          </button>
                          <button
                            type="button"
                            className="d-secondary d-btn-sm"
                            aria-label={`Email the link to ${row.name}`}
                            title={mailHint(!!row.locked)}
                            onClick={() => void desktop.openMail(mailHref(row.link!, !!row.locked))}
                          >
                            <Mail size={14} aria-hidden="true" />
                            Email
                          </button>
                          <button
                            type="button"
                            className="d-secondary d-btn-sm"
                            aria-label={`QR code for ${row.name}`}
                            aria-haspopup="dialog"
                            onClick={() => setQrId(row.id)}
                          >
                            <QrCode size={14} aria-hidden="true" />
                            QR
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="d-ghost-danger d-btn-sm"
                        aria-label={`Close the link to ${row.name}`}
                        onClick={() => setConfirming(confirming === row.id ? null : row.id)}
                      >
                        <Link2Off size={14} aria-hidden="true" />
                        {row.state === 'recovered' ? 'Remove' : 'Close'}
                      </button>
                    </div>
                  </div>
                  {confirming === row.id && (
                    <div className="d-confirm" role="alert">
                      <span>{row.state === 'recovered' ? 'Remove this saved link from this computer?' : 'Close this link? Its files are deleted and downloads in progress stop.'}</span>
                      <div className="d-actions">
                        <button
                          type="button"
                          className="d-danger"
                          disabled={closing === row.id}
                          onClick={() => void close(row)}
                        >
                          {row.state === 'recovered' ? 'Remove' : closing === row.id ? 'Closing…' : 'Close link'}
                        </button>
                        <button type="button" className="d-text-button" onClick={() => setConfirming(null)}>
                          Keep it
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {list && !list.locked && !list.storageIssue && (
        <LinksBackup
          desktop
          hasItems={list.rows.some((row) => !!row.link)}
          makeBackup={async (passphrase) => {
            const bytes = await desktop.exportLinksBackup(passphrase);
            return new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' });
          }}
          restoreBackup={async (file, passphrase) => {
            const outcomes = await desktop
              .importLinksBackup(Array.from(new Uint8Array(await file.arrayBuffer())), passphrase)
              .catch((error: unknown) => { throw new Error(problem(error).message); });
            const restored = outcomes.filter((x) => x === 'restored').length;
            const existing = outcomes.filter((x) => x === 'existing').length;
            await load();
            return restoreSummary(restored, existing, outcomes.length - restored - existing);
          }}
        />
      )}

      {list?.storageIssue && <ProblemNote problem={problem(list.storageIssue)} />}

      {list && !list.storageIssue && (
        <section className="d-card d-links-lock-card" data-tour="links-lock" aria-labelledby="saved-links-lock-title">
          <div className="d-lock-head">
            <Shield size={18} aria-hidden="true" />
            <div>
              <h2 id="saved-links-lock-title">Saved links lock</h2>
              <p className="d-fine">
                {list.protected
                  ? 'Links saved on this computer are protected with a passphrase.'
                  : 'Require a passphrase before showing or copying links saved on this computer.'}
              </p>
            </div>
          </div>
          {passAction ? (
            <form key={passAction} className="d-links-passphrase" onSubmit={(event) => void changeProtection(event)}>
              <label htmlFor="saved-links-pass">
                {passAction === 'enable' ? 'New saved-links passphrase' : 'Saved-links passphrase'}
                <PassphraseInput
                  id="saved-links-pass"
                  autoComplete={passAction === 'enable' ? 'new-password' : 'current-password'}
                  required
                  disabled={saving}
                  autoFocus
                  value={pass}
                  onChange={(event) => setPass(event.target.value)}
                />
              </label>
              {passAction === 'enable' && (
                <>
                  <label htmlFor="saved-links-confirm">
                    Confirm passphrase
                    <PassphraseInput
                      id="saved-links-confirm"
                      autoComplete="new-password"
                      required
                      disabled={saving}
                      value={confirmPass}
                      onChange={(event) => setConfirmPass(event.target.value)}
                    />
                  </label>
                  <p className="d-fine">
                    This locks links saved by this app on this computer. Keep the passphrase somewhere safe; Buraq
                    can’t recover it.
                  </p>
                </>
              )}
              <div className="d-actions">
                <button type="submit" className="d-primary" disabled={saving}>
                  {saving
                    ? 'Please wait…'
                    : passAction === 'enable'
                      ? 'Turn on lock'
                      : passAction === 'disable'
                        ? 'Turn off lock'
                        : 'Unlock links'}
                </button>
                <button
                  type="button"
                  className="d-text-button"
                  disabled={saving}
                  onClick={() => {
                    setPassAction(null);
                    setPass('');
                    setConfirmPass('');
                    setIssue(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="d-actions">
              <button
                type="button"
                className="d-secondary"
                onClick={() => {
                  setIssue(null);
                  if (list.protected && !list.locked) void lockNow();
                  else setPassAction(list.locked ? 'unlock' : 'enable');
                }}
              >
                <LockKeyhole size={15} aria-hidden="true" />
                {list.locked ? 'Unlock saved links' : list.protected ? 'Lock now' : 'Lock saved links with a passphrase'}
              </button>
              {list.protected && (
                <button
                  type="button"
                  className="d-text-button"
                  onClick={() => {
                    setPassAction('disable');
                    setIssue(null);
                  }}
                >
                  Turn off lock
                </button>
              )}
            </div>
          )}
        </section>
      )}
      {qrRow?.link && !rowExhausted(qrRow) && qrRow.state !== 'closing' && (
        <QrDialog
          link={qrRow.link}
          name={qrRow.name}
          locked={!!qrRow.locked}
          expiresLabel={qrRow.expires > 0 ? ends(qrRow.expires, nowTick) : undefined}
          encode={desktop.qr}
          onCopy={async (value) => {
            await desktop.copy(value);
            setCopied(qrRow.id);
          }}
          onSavePng={desktop.saveQrPng}
          onDismiss={() => setQrId(null)}
        />
      )}
    </div>
  );
}

/** "Ends in 3 h", from seconds since 1970. */
function ends(expires: number, now = Date.now()): string {
  const minutes = Math.round((expires * 1000 - now) / 60000);
  if (minutes <= 0) return 'Ending now';
  if (minutes < 60) return `Ends in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `Ends in ${hours} h`;
  return `Ends in ${Math.round(hours / 24)} days`;
}
