// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type {
  AssertionCredentialPayload,
  RegisterCredentialPayload,
  ServerPublicKeyCreationOptions,
  ServerPublicKeyRequestOptions,
} from './webauthn';

import { getPasskeyCredential } from './webauthn';
import { apiOrigin } from './origins';
import { simulateLatency } from './netSim';

export interface TransferOptions {
  max_transfer_bytes: number;
  max_segments: number;
  min_ttl_minutes: number;
  max_ttl_minutes: number;
  max_downloads: number;
  default_ttl_minutes: number;
  default_downloads: number;
  ttl_choices: number[];
  download_choices: number[];
  verification_required: boolean;
}

export function getTransferOptions(signedIn: boolean, signal: AbortSignal) {
  return request<TransferOptions>('/v1/transfer-options', {
    credentials: signedIn ? 'include' : 'omit',
    signal,
  });
}

export interface AccountQuota {
  max_transfer_bytes: number;
  max_ttl_minutes: number;
  max_downloads: number;
  daily_bytes: number;
  live_bytes: number;
  active_uploads: number;
}

export interface UnseenGift {
  id: number;
  period: 'monthly' | 'yearly' | string;
  from_handle: string | null;
  note: string;
  starts_at: string;
  ends_at: string;
}

export interface AccountProfile {
  inbox_unread_count?: number;
  inbox_requests_count?: number;
  inbox_unacknowledged_devices?: number;
  account_id: string;
  username: string;
  tier: 'free' | 'pro' | string;
  /** When fixed-period Pro (manual grant or gift) runs out. Null for renewing subscriptions. */
  pro_until?: string | null;
  /** Unacknowledged Pro pass someone gifted to this account. */
  unseen_gift?: UnseenGift | null;
  /** In the first week, when limits are lower and sends need a person check. */
  is_new?: boolean;
  max_delivery_recipients?: number;
  /** Delivers to its own devices. Older servers leave it out. */
  deliver_to_self?: boolean;
  has_recovery: boolean;
  passkey_count: number;
  active_uploads: number;
  remaining_creates_this_hour?: number;
  remaining_daily_bytes: number;
  remaining_live_bytes: number;
  quota: AccountQuota;
}

export interface PasskeySummary {
  id: string;
  backup_eligible: boolean;
  backup_state: boolean;
  counter: number;
}

export interface CeremonyResponse<T> {
  ceremony: string;
  options: T;
}

export class ApiClientError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string, readonly retryAfter?: number) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

/** Worth retrying: no connection, a busy server, or a server being restarted. */
export function temporary(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.status === 0 ||
      error.code === 'rate_limited' ||
      (error.status === 429 && error.code === 'request_failed') ||
      error.code === 'busy' ||
      [502, 503, 504, 520, 521, 522, 523, 524, 530].includes(error.status))
  );
}

/** `web/<version>` or `desktop/<version>` from the release build; unset in development. */
const clientHeader = import.meta.env.VITE_BURAQ_VERSION
  ? `${import.meta.env.MODE === 'desktop' ? 'desktop' : 'web'}/${import.meta.env.VITE_BURAQ_VERSION}`
  : '';

function defaultMessageFor(status: number, code: string, path = ''): string {
  switch (code) {
    case 'client_outdated':
      return import.meta.env.MODE === 'desktop'
        ? 'This version of Buraq is older than the service supports. Update Buraq, then try again.'
        : 'Buraq has been updated. Refresh this page to keep going.';
    case 'busy':
      return 'Buraq is very busy right now. Trying again in a moment.';
    case 'free_paused':
      return 'Free uploads are paused right now. Try again later.';
    case 'anonymous_paused':
      return 'Guest uploads are paused. Try again later or sign in.';
    case 'download_retry_limit':
      return 'This download has reached its retry limit. Ask the sender for a new link.';
    case 'quota_exceeded':
      return 'A transfer limit was reached. Try a smaller file or a lower link limit.';
    case 'not_found':
      return 'This transfer has expired or its sender closed the link.';
    case 'transfer_busy':
      return 'This transfer is busy. Please try downloading again shortly.';
    case 'invalid_envelope':
      return 'This transfer exceeds the current size or link limits.';
    case 'conflict':
      return 'The request conflicts with the current state. Please try again.';
    case 'rate_limited':
      return 'Too many attempts right now. Wait a moment and try again.';
    case 'verification_required':
      return 'Human verification is required. Complete the check and try again.';
    case 'forbidden':
      return 'This action is currently restricted from your network or session.';
    case 'unauthorized':
      if (path === '/v1/transfers') {
        return 'Verification or account session expired. Please try again.';
      }
      if (path.startsWith('/v1/transfers/')) {
        return 'This transfer session has expired. Please try again.';
      }
      if (path === '/v1/auth/passkeys/register/options') {
        return 'Verification expired or could not be checked. Complete the check and try again.';
      }
      return 'We could not verify that passkey or handle.';
    case 'service_unavailable':
      return 'Buraq is briefly unavailable. Please try again in a moment.';
    default:
      if (status >= 500) {
        return 'Something went wrong on our side. Please try again.';
      }
      return 'Could not complete the request. Please try again.';
  }
}

/** `repeatable` marks a POST that is safe to send again. GETs always are. */
type Options = RequestInit & { turnstileToken?: string; repeatable?: boolean };

/** One dropped connection should not reach the person using the page. */
export async function request<T>(path: string, { repeatable, ...init }: Options = {}): Promise<T> {
  const retries = repeatable || (init.method ?? 'GET').toUpperCase() === 'GET' ? 2 : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce<T>(path, init);
    } catch (e) {
      const dropped = e instanceof ApiClientError && e.status === 0;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      if (!dropped || offline || attempt >= retries || init.signal?.aborted) throw e;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

async function requestOnce<T>(path: string, init: Options): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (method !== 'GET' && method !== 'HEAD') {
    // Required by backend CSRF protection for HttpOnly cookie-authenticated mutations.
    headers.set('X-Buraq-Request', '1');
  }
  // Names this app so the service can ask an outdated one to update. Only on requests the
  // browser already checks with the API first, so plain reads stay a single round trip.
  if (clientHeader && (method !== 'GET' || headers.has('Content-Type'))) {
    headers.set('Buraq-Client', clientHeader);
  }
  if (init.turnstileToken) {
    headers.set('cf-turnstile-response', init.turnstileToken);
  }

  let response: Response;
  let text: string;
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(10000), ...(init.signal ? [init.signal] : [])]);
    await simulateLatency(signal, path === '/v1/me' ? 0.35 : 1);
    response = await fetch(`${apiOrigin}${path}`, {
      ...init,
      signal,
      method,
      headers,
      credentials: init.credentials ?? 'include',
      referrerPolicy: 'no-referrer',
    });
    text = await response.text();
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw new ApiClientError(
      0,
      'network_error',
      'Couldn’t reach Buraq. Check your connection and try again.',
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const code =
      parsed && typeof parsed === 'object' && 'code' in parsed && typeof parsed.code === 'string'
        ? parsed.code
        : 'request_failed';
    const retry = response.headers.get('Retry-After');
    const seconds = retry && /^\d+$/.test(retry)
      ? Number(retry)
      : retry
        ? Math.ceil((Date.parse(retry) - Date.now()) / 1000)
        : undefined;
    throw new ApiClientError(
      response.status,
      code,
      defaultMessageFor(response.status, code, path),
      seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
    );
  }

  return parsed as T;
}

export async function getMe(signal?:AbortSignal): Promise<AccountProfile | null> {
  try {
    return await request<AccountProfile>('/v1/me', { method: 'GET',signal });
  } catch (err) {
    if (err instanceof ApiClientError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export function beginRegister(
  username: string,
  turnstileToken?: string,
): Promise<CeremonyResponse<ServerPublicKeyCreationOptions>> {
  return request('/v1/auth/passkeys/register/options', {
    method: 'POST',
    credentials: 'omit',
    body: JSON.stringify({ username }),
    turnstileToken,
  });
}

export function verifyRegister(
  ceremony: string,
  credential: RegisterCredentialPayload,
): Promise<{ account_id: string }> {
  return request('/v1/auth/passkeys/register/verify', {
    method: 'POST',
    body: JSON.stringify({ ceremony, credential }),
  });
}

export function beginLogin(username?: string): Promise<CeremonyResponse<ServerPublicKeyRequestOptions>> {
  return request('/v1/auth/passkeys/login/options', {
    method: 'POST',
    credentials: 'omit',
    body: JSON.stringify(username ? { username } : {}),
  });
}

export function verifyLogin(
  ceremony: string,
  credential: AssertionCredentialPayload,
): Promise<{ account_id: string }> {
  return request('/v1/auth/passkeys/login/verify', {
    method: 'POST',
    body: JSON.stringify({ ceremony, credential }),
  });
}

export async function listPasskeys(signal?: AbortSignal): Promise<PasskeySummary[]> {
  const data = await request<{ passkeys: PasskeySummary[] }>('/v1/auth/passkeys', { signal });
  return data.passkeys;
}

/** Changes that could lock someone out of their account ask for a passkey first. */
async function authorizeAccountChange(
  change: 'add_passkey' | 'remove_passkey' | 'recovery_code' | 'delete_account',
) {
  const { ceremony, options } = await request<CeremonyResponse<ServerPublicKeyRequestOptions>>(
    '/v1/auth/reauth/options',
    { method: 'POST', body: JSON.stringify({ change }) },
  );
  return { ceremony, credential: await getPasskeyCredential(options) };
}

export async function deletePasskey(id: string): Promise<void> {
  const verification = await authorizeAccountChange('remove_passkey');
  return request(`/v1/auth/passkeys/${encodeURIComponent(id)}/remove`, {
    method: 'POST',
    body: JSON.stringify(verification),
  });
}

export async function beginPasskeyAddition(): Promise<CeremonyResponse<ServerPublicKeyCreationOptions>> {
  const verification = await authorizeAccountChange('add_passkey');
  return request('/v1/auth/passkeys/register/options', {
    method: 'POST',
    body: JSON.stringify({ verification }),
  });
}

export async function createRecoveryCode(): Promise<{ code: string }> {
  const verification = await authorizeAccountChange('recovery_code');
  return request('/v1/auth/recovery', { method: 'POST', body: JSON.stringify(verification) });
}

export function beginRecovery(
  username: string,
  code: string,
  turnstileToken?: string,
): Promise<CeremonyResponse<ServerPublicKeyCreationOptions>> {
  return request('/v1/auth/recovery/options', {
    method: 'POST',
    credentials: 'omit',
    body: JSON.stringify({ username, code }),
    turnstileToken,
  });
}

/**
 * A sign-in started by the command line or the desktop app. The desktop app adds `/desktop` to
 * the address, or `/desktop-new` when the person chose to create an account.
 */
export type CliRequest = {
  purpose: 'login' | 'anonymous' | 'inbox';
  requestId: string;
  desktop?: 'new' | 'existing';
};

export function parseCliRequest(hash: string): CliRequest | null {
  const [purpose, requestId, extra] = hash.slice(1).split('/');
  if (
    (purpose !== 'login' && purpose !== 'anonymous' && purpose !== 'inbox') ||
    !requestId ||
    (extra !== undefined &&
      extra !== 'desktop' &&
      !(purpose === 'login' && extra === 'desktop-new')) ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId)
  ) {
    return null;
  }
  return extra
    ? { purpose, requestId, desktop: extra === 'desktop-new' ? 'new' : 'existing' }
    : { purpose, requestId };
}

export async function findCliRequest(code: string): Promise<CliRequest> {
  const found = await request<{ request_id: string; purpose: CliRequest['purpose'] }>(
    '/v1/auth/cli/lookup',
    { method: 'POST', body: JSON.stringify({ code }), credentials: 'omit', repeatable: true },
  );
  return { purpose: found.purpose, requestId: found.request_id };
}

export function approveCliRequest(
  cli: CliRequest,
  code: string,
  turnstileToken?: string,
): Promise<void> {
  return request('/v1/auth/cli/approve', {
    method: 'POST',
    body: JSON.stringify({ purpose: cli.purpose, request_id: cli.requestId, code }),
    credentials: cli.purpose === 'login' ? 'include' : 'omit',
    turnstileToken,
  });
}

export async function deleteAccount(): Promise<void> {
  const verification = await authorizeAccountChange('delete_account');
  return request('/v1/me/delete', { method: 'POST', body: JSON.stringify(verification) });
}
