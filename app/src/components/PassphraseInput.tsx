// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState, type ComponentPropsWithoutRef } from 'react';
import { Eye, EyeOff } from 'lucide-react';

type Props = Omit<ComponentPropsWithoutRef<'input'>, 'type'> & { id: string };

export function PassphraseInput({ id, ...props }: Props) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="passphrase-field">
      <input
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        {...props}
        id={id}
        type={visible ? 'text' : 'password'}
      />
      <button
        type="button"
        className="icon-button"
        aria-label={visible ? 'Hide passphrase' : 'Show passphrase'}
        aria-controls={id}
        onClick={() => setVisible((shown) => !shown)}
      >
        {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}
