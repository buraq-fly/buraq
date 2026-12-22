// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { CSSProperties } from 'react';
import '../styles/pricing.css';

/** A figure whose digits turn over when it changes. */
export function Roll({ value }: { value: string }) {
  const places = [...value];
  return (
    <span className="roll">
      <span className="visually-hidden">{value}</span>
      {places.map((char, i) => {
        // Keyed from the right, so units stay units when a digit is added.
        const key = places.length - i;
        if (!/\d/.test(char))
          return (
            <span key={key} aria-hidden="true">
              {char}
            </span>
          );
        return (
          <span key={key} className="roll-place" aria-hidden="true">
            <span className="roll-size">{char}</span>
            <span className="roll-reel" style={{ '--digit': char } as CSSProperties}>
              {'0123456789'.split('').map((digit) => (
                <i key={digit}>{digit}</i>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}
