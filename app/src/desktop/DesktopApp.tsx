// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useCallback, useEffect, useRef, useState, memo } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, CircleUserRound, Inbox, Link2 } from 'lucide-react';
import { Lanternwing } from '../components/Lanternwing';
import { ViewLoading } from '../components/ViewLoading';
import { desktop, on, type Account, type AvailableUpdate } from './api';
import { SendPane, type Incoming } from './SendPane';
import { InboxPane } from './InboxPane';
import { ReceivePane } from './ReceivePane';
import { AccountSheet } from './AccountSheet';
import { LinksSheet } from './Links';
import { SupportBanner } from '../components/SupportBanner';
import { Wordmark } from '../components/Wordmark';

const StableSendPane=memo(SendPane);
const StableReceivePane=memo(ReceivePane);
type Tab = 'send' | 'inbox' | 'receive';

export function DesktopApp() {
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
  const [incoming, setIncoming] = useState<Incoming | null>(null);
  const [link, setLink] = useState<{ link: string; at: number; download?:boolean } | null>(null);
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  const [sheet, setSheet] = useState(false);
  const openAccount=useCallback(()=>setSheet(true),[]);
  const closeAccount = useCallback(() => setSheet(false), []);
  const [linksOpen, setLinksOpen] = useState(false);
  const closeLinks = useCallback(() => setLinksOpen(false), []);
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [updating, setUpdating] = useState<{ done: number; total: number } | null>(null);
  const [updateIssue, setUpdateIssue] = useState('');
  const [linkCount, setLinkCount] = useState(0);
  const countLinks = useCallback(() => {
    void desktop
      .linkCount()
      .then(setLinkCount)
      .catch(() => {});
  }, []);
  const [setup, setSetup] = useState<'files' | 'files-done' | null>(null);
  const drained = useRef(false);

  const refreshAccount = useCallback(() => {
    desktop
      .account()
      .then(setAccount)
      .catch(() => setAccount(null));
  }, []);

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
    refreshAccount();
    countLinks();
    if (!drained.current) {
      drained.current = true;
      void drain();
    }
    let active = true;
    const checkUpdate = () => {
      if (!active) return;
      void desktop.checkUpdate().then((available) => {
        if (active) setUpdate(available);
      }).catch(() => {});
    };
    const updateListener = on.update((available) => {
      if (active) setUpdate(available);
    });
    void updateListener.then(checkUpdate, checkUpdate);
    const offs = [
      on.arrived(() => void drain()),
      on.linksChanged(countLinks),
      updateListener,
      on.updateProgress((done, total) => setUpdating({ done, total })),
      on.navigate((to) => {
        if (to === 'receive' || to === 'send' || to === 'inbox') setTab(to);
      }),
      // A new link, or one that ended, changes the count on the header.
      on.job((event) => {
        if (event.type === 'link' || event.type === 'done' || event.type === 'failed') countLinks();
      }),
      on.account((event) => {
        if (event.type === 'signedIn') setAccount(event.account);
      }),
      // First launch on Linux: adding Send with Buraq to the top of the Files menu.
      on.setup((step) => setSetup(step === 'files-skipped' ? null : step)),
    ];
    // Coming back to the window is when a new sign-in or plan change would show.
    const focus = () => {
      refreshAccount();
      countLinks();
      checkUpdate();
    };
    window.addEventListener('focus', focus);
    window.addEventListener('online', checkUpdate);
    return () => {
      active = false;
      window.removeEventListener('focus', focus);
      window.removeEventListener('online', checkUpdate);
      for (const off of offs) void off.then((stop) => stop()).catch(() => {});
    };
  }, [drain, refreshAccount, countLinks]);

  return (
    <div className="d-shell">
      <SupportBanner paying={account === undefined || account?.tier === 'pro'} open={(url) => void desktop.openUrl(url)} />
      <header className="d-header">
        <span className="d-brand" aria-label="Buraq">
          <Lanternwing />
          <Wordmark />
        </span>
        <nav className="d-tabs" aria-label="Transfer workspace" data-tab={tab}><span className="d-tab-indicator" aria-hidden="true"/>
          <button type="button" aria-pressed={tab === 'send'} onClick={() => setTab('send')}>
            <ArrowUpFromLine size={15} aria-hidden="true" />
            Send
          </button>
          <button
            type="button"
            aria-pressed={tab === 'inbox'}
            aria-label={account && inboxCount > 0 ? `Inbox, ${inboxCount} new` : undefined}
            onClick={() => setTab('inbox')}
          >
            <Inbox size={15} aria-hidden="true" />
            Inbox
            {account && inboxCount > 0 && (
              <span className="d-inbox-badge" key={inboxCount} aria-hidden="true">
                {inboxCount}
              </span>
            )}
          </button>
          <button type="button" aria-pressed={tab === 'receive'} onClick={() => setTab('receive')}>
            <ArrowDownToLine size={15} aria-hidden="true" />
            Receive
          </button>
        </nav>
        <div className="d-header-actions">
          <button
            type="button"
            className="d-header-button"
            aria-label={linkCount ? `Your links: ${linkCount}` : 'Your links'}
            title="Your links"
            aria-haspopup="dialog"
            onClick={() => setLinksOpen(true)}
          >
            <Link2 size={19} />
            {linkCount > 0 && (
              <span className="d-count" key={linkCount} aria-hidden="true">
                {linkCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={'d-avatar' + (account ? ' signed-in' : '')}
            aria-label={account ? `Account: ${account.username}` : 'Account and settings'}
            aria-haspopup="dialog"
            onClick={() => setSheet(true)}
          >
            {account ? <span>{account.username.slice(0, 1).toUpperCase()}</span> : <CircleUserRound size={19} />}
          </button>
        </div>
      </header>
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
      <main className="d-main">
        <div hidden={tab !== 'send'}>
          <StableSendPane account={account} incoming={incoming} onAccount={openAccount} />
        </div>
        <div hidden={tab !== 'inbox'}>
          {account === undefined && tab === 'inbox' && <ViewLoading label="Opening your inbox…" />}
          {account !== undefined && (tab === 'inbox' || !!account) && (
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
          <StableReceivePane incoming={link} active={tab === 'receive'} />
        </div>
      </main>
      {setup && (
        <div
          className="d-sheet-backdrop"
          onClick={(event) => event.target === event.currentTarget && setup === 'files-done' && setSetup(null)}
        >
          <section className="d-sheet" role="dialog" aria-labelledby="setup-title">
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
      {linksOpen && <LinksSheet onClose={closeLinks} onChanged={countLinks} />}
      {sheet && (
        <AccountSheet
          account={account}
          onClose={closeAccount}
          onInbox={() => {
            setSheet(false);
            setInboxSettings(true);
            setTab('inbox');
          }}
          onSignedOut={() => {
            setAccount(null);
            setInboxCount(0);
          }}
        />
      )}
    </div>
  );
}
