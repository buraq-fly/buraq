// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  CircleUserRound,
  Fingerprint,
  KeyRound,
  Pencil,
  Send,
} from 'lucide-react';
import {
  ApiClientError,
  beginLogin,
  beginRecovery,
  beginRegister,
  verifyLogin,
  verifyRegister,
  type AccountProfile,
} from '../lib/api';
import { logout } from '../lib/logout';
import {
  createPasskeyCredential,
  getPasskeyCredential,
  isPasskeySupported,
  mapWebAuthnError,
} from '../lib/webauthn';
import { RECOVERY_PROMPT } from './AccountSecurity';
import { AccountDashboard } from './AccountDashboard';
import { CheckHuman, siteKey } from './CheckHuman';
import { Lanternwing } from './Lanternwing';
import { AccountPlan } from './PlanOffers';
import { follow, navigate, type RouteState } from '../lib/navigation';
import { limitNotice, type LimitNotice } from '../lib/limit-notice';
import { upgradePath } from '../lib/billing';

interface Props {
  path: string;
  cliHash?: string;
  /** The desktop app started this sign-in; `new` when the person chose to create an account. */
  desktop?: 'new' | 'existing';
  checkoutSearch?: string;
  state: RouteState;
  profile: AccountProfile | null;
  onAuthenticated: () => Promise<void>;
  onSignOut: () => void;
  onChange: () => Promise<void>;
  onLimit: (notice: LimitNotice) => void;
  onCompare: () => void;
}
export function AuthView({ path, cliHash, desktop, checkoutSearch, state, profile, onAuthenticated, onChange, onSignOut, onCompare, onLimit }: Props) {
  const upgrading = checkoutSearch !== undefined;
  const base = cliHash ? '/account/cli' : upgrading ? upgradePath : '/account';
  const suffix = cliHash ?? checkoutSearch ?? '';
  const create = path === base + '/create';
  const signIn = path === base + '/sign-in';
  const recover = path === base + '/recover';
  const identity = state.identity ?? '';
  const stage = profile
    ? 'profile'
    : recover
      ? 'recover'
    : identity && create
      ? 'create'
      : identity && signIn
        ? 'sign-in'
        : 'identity';
  const [input, setInput] = useState(identity),
    [code, setCode] = useState(''),
    [token, setToken] = useState(''),
    [widget, setWidget] = useState(0);
  const [busy, setBusy] = useState(''),
    [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    setError('');
    setBusy('');
    setToken('');
    setCode('');
    setInput(identity);
    if (!document.getElementById('boot-screen')) heading.current?.focus({ preventScroll: true });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [path, identity]);
  const nextState = (name: string) => ({ identity: name, returnToSend: state.returnToSend, cliCode: state.cliCode });
  function toCreate() {
    const name = input.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(name)) {
      setError('Choose a handle of 3 to 32 letters, numbers, dots, dashes or underscores.');
      return;
    }
    setError('');
    navigate(base + '/create' + suffix, nextState(name));
  }
  function toSignIn() {
    const name = input.trim();
    if (!name) {
      setError('Enter your handle.');
      return;
    }
    navigate(base + '/sign-in' + suffix, nextState(name));
  }
  async function submit(event: FormEvent, discover = false) {
    event.preventDefault();
    if (busy || active.current) return;
    setError('');
    const name = input.trim();
    if (stage === 'identity' && !discover) {
      if (desktop === 'new') {
        toCreate();
        return;
      }
      toSignIn();
      return;
    }
    const ac = new AbortController();
    active.current = ac;
    setBusy(stage === 'profile' ? 'Signing out…' : 'Waiting for your device…');
    try {
      if (stage === 'profile') {
        await logout();
        if (!ac.signal.aborted) onSignOut();
        return;
      }
      if (stage === 'recover') {
        const challenge = await beginRecovery(name, code, token);
        ac.signal.throwIfAborted();
        const credential = await createPasskeyCredential(challenge.options, ac.signal);
        await verifyRegister(challenge.ceremony, credential);
        sessionStorage.setItem(RECOVERY_PROMPT, '1');
      } else if (stage === 'create') {
        const challenge = await beginRegister(identity, token);
        ac.signal.throwIfAborted();
        const credential = await createPasskeyCredential(challenge.options, ac.signal);
        await verifyRegister(challenge.ceremony, credential);
        sessionStorage.setItem(RECOVERY_PROMPT, '1');
      } else {
        const challenge = await beginLogin(discover ? undefined : identity);
        ac.signal.throwIfAborted();
        const credential = await getPasskeyCredential(challenge.options, { signal: ac.signal });
        await verifyLogin(challenge.ceremony, credential);
      }
      ac.signal.throwIfAborted();
      await onAuthenticated();
    } catch (e) {
      if (!ac.signal.aborted) {
        const notice = limitNotice(e, 'account');
        if (notice) onLimit(notice);
        setError(
          stage === 'recover' && e instanceof ApiClientError && e.status === 401
            ? 'That handle and recovery code don’t match. Check both and try again.'
            : stage === 'create' && e instanceof ApiClientError && e.status === 409
              ? 'That handle is taken. Choose another.'
              : e instanceof ApiClientError || (!(e instanceof DOMException) && e instanceof Error)
            ? e.message
            : mapWebAuthnError(e).message,
        );
        if (stage === 'create' || stage === 'recover') {
          setToken('');
          setWidget((v) => v + 1);
        }
      }
    } finally {
      if (!ac.signal.aborted) {
        active.current = null;
        setBusy('');
      }
    }
  }
  async function handleSignOut() {
    if (busy || active.current) return;
    setError('');
    const ac = new AbortController();
    active.current = ac;
    setBusy('Signing out…');
    try {
      await logout();
      if (!ac.signal.aborted) onSignOut();
    } catch (e) {
      if (!ac.signal.aborted) {
        setError(
          e instanceof ApiClientError || (!(e instanceof DOMException) && e instanceof Error)
            ? e.message
            : 'Could not sign out right now. Please try again.',
        );
      }
    } finally {
      if (!ac.signal.aborted) {
        active.current = null;
        setBusy('');
      }
    }
  }

  if (stage === 'profile' && profile) {
    return (
      <AccountDashboard
        profile={profile}
        headingRef={heading}
        busy={busy}
        error={error}
        onSignOut={() => void handleSignOut()}
        onDeleted={onSignOut}
        onChange={onChange}
        onCompare={onCompare}
      />
    );
  }

  const supported = isPasskeySupported();
  return (
    <section className="account-page">
      <div className="account-copy">
        <div className="overline">
          <CircleUserRound size={16} />
          Account
        </div>
        <h1 ref={heading} tabIndex={-1}>
          {recover ? (
            <>
              Get back <em>in.</em>
            </>
          ) : create ? (
            <>
              Create your <em>account.</em>
            </>
          ) : signIn ? (
            <>
              Welcome <em>back.</em>
            </>
          ) : upgrading ? (
            <>Continue to <em>Pro.</em></>
          ) : desktop === 'new' ? (
            <>
              Create your <em>account.</em>
            </>
          ) : cliHash ? (
            <>
              Sign in to <em>Buraq.</em>
            </>
          ) : (
            <>
              Continue to <em>Buraq.</em>
            </>
          )}
        </h1>
        <p className="lede">
          {stage === 'recover'
            ? 'Enter your handle and the recovery code you saved. You’ll make a new passkey, and other devices will be signed out.'
            : stage === 'identity'
            ? upgrading
              ? 'Sign in or create an account to continue to checkout.'
              : desktop === 'new'
              ? 'Pick any handle. Your new account connects to the Buraq app on this computer. No email, no password.'
              : desktop
              ? 'Sign in or create an account to connect the Buraq app on this computer.'
              : cliHash
              ? 'Sign in or create an account to continue the sign-in you started in your terminal.'
              : 'Pick any handle. We never ask for your email or a password.'
            : stage === 'create'
              ? 'Create a passkey for this account. Your device will offer a fingerprint, face scan, screen lock, or security key.'
              : 'Use the passkey you saved for this account.'}
        </p>
        <form onSubmit={submit} className="identity-form">
          {stage === 'identity' || stage === 'recover' ? (
            <label htmlFor="identity">
              Handle
              <input
                id="identity"
                autoComplete="username webauthn"
                autoCapitalize="none"
                spellCheck={false}
                required
                maxLength={120}
                value={input}
                disabled={!!busy}
                onChange={(e) => setInput(e.target.value)}
                placeholder="your-handle"
              />
            </label>
          ) : (
            <div className="identity-line">
              <Fingerprint size={20} />
              <strong>{identity}</strong>
              <a
                href={base + suffix}
                onClick={(e) => follow(e, base + suffix, state)}
                aria-label="Change handle"
              >
                <Pencil size={15} />
                Change
              </a>
            </div>
          )}
          {stage === 'recover' && (
            <label htmlFor="recovery-code">
              Recovery code
              <input
                id="recovery-code"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                required
                maxLength={128}
                value={code}
                disabled={!!busy}
                onChange={(e) => setCode(e.target.value)}
                placeholder="XXXX-XXXX-XXXX-…"
              />
            </label>
          )}
          {(stage === 'create' || stage === 'recover') && siteKey && (
            <CheckHuman key={widget} action={stage === 'create' ? 'register' : 'recover'} onToken={setToken} />
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {!supported && (
            <p className="error">Open the account page in a browser that supports passkeys.</p>
          )}
          <button
            className="primary"
            disabled={!!busy || !supported || ((stage === 'create' || stage === 'recover') && !!siteKey && !token)}
          >
            {busy ? (
              <>
                <Lanternwing moving />
                {busy}
              </>
            ) : stage === 'identity' ? (
              desktop === 'new' ? 'Create account' : 'Sign in'
            ) : stage === 'recover' ? (
              <>
                <Fingerprint size={17} />
                Make a new passkey
              </>
            ) : stage === 'create' ? (
              <>
                <Fingerprint size={17} />
                Create passkey
              </>
            ) : (
              <>
                <KeyRound size={17} />
                Sign in with passkey
              </>
            )}
          </button>
          {stage === 'identity' && (
            <>
              {desktop === 'new' ? (
                <button type="button" className="identity-create" disabled={!supported || !!busy} onClick={toSignIn}>
                  I already have an account
                </button>
              ) : (
                <button type="button" className="identity-create" disabled={!supported || !!busy} onClick={toCreate}>
                  Create a free account
                </button>
              )}
              <button
                type="button"
                className="plain"
                disabled={!supported || !!busy}
                onClick={(e) => void submit(e, true)}
              >
                <KeyRound size={16} />
                Use a saved passkey
              </button>
            </>
          )}
          {(stage === 'sign-in' || stage === 'identity') && (
            <a
              className="plain"
              href={base + '/recover' + suffix}
              onClick={(e) => follow(e, base + '/recover' + suffix, nextState(input.trim()))}
            >
              Lost your passkey?
            </a>
          )}
          {stage === 'recover' && (
            <a className="plain" href={base + suffix} onClick={(e) => follow(e, base + suffix, state)}>
              Back to sign in
            </a>
          )}
        </form>
        {!cliHash && (
          <a className="guest-return" href="/" onClick={(e) => follow(e, '/')}>
            <Send size={15} />
            Continue without an account
          </a>
        )}
      </div>
      <AccountPlan profile={profile} previewPro={upgrading} onCompare={onCompare} />
    </section>
  );
}
