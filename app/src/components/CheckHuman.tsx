// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState } from 'react';
import { IntegrationFrame } from './IntegrationFrame';

export const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;
/** The server only accepts a check made for the same action. */
export type CheckAction = 'send' | 'register' | 'recover' | 'cli';

export function CheckHuman({ action, onToken }: { action: CheckAction; onToken: (t: string) => void }) {
  const [failed, setFailed] = useState(false);
  if (!siteKey) return null;
  return (
    <div className="human-check">
      <IntegrationFrame
        request={{ operation: 'human', sitekey: siteKey, action, theme: document.documentElement.dataset.theme ?? 'light' }}
        height={66}
        onMessage={(message) => {
          if (message.event === 'token') {
            setFailed(false);
            onToken(message.token);
          } else if (message.event === 'failed') {
            setFailed(true);
            onToken('');
          }
        }}
      />
      {failed && <p role="alert">Verification could not load. Check your connection and try again.</p>}
    </div>
  );
}
