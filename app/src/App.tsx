// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CircleUserRound,
  History,
  Inbox as InboxIcon,
  LockKeyhole,
  Moon,
  Sparkles,
  Sun,
} from 'lucide-react';
import { watchInbox } from './lib/inbox';
import { Inbox } from './inbox/Inbox';
import { deliveryReach } from './inbox/model';
import { webSource } from './inbox/web';
import { AuthView } from './components/AuthView';
import { BillingPage } from './components/BillingPage';
import { CliApproval } from './components/CliApproval';
import { GiftPage } from './components/GiftPage';
import { PayPage } from './components/PayPage';
import { TerminalCode } from './components/TerminalCode';
import { OtherAccount, readExpectedAccount } from './components/OtherAccount';
import { SendView } from './components/SendView';
import { ReceiveView } from './components/ReceiveView';
import { firstStill } from './components/Backdrop';
import { Lanternwing } from './components/Lanternwing';
import { NetSimControl } from './components/NetSimControl';
import { PlanDialog } from './components/PlanOffers';
import { useBootScreen } from './components/boot';
import { parseCliRequest } from './lib/api';
import type { LimitNotice } from './lib/limit-notice';
import { giftPath, upgradePath } from './lib/billing';
import { gbText, usePlans, usePlansSettled } from './lib/plans';
import { useSession, useSessionActions } from './lib/query/session';
import { forgetOtherAccounts, userKeys } from './lib/query/keys';
import { inboxUnreadQuery } from './lib/query/web';
import { SessionUnknown } from './components/SessionUnknown';
import { SupportBanner } from './components/SupportBanner';
import { Wordmark } from './components/Wordmark';
import { follow, navigate, useRoute } from './lib/navigation';
import { marketingOrigin, receiveOrigin, receiving, senderOrigin, sourceUrl } from './lib/origins';
import { setTabTransferBusy, syncAppBadge, syncThemeColor } from './lib/pwa';
import { InstallAppButton, PwaToasts } from './components/PwaChrome';
import { GuideProvider, GuideReplayButton } from './components/Guide';

export function App() {
  const route = useRoute();
  const inboxPath = !receiving && (route.path === '/inbox' || route.path.startsWith('/inbox/'));
  const codePath = !receiving && route.path === '/cli';
  const payPath = !receiving && route.path === '/pay';
  const giftRoute = !receiving && (route.path === giftPath || route.path.startsWith(giftPath + '/'));
  const account =
    codePath ||
    payPath ||
    giftRoute ||
    (!receiving && (route.path === '/account' || route.path.startsWith('/account/')));
  const cliPath = account && (route.path === '/account/cli' || route.path.startsWith('/account/cli/'));
  const checkoutPath = account && (route.path === upgradePath || route.path.startsWith(upgradePath + '/'));
  const cli = cliPath ? parseCliRequest(route.hash) : null;
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark');
  const session = useSession({ enabled: !receiving });
  const profile = session.profile;
  const sessionReady = session.settled;
  const { setProfile, refresh: refreshSession } = useSessionActions();
  const queryClient = useQueryClient();
  // However the session changed (a sign-out in another tab, an expired cookie), the last account's
  // cached data goes with it.
  const signedInAs = !session.settled || session.unknown ? undefined : (profile?.account_id ?? null);
  useEffect(() => {
    if (signedInAs !== undefined) void forgetOtherAccounts(queryClient, signedInAs);
  }, [queryClient, signedInAs]);
  // The header count. While the inbox is open it reports the count itself, from the list it shows,
  // into the same cache entry; the header only reads it then.
  const unread = useQuery({
    ...inboxUnreadQuery(profile),
    enabled: !receiving && !!profile && !inboxPath,
  });
  const inboxCount = receiving || !profile ? null : (unread.data ?? null);
  const setInboxCount = useCallback(
    (count: number) => {
      if (profile) queryClient.setQueryData(userKeys(profile.account_id).inbox.unread, count);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, profile?.account_id],
  );
  useEffect(() => {
    if (receiving || !profile || inboxPath) return;
    return watchInbox(() => void queryClient.invalidateQueries({ queryKey: userKeys(profile.account_id).inbox.unread }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, profile?.account_id, inboxPath]);
  const [plans, setPlans] = useState<{ notice?: LimitNotice; returnToSend: boolean; showPro?: boolean } | null>(null);
  // The account Buraq on this computer uses, when it opened this page; see OtherAccount.
  const [expected, setExpected] = useState(() => (receiving ? null : readExpectedAccount()));
  const [drawer, setDrawer] = useState(false),
    [transfers, setTransfers] = useState(0),
    [sendBusy, setSendBusy] = useState(false),
    [receiveBusy, setReceiveBusy] = useState(false);
  const transferBusy = sendBusy || receiveBusy;
  useEffect(() => {
    setTabTransferBusy(transferBusy);
    return () => setTabTransferBusy(false);
  }, [transferBusy]);
  const [receiverReady, setReceiverReady] = useState(false),
    [inboxReady, setInboxReady] = useState(false),
    [sendReady, setSendReady] = useState(false);
  const plansReady = usePlansSettled();
  const catalog = usePlans();
  const readySend = useCallback(() => setSendReady(true), []);
  const sessionExpired = useCallback(() => setProfile(null), [setProfile]);
  const readyReceiver = useCallback(() => setReceiverReady(true), []);
  const readyInbox = useCallback(() => setInboxReady(true), []);
  const showLimit = useCallback((notice: LimitNotice) => setPlans({ notice, returnToSend: false }), []);
  const showSendLimit = useCallback((notice: LimitNotice) => setPlans({ notice, returnToSend: true }), []);
  const sendPath = !receiving && !account && !inboxPath;
  const onStage = receiving || !(account || inboxPath);
  useEffect(() => {
    syncThemeColor(dark, onStage);
  }, [dark, onStage]);
  useEffect(() => {
    if (!receiving) syncAppBadge(inboxCount);
  }, [inboxCount]);
  useBootScreen(
    receiving
      ? receiverReady
      : sessionReady && plansReady && (!inboxPath || !profile || inboxReady) && (!sendPath || sendReady),
    onStage ? firstStill() : '/art/post-lodge.webp',
  );
  useEffect(() => {
    if (receiving) return;
    if (location.pathname.startsWith('/t/')) {
      location.replace(receiveOrigin + location.pathname + location.hash);
      return;
    }
    const url = new URL(location.href);
    if (url.searchParams.has('account')) navigate('/account', {}, true);
    else if (url.searchParams.has('transfers') || url.searchParams.has('source')) {
      if (url.searchParams.get('transfers') === '1') setDrawer(true);
      url.searchParams.delete('transfers');
      url.searchParams.delete('source');
      const qs = url.searchParams.toString();
      history.replaceState(history.state, '', url.pathname + (qs ? `?${qs}` : '') + url.hash);
    }
  }, []);
  const inboxSource = useMemo(() => (profile ? webSource(profile) : null), [profile?.account_id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const title = receiving
      ? 'Receive files'
      : inboxPath ? (route.path === '/inbox/settings' ? 'Inbox privacy and devices' : inboxCount ? `(${inboxCount}) Your inbox` : 'Your inbox')
      : !account
        ? 'Send files'
        : payPath
          ? 'Payment'
        : cli?.desktop
          ? 'Connect the Buraq app'
        : cliPath || codePath
          ? 'Connect your terminal'
          : checkoutPath
            ? 'Buraq Pro checkout'
          : profile
            ? 'Your account'
            : route.path === '/account/create'
              ? 'Create account'
              : route.path === '/account/sign-in'
                ? 'Sign in'
                : route.path.endsWith('/recover')
                  ? 'Recover account'
                : 'Account';
    document.title = title + ' · Buraq';
  }, [account, cliPath, codePath, payPath, checkoutPath, route.path, profile, cli?.desktop, inboxCount, inboxPath]);
  async function signedIn() {
    const me = await refreshSession();
    if (!me) throw new Error('The account session could not be saved. Please try again.');
    const next = cli ? '/account/cli' + route.hash
      : checkoutPath ? upgradePath + route.search
      : route.state.returnToSend ? '/' : '/account';
    navigate(
      next,
      checkoutPath
        ? { returnToSend: route.state.returnToSend }
        : cli
          ? { cliCode: route.state.cliCode }
          : {},
      true,
    );
  }
  function theme() {
    const value = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = value;
    setDark(!dark);
    try {
      localStorage.setItem('buraq.theme', value);
      const parent = new URL(marketingOrigin).hostname;
      if (location.hostname.endsWith('.' + parent))
        document.cookie =
          'buraq_theme=' +
          value +
          '; Domain=' +
          parent +
          '; Path=/; Max-Age=31536000; SameSite=Lax' +
          (location.protocol === 'https:' ? '; Secure' : '');
    } catch {
      /* Theme still applies in memory. */
    }
  }
  return (
    <GuideProvider enabled={!receiving}>
    <div className={'app-shell' + (receiving || !(account || inboxPath) ? ' on-stage' : '')}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <SupportBanner
        paying={profile?.tier === 'pro'}
        onPro={
          !receiving && !cliPath && !codePath && !payPath && !checkoutPath
            ? () => setPlans({ returnToSend: !account, showPro: true })
            : undefined
        }
        proUrl={receiving ? marketingOrigin + '/pricing/#pro' : undefined}
      />
      <header>
        <div className="bar">
          <a href={marketingOrigin} className="brand" aria-label="Buraq home">
            <Lanternwing />
            <Wordmark />
            {import.meta.env.VITE_STAGE && <small className="env-badge">{import.meta.env.VITE_STAGE}</small>}
          </a>
          <nav className="switch" aria-label="Transfer direction">
            <a
              href={senderOrigin}
              onClick={(e) => {
                if (!receiving) follow(e, '/');
              }}
              aria-current={!receiving && !account && !inboxPath ? 'page' : undefined}
            >
              <ArrowUpFromLine size={16} />
              Send
            </a>
            {!receiving && (
              <a
                href="/inbox"
                onClick={(e) => follow(e, '/inbox')}
                aria-current={inboxPath ? 'page' : undefined}
                aria-label={(inboxCount ?? 0) > 0 ? `Inbox, ${inboxCount} new` : undefined}
              >
                <InboxIcon size={16} aria-hidden="true" />
                Inbox
                {(inboxCount ?? 0) > 0 && (
                  <span className="switch-count" key={inboxCount} aria-hidden="true">
                    {inboxCount}
                  </span>
                )}
              </a>
            )}
            <a href={receiveOrigin} aria-current={receiving ? 'page' : undefined}>
              <ArrowDownToLine size={16} />
              Receive
            </a>
          </nav>
          <div className="bar-actions">
            {!receiving && !cliPath && !codePath && !payPath && !checkoutPath && profile?.tier !== 'pro' && (!catalog || !!catalog.pro) && (
              <button
                type="button"
                className="header-pro"
                data-tour="pro-button"
                aria-haspopup="dialog"
                aria-label={catalog?.pro ? `Explore Pro, up to ${gbText(catalog.pro.size)} per transfer` : 'Explore Pro'}
                onClick={() => setPlans({ returnToSend: !account, showPro: true })}
              >
                <Sparkles size={16} aria-hidden="true" />
                <strong>Pro</strong>
                {catalog?.pro && <span>{gbText(catalog.pro.size)} transfers</span>}
              </button>
            )}
            {!receiving && (
              <button
                className="icon-button transfers-button"
                data-tour="transfers-button"
                aria-haspopup="dialog"
                aria-expanded={drawer}
                aria-label={transfers ? `Active transfers: ${transfers}` : 'Active transfers'}
                title="Active transfers"
                onClick={() => setDrawer(true)}
              >
                <History size={19} />
                {transfers > 0 && (
                  <span className="count-badge" key={transfers} aria-hidden="true">
                    {transfers}
                  </span>
                )}
              </button>
            )}
            {!receiving && <InstallAppButton />}
            <button
              className="icon-button"
              onClick={theme}
              aria-label={dark ? 'Use light theme' : 'Use dark theme'}
            >
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
            <i />
            <a
              className="account-button"
              data-tour="account-button"
              aria-label={profile ? 'My account' : 'Account'}
              aria-current={account ? 'page' : undefined}
              href={senderOrigin + '/account'}
              onClick={(e) => {
                if (!receiving) follow(e, '/account', { returnToSend: !account });
              }}
            >
              <CircleUserRound size={17} />
              <span>{profile ? 'My account' : 'Account'}</span>
            </a>
          </div>
        </div>
      </header>
      <main id="main">
        {expected && sessionReady && !session.unknown && (
          <OtherAccount
            expected={expected}
            profile={profile}
            onDismiss={() => setExpected(null)}
            onSignedOut={() => {
              setProfile(null);
              navigate('/account/sign-in', {}, true);
            }}
          />
        )}
        {receiving ? (
          <ReceiveView onReady={readyReceiver} onLimit={showLimit} onBusy={setReceiveBusy} />
        ) : (
          <>
            <div hidden={account || inboxPath}>
              <SendView
                profile={profile}
                sessionKnown={sessionReady}
                onReady={readySend}
                visible={!account && !inboxPath}
                onCompare={() => setPlans({ returnToSend: true })}
                onSupport={() => setPlans({ returnToSend: true, showPro: true })}
                onLimit={showSendLimit}
                onSessionExpired={sessionExpired}
                drawerOpen={drawer}
                onDrawer={setDrawer}
                onCount={setTransfers}
                onBusy={setSendBusy}
              />
            </div>
            {inboxPath ? (
              sessionReady && (session.unknown ? (
                <SessionUnknown error={session.error} checking={session.checking} onRetry={session.retry} />
              ) : (
                <Inbox
                  key={profile?.account_id ?? 'guest'}
                  source={inboxSource}
                  handle={profile?.username}
                  settings={route.path === '/inbox/settings'}
                  onSettings={(open) => navigate(open ? '/inbox/settings' : '/inbox')}
                  onCount={setInboxCount}
                  onReady={readyInbox}
                  onSignIn={() => navigate('/account/sign-in')}
                  onCreate={() => navigate('/account/create')}
                  onSendToSelf={
                    deliveryReach(profile).max > 0
                      ? () => {
                          navigate('/');
                          window.dispatchEvent(new Event('buraq:deliver-self'));
                        }
                      : undefined
                  }
                />
              ))
            ) : payPath ? (
              <PayPage dark={dark} />
            ) : giftRoute && sessionReady ? (
              <GiftPage
                profile={profile}
                initialPeriod={new URLSearchParams(route.search).get('billing') === 'monthly' ? 'monthly' : 'yearly'}
                initialHandle={new URLSearchParams(route.search).get('to') ?? ''}
                dark={dark}
              />
            ) : codePath && sessionReady ? (
              <TerminalCode onLimit={showLimit} />
            ) : cliPath && sessionReady && (!cli || cli.purpose === 'anonymous' || profile) ? (
              <CliApproval
                key={route.hash}
                cli={cli}
                initialCode={route.state.cliCode}
                profile={profile}
                onLimit={showLimit}
                onSwitchAccount={() => {
                  setProfile(null);
                  navigate('/account/cli' + route.hash, {}, true);
                }}
              />
            ) : checkoutPath && sessionReady && profile ? (
              <BillingPage
                initialPeriod={new URLSearchParams(route.search).get('billing') === 'monthly' ? 'monthly' : 'yearly'}
                initialMode={new URLSearchParams(route.search).get('mode') === 'gift' ? 'gift' : 'self'}
                profile={profile}
                dark={dark}
                onProfile={setProfile}
              />
            ) : account && sessionReady && session.unknown ? (
              <SessionUnknown error={session.error} checking={session.checking} onRetry={session.retry} />
            ) : account && sessionReady && (
              <AuthView
                path={route.path}
                cliHash={cli ? route.hash : undefined}
                desktop={cli?.desktop}
                checkoutSearch={checkoutPath ? route.search : undefined}
                state={route.state}
                profile={profile}
                onCompare={() => setPlans({ returnToSend: false })}
                onLimit={showLimit}
                onAuthenticated={signedIn}
                onChange={async () => {
                  await refreshSession();
                }}
                onSignOut={() => {
                  setProfile(null);
                  navigate('/account', {}, true);
                }}
              />
            )}
          </>
        )}
      </main>
      <footer className="foot">
        <span>
          <LockKeyhole size={14} />
          End-to-end encrypted
        </span>
        <NetSimControl />
        <nav aria-label="About Buraq">
          <a href={marketingOrigin + '/how-it-works/'}>How it works</a>
          <a href={marketingOrigin + '/privacy/'}>Privacy</a>
          <a href={marketingOrigin + '/terms/'}>Terms</a>
          <a href={marketingOrigin + '/about/'}>About Buraq</a>
          <a href={sourceUrl}>Source code</a>
          {catalog?.catalog.support_url && (
            <a href={catalog.catalog.support_url} target="_blank" rel="noopener noreferrer">
              Chip in
            </a>
          )}
          {!receiving && <GuideReplayButton />}
        </nav>
      </footer>
      {plans && <PlanDialog profile={profile} {...plans} onDismiss={() => setPlans(null)} />}
      <PwaToasts busy={transferBusy} />
    </div>
    </GuideProvider>
  );
}
