// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';
import { marketingOrigin } from '../lib/origins';

type FrameRequest =
  | { operation: 'human'; sitekey: string; action: string; theme: string }
  | { operation: 'checkout'; environment: 'sandbox' | 'live'; token: string; transactionId: string;
      theme: string; displayMode: 'inline' | 'overlay' };

export type IntegrationMessage =
  | { event: 'token'; token: string }
  | { event: 'totals'; subtotal: number; tax: number; total: number; currency: string }
  | { event: 'height'; height: number }
  | { event: 'loaded' | 'completed' | 'closed' | 'failed' };

const origin = new URL(marketingOrigin).origin;

function readMessage(data: unknown): IntegrationMessage | undefined {
  if (!data || typeof data !== 'object') return;
  const value = data as Record<string, unknown>;
  switch (value.event) {
    case 'token':
      if (typeof value.token === 'string' && value.token.length <= 2048) {
        return { event: 'token', token: value.token };
      }
      return;
    case 'height':
      if (typeof value.height === 'number' && Number.isInteger(value.height) &&
          value.height > 0 && value.height <= 1800) {
        return { event: 'height', height: value.height };
      }
      return;
    case 'totals': {
      const { subtotal, tax, total, currency } = value;
      if (typeof subtotal === 'number' && Number.isFinite(subtotal) &&
          typeof tax === 'number' && Number.isFinite(tax) &&
          typeof total === 'number' && Number.isFinite(total) &&
          typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) {
        return { event: 'totals', subtotal, tax, total, currency };
      }
      return;
    }
    case 'loaded':
    case 'completed':
    case 'closed':
    case 'failed':
      return { event: value.event };
  }
}

export function IntegrationFrame({ request, onMessage, className, height }: {
  request: FrameRequest;
  onMessage: (message: IntegrationMessage) => void;
  className?: string;
  height: number | string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const handler = useRef(onMessage);
  handler.current = onMessage;
  const checkout = request.operation === 'checkout';
  const isolated = origin !== window.location.origin;

  useEffect(() => {
    function receive(event: MessageEvent<unknown>) {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow) return;
      const message = readMessage(event.data);
      if (message) handler.current(message);
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);

  if (!isolated) return <p role="alert">This service is unavailable.</p>;

  return (
    <iframe
      ref={frame}
      title={checkout ? 'Secure payment form' : 'Human verification'}
      className={className}
      src={origin + '/integrations/' + request.operation}
      sandbox={'allow-scripts allow-same-origin' +
        (checkout ? ' allow-forms allow-popups allow-popups-to-escape-sandbox' : '')}
      allow={checkout ? 'payment' : undefined}
      style={{ display: 'block', border: 0, width: '100%', height }}
      onLoad={() => frame.current?.contentWindow?.postMessage(request, origin)}
    />
  );
}
