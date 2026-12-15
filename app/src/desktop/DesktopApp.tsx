// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, CircleUserRound, Inbox, Link2, Moon, Sparkles, Sun } from 'lucide-react';
import { Lanternwing } from '../components/Lanternwing';
import { SupportBanner } from '../components/SupportBanner';
import { ViewLoading } from '../components/ViewLoading';
import { GuideProvider } from '../components/Guide';
import { Wordmark } from '../components/Wordmark';
import { marketingOrigin } from '../lib/origins';
import { usePlans } from '../lib/plans';
import { AccountPane } from './AccountSheet';
import { desktop, on, problem, type Account } from './api';
import { accountQuery, linkCountQuery, setAccount, updateQuery, useDesktopEvents } from './queries';
import { forgetOtherAccounts, keys } from '../lib/query/keys';
import { InboxPane } from './InboxPane';
import { LinksPane } from './Links';
import { ReceivePane } from './ReceivePane';
import { ProblemNote, SendPane, type Incoming } from './SendPane';

const StableSendPane = memo(SendPane);
const StableReceivePane = memo(ReceivePane);
type Tab = 'send' | 'inbox' | 'receive' | 'links' | 'account';

export function DesktopApp() {
  const plans = usePlans();
  const [inboxCount, setInboxCount] = useState(0);
  const [inboxSettings, setInboxSettings] = useState(false);
  const receiveFromInbox = useCallback((link: string) => {
    setLink({ link, at: Date.now(), download: true });
    setTab('receive');
  }, []);
  const sendToSelf = useCallback(() => {
    setTab('send');
    window.dispatchEvent(new Event('buraq:deliver-self'));
  }, []);
  const [tab, setTab] = useState<Tab>('send');
  const openAccount = useCallback(() => setTab('account'), []);
  const openLinks = useCallback(() => setTab('links'), []);
  const openSend = useCallback(() => setTab('send'), []);
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark');
  const toggleTheme = useCallback(() => {
    setDark((wasDark) => {
      const next = wasDark ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem('buraq.theme', next);
      } catch {
        /* Theme still applies in memory. */
      }
      return !wasDark;
    });
  }, []);
  const [incoming, setIncoming] = useState<Incoming | null>(null);
  const [link, setLink] = useState<{ link: string; at: number; download?: boolean } | null>(null);
  const client = useQueryClient();
  useDesktopEvents();
  const accountQ = useQuery(accountQuery());
  // Undefined while the first answer is pending. When the first check fails (offline, the API
  // down) nobody knows yet whether someone is signed in: the window works as a guest would, and the
  // Account and Inbox tabs say what happened instead of offering to sign in.
  const account: Account | null | undefined = accountQ.isPending ? undefined : (accountQ.data ?? null);
  const accountUnknown = accountQ.data === undefined && accountQ.isError;
  const accountIssue = accountUnknown ? problem(accountQ.error) : null;
  // Whoever the native side now reports, a sign-out or switch made anywhere drops the last
  // account's cached inbox, people and limits.
  const signedInAs = account === undefined || accountUnknown ? undefined : (account?.username ?? null);
  useEffect(() => {
    if (signedInAs !== undefined) void forgetOtherAccounts(client, signedInAs);
  }, [client, signedInAs]);
  // Wait for the update listener before the first check, so an answer can't slip past it.
  const [listening, setListening] = useState(false);
  const update = useQuery({ ...updateQuery(), enabled: listening }).data ?? null;
  const [updating, setUpdating] = useState<{ done: number; total: number } | null>(null);
  const [updateIssue, setUpdateIssue] = useState('');
  const linkCount = useQuery(linkCountQuery()).data ?? 0;
  const countLinks = useCallback(() => void client.invalidateQueries({ queryKey: keys.desktop.linkCount }), [client]);
  const [setup, setSetup] = useState<'files' | 'files-done' | null>(null);
  const drained = useRef(false);

  // Files from a right-click, the tray, Open With or the Dock; links opened with Buraq.
  const drain = useCallback(async () => {
    const arrivals = await desktop.pending();
    for (const arrival of arrivals) {
      if (arrival.kind === 'send') {
        setTab('send');
        setIncoming({ paths: arrival.paths, at: Date.now() });
      } else {
        setTab('receive');
        setLink({ link: arrival.link, at: Date.now() });
      }
    }
  }, []);

  useEffect(() => {
    if (!drained.current) {
      drained.current = true;
      void drain();
    }
    let active = true;
    const updateListener = on.update((available) => client.setQueryData(keys.desktop.update, available));
    const listen = () => active && setListening(true);
    void updateListener.then(listen, listen);
    const offs = [
      on.arrived(() => void drain()),
      updateListener,
      on.updateProgress((done, total) => setUpdating({ done, total })),
      on.navigate((to) => {
        if (to === 'receive' || to === 'send' || to === 'inbox' || to === 'links' || to === 'account') setTab(to);
      }),
      // First launch on Linux: adding Send with Buraq to the top of the Files menu.
      on.setup((step) => setSetup(step === 'files-skipped' ? null : step)),
    ];
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const syncScheme = () => {
      try {
        const saved = localStorage.getItem('buraq.theme');
        if (saved === 'dark' || saved === 'light') return;
      } catch {
        /* Follow system scheme. */
      }
      setDark(scheme.matches);
    };
    scheme.addEventListener('change', syncScheme);
    return () => {
      active = false;
      scheme.removeEventListener('change', syncScheme);
      for (const off of offs) void off.then((stop) => stop()).catch(() => {});
    };
  }, [drain, client]);

  const proOrigin =
    import.meta.env.VITE_MARKETING_URL ||
    (plans?.catalog.support_url ? new URL(plans.catalog.support_url).origin : marketingOrigin);
  const proUrl = plans?.pro ? proOrigin + '/pricing/#pro' : undefined;
  const onStage = tab === 'send' || tab === 'receive';

  return (
    <GuideProvider>
    <div className={'d-shell' + (onStage ? ' on-stage' : '')}>
      <SupportBanner
        paying={account === undefined || account?.tier === 'pro'}
        proUrl={proUrl}
        open={(url) => void desktop.openUrl(url)}
      />
      {update && (
        <div className="d-update" role="status">
          <span>
            <strong>Buraq {update.version} is ready.</strong>{' '}
            {updating
              ? `Downloading ${updating.total ? Math.round((updating.done / updating.total) * 100) : 0}%…`
              : updateIssue || update.notes[0] || 'Signed by Buraq and checked before it installs.'}
          </span>
          <button
            type="button"
            className="d-primary"
            disabled={!!updating}
            onClick={() => {
              setUpdateIssue('');
              setUpdating({ done: 0, total: 0 });
              void desktop.installUpdate().catch((error) => {
                setUpdating(null);
                setUpdateIssue(error.message);
              });
            }}
          >
            {updating ? 'Updating…' : 'Update and restart'}
          </button>
        </div>
      )}
      <header className="d-header">
        <span className="d-brand" aria-label="Buraq">
          <Lanternwing />
          <Wordmark />
        </span>
        <nav className="d-tabs" aria-label="Workspace">
          <button type="button" aria-current={tab === 'send' ? 'page' : undefined} onClick={() => setTab('send')}>
            <ArrowUpFromLine size={15} aria-hidden="true" />
            <span>Send</span>
          </button>
          <button
            type="button"
            aria-current={tab === 'inbox' ? 'page' : undefined}
            aria-label={account && inboxCount > 0 ? `Inbox, ${inboxCount} new` : undefined}
            onClick={() => setTab('inbox')}
          >
            <Inbox size={15} aria-hidden="true" />
            <span>Inbox</span>
            {account && inboxCount > 0 && (
              <span className="d-tab-badge" key={inboxCount} aria-hidden="true">
                {inboxCount}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-current={tab === 'receive' ? 'page' : undefined}
            onClick={() => setTab('receive')}
          >
            <ArrowDownToLine size={15} aria-hidden="true" />
            <span>Receive</span>
          </button>
          <button
            type="button"
            data-tour="links-tab"
            aria-current={tab === 'links' ? 'page' : undefined}
            aria-label={linkCount > 0 ? `Links, ${linkCount} active` : undefined}
            onClick={() => setTab('links')}
          >
            <Link2 size={15} aria-hidden="true" />
            <span>Links</span>
            {linkCount > 0 && (
              <span className="d-tab-badge" key={linkCount} aria-hidden="true">
                {linkCount}
              </span>
            )}
          </button>
          <button
            type="button"
            data-tour="account-tab"
            aria-current={tab === 'account' ? 'page' : undefined}
            aria-label={account ? `Account: ${account.username}` : 'Account'}
            onClick={() => setTab('account')}
          >
            <CircleUserRound size={15} aria-hidden="true" />
            <span>Account</span>
            {account && <span className="d-signed-dot" aria-hidden="true" />}
          </button>
        </nav>
        <div className="d-header-end">
          {account !== undefined && account?.tier !== 'pro' && proUrl && (
            <button
              type="button"
              className="d-pro-pill"
              data-tour="pro-button"
              onClick={() => void desktop.openUrl(proUrl)}
            >
              <Sparkles size={14} aria-hidden="true" />
              <strong>Pro</strong>
            </button>
          )}
          <button
            type="button"
            className="icon-button d-theme-btn"
            onClick={toggleTheme}
            aria-label={dark ? 'Use light theme' : 'Use dark theme'}
            title={dark ? 'Use light theme' : 'Use dark theme'}
          >
            {dark ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
          </button>
        </div>
      </header>
      <main className="d-main">
        <div hidden={tab !== 'send'}>
          <StableSendPane
            active={tab === 'send'}
            account={account}
            incoming={incoming}
            proUrl={proUrl}
            onAccount={openAccount}
            onLinks={openLinks}
          />
        </div>
        <div hidden={tab !== 'inbox'}>
          {account === undefined && tab === 'inbox' && <ViewLoading label="Opening your inbox…" />}
          {accountIssue && tab === 'inbox' && (
            <div className="d-page">
              <ProblemNote problem={accountIssue} />
              <div className="d-actions">
                <button type="button" className="d-primary" disabled={accountQ.isFetching} onClick={() => void accountQ.refetch()}>
                  {accountQ.isFetching ? 'Checking…' : 'Try again'}
                </button>
              </div>
            </div>
          )}
          {account !== undefined && !accountIssue && (tab === 'inbox' || !!account) && (
            <InboxPane
              key={account?.username ?? 'guest'}
              account={account}
              active={tab === 'inbox'}
              settings={inboxSettings}
              onSettings={setInboxSettings}
              onAccount={openAccount}
              onCount={setInboxCount}
              onReceive={receiveFromInbox}
              onSendToSelf={sendToSelf}
            />
          )}
        </div>
        <div hidden={tab !== 'receive'}>
          <StableReceivePane incoming={link} active={tab === 'receive'} onSend={openSend} />
        </div>
        <div hidden={tab !== 'links'}>
          <LinksPane active={tab === 'links'} onChanged={countLinks} />
        </div>
        <div hidden={tab !== 'account'}>
          <AccountPane
            account={account}
            proUrl={proUrl}
            onInbox={() => {
              setInboxSettings(true);
              setTab('inbox');
            }}
            accountIssue={accountIssue}
            checking={accountQ.isFetching}
            onRetry={() => void accountQ.refetch()}
            onSignedOut={() => {
              setAccount(client, null);
              setInboxCount(0);
            }}
          />
        </div>
      </main>
      {setup && (
        <div
          className="d-modal-backdrop"
          onClick={(event) => event.target === event.currentTarget && setup === 'files-done' && setSetup(null)}
        >
          <section className="d-modal" role="dialog" aria-modal="true" aria-labelledby="setup-title">
            <p className="d-eyebrow">One-time setup</p>
            <h2 id="setup-title">{setup === 'files' ? 'Adding Buraq to Files' : 'Buraq is in Files'}</h2>
            {setup === 'files' ? (
              <p>
                So you can right-click anything in Files and choose Send with Buraq, Files needs one small system
                package. Your computer is asking for your password to add it.
              </p>
            ) : (
              <>
                <p>
                  Right-click any file or folder in Files and choose Send with Buraq. It shows the next time Files
                  opens.
                </p>
                <button type="button" className="d-primary d-wide" onClick={() => setSetup(null)}>
                  Done
                </button>
              </>
            )}
          </section>
        </div>
      )}
    </div>
    </GuideProvider>
  );
}
