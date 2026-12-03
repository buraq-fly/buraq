// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
export interface ServerPublicKeyCreationOptions {
  publicKey: {
    rp: PublicKeyCredentialRpEntity;
    user: {
      id: string;
      name: string;
      displayName: string;
    };
    challenge: string;
    pubKeyCredParams: PublicKeyCredentialParameters[];
    timeout?: number;
    excludeCredentials?: Array<{
      id: string;
      type: PublicKeyCredentialType;
      transports?: AuthenticatorTransport[];
    }>;
    authenticatorSelection?: AuthenticatorSelectionCriteria;
    attestation?: AttestationConveyancePreference;
    extensions?: AuthenticationExtensionsClientInputs;
  };
}

export interface ServerPublicKeyRequestOptions {
  publicKey: {
    challenge: string;
    timeout?: number;
    rpId?: string;
    allowCredentials?: Array<{
      id: string;
      type: PublicKeyCredentialType;
      transports?: AuthenticatorTransport[];
    }>;
    userVerification?: UserVerificationRequirement;
    extensions?: AuthenticationExtensionsClientInputs;
  };
  mediation?: CredentialMediationRequirement;
}

export interface RegisterCredentialPayload {
  id: string;
  rawId: string;
  type: string;
  response: {
    attestationObject: string;
    clientDataJSON: string;
    transports?: AuthenticatorTransport[];
  };
  extensions: AuthenticationExtensionsClientOutputs;
}

export interface AssertionCredentialPayload {
  id: string;
  rawId: string;
  type: string;
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle: string | null;
  };
  extensions: AuthenticationExtensionsClientOutputs;
}

const KNOWN_TRANSPORTS = new Set<string>([
  'usb',
  'nfc',
  'ble',
  'internal',
  'hybrid',
  'smart-card',
  'test',
]);

export function base64UrlToBuffer(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function bufferToBase64Url(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator.credentials !== 'undefined' &&
    typeof navigator.credentials.create === 'function' &&
    typeof navigator.credentials.get === 'function'
  );
}

export async function isConditionalMediationAvailable(): Promise<boolean> {
  if (!isPasskeySupported()) return false;
  if (typeof PublicKeyCredential.isConditionalMediationAvailable !== 'function') {
    return false;
  }
  try {
    return await PublicKeyCredential.isConditionalMediationAvailable();
  } catch {
    return false;
  }
}

export async function createPasskeyCredential(
  serverOptions: ServerPublicKeyCreationOptions,
  signal?: AbortSignal,
): Promise<RegisterCredentialPayload> {
  const pk = serverOptions.publicKey;
  const publicKey: PublicKeyCredentialCreationOptions = {
    rp: pk.rp,
    user: {
      id: base64UrlToBuffer(pk.user.id),
      name: pk.user.name,
      displayName: pk.user.displayName,
    },
    challenge: base64UrlToBuffer(pk.challenge),
    pubKeyCredParams: pk.pubKeyCredParams,
    timeout: pk.timeout,
    excludeCredentials: pk.excludeCredentials?.map((item) => ({
      id: base64UrlToBuffer(item.id),
      type: item.type,
      transports: item.transports,
    })),
    authenticatorSelection: pk.authenticatorSelection,
    attestation: pk.attestation,
    extensions: pk.extensions,
  };

  const cred = (await navigator.credentials.create({
    publicKey,
    signal,
  })) as PublicKeyCredential | null;

  if (!cred) {
    throw new DOMException('No credential returned', 'NotAllowedError');
  }

  const response = cred.response as AuthenticatorAttestationResponse;
  const rawTransports =
    typeof response.getTransports === 'function' ? response.getTransports() : undefined;
  const transports = rawTransports?.filter((t): t is AuthenticatorTransport =>
    KNOWN_TRANSPORTS.has(t),
  );

  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: cred.type,
    response: {
      attestationObject: bufferToBase64Url(response.attestationObject),
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      ...(transports && transports.length > 0 ? { transports } : {}),
    },
    extensions:
      typeof cred.getClientExtensionResults === 'function'
        ? cred.getClientExtensionResults()
        : {},
  };
}

export async function getPasskeyCredential(
  serverOptions: ServerPublicKeyRequestOptions,
  opts?: { mediation?: CredentialMediationRequirement; signal?: AbortSignal },
): Promise<AssertionCredentialPayload> {
  const pk = serverOptions.publicKey;
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToBuffer(pk.challenge),
    timeout: pk.timeout,
    rpId: pk.rpId,
    allowCredentials: pk.allowCredentials?.map((item) => ({
      id: base64UrlToBuffer(item.id),
      type: item.type,
      transports: item.transports,
    })),
    userVerification: pk.userVerification,
    extensions: pk.extensions,
  };

  const cred = (await navigator.credentials.get({
    publicKey,
    mediation: opts?.mediation,
    signal: opts?.signal,
  })) as PublicKeyCredential | null;

  if (!cred) {
    throw new DOMException('No credential returned', 'NotAllowedError');
  }

  const response = cred.response as AuthenticatorAssertionResponse;
  const userHandle =
    response.userHandle && response.userHandle.byteLength > 0
      ? bufferToBase64Url(response.userHandle)
      : null;

  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: cred.type,
    response: {
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      signature: bufferToBase64Url(response.signature),
      userHandle,
    },
    extensions:
      typeof cred.getClientExtensionResults === 'function'
        ? cred.getClientExtensionResults()
        : {},
  };
}

export interface MappedWebAuthnError {
  kind: 'aborted' | 'cancelled' | 'error';
  message: string;
}

export function mapWebAuthnError(err: unknown): MappedWebAuthnError {
  if (err instanceof DOMException) {
    switch (err.name) {
      case 'AbortError':
        return { kind: 'aborted', message: '' };
      case 'NotAllowedError':
        return {
          kind: 'cancelled',
          message: 'Passkey prompt was cancelled or timed out. Ready whenever you want to try again.',
        };
      case 'InvalidStateError':
        return {
          kind: 'error',
          message: 'This device already holds a passkey for that account.',
        };
      case 'SecurityError':
        return {
          kind: 'error',
          message:
            'Open the app on its configured account domain to use this passkey.',
        };
      case 'NotSupportedError':
        return {
          kind: 'error',
          message: 'Your browser or authenticator does not support passkeys for this action.',
        };
      default:
        return {
          kind: 'error',
          message: err.message || 'Could not complete the passkey request on this device.',
        };
    }
  }
  return {
    kind: 'error',
    message: 'Could not complete the passkey request. Please try again.',
  };
}
