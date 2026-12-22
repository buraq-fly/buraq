// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { Dropdown } from '../components/Dropdown';
import { PassphraseInput } from '../components/PassphraseInput';

export type CustomUnit = 'minutes' | 'hours' | 'days';
export const UNIT_MINUTES: Record<CustomUnit, number> = { minutes: 1, hours: 60, days: 1440 };
const UNITS: { value: CustomUnit; label: string }[] = [
  { value: 'minutes', label: 'Minutes' },
  { value: 'hours', label: 'Hours' },
  { value: 'days', label: 'Days' },
];
export type Mode = 'preset' | 'custom';

interface Expiry {
  mode: Mode;
  onMode: (mode: Mode) => void;
  /** The chosen preset, in minutes. */
  preset: number | undefined;
  onPreset: (minutes: number) => void;
  choices: { value: string; label: string }[];
  amount: string;
  onAmount: (amount: string) => void;
  unit: CustomUnit;
  onUnit: (unit: CustomUnit) => void;
  /** What the typed amount comes to, and whether it is within the limits. */
  minutes: number;
  valid: boolean;
  min: number;
  max: number;
}
interface Downloads {
  mode: Mode;
  onMode: (mode: Mode) => void;
  preset: number | undefined;
  onPreset: (count: number) => void;
  choices: { value: string; label: string }[];
  count: string;
  onCount: (count: string) => void;
  parsed: number;
  valid: boolean;
  max: number;
  unlimited: (count: number) => boolean;
  label: (count: number) => string;
}

/** Splits minutes into the largest whole unit, to fill the custom fields with. */
export function asCustom(minutes: number): [string, CustomUnit] {
  if (minutes >= 1440 && minutes % 1440 === 0) return [String(minutes / 1440), 'days'];
  if (minutes >= 60 && minutes % 60 === 0) return [String(minutes / 60), 'hours'];
  return [String(minutes), 'minutes'];
}

/**
 * What the link allows: how long it stays open, how many downloads, and a passphrase. Web and
 * desktop share this, so neither can lose a choice the other one has.
 */
export function Terms({ id, expiry, downloads, passphrase, onPassphrase, duration, children }: {
  /** Keeps field ids apart when both apps' screens are in one document. */
  id: string;
  expiry: Expiry;
  downloads: Downloads;
  passphrase: string;
  onPassphrase: (passphrase: string) => void;
  duration: (minutes: number) => string;
  children?: ReactNode;
}) {
  const back = (field: string, reset: () => void) => (
    <button
      type="button"
      id={field}
      className="icon-button"
      aria-label="Back to the usual choices"
      title="Back to the usual choices"
      onClick={reset}
    >
      <X size={16} aria-hidden="true" />
    </button>
  );
  return (
    <>
      <div className="terms" data-tour="ticket-fields">
        <div className="term">
          <label htmlFor={id + 'transfer-expiry'}>Open for</label>
          {expiry.mode === 'custom' ? (
            <div className="term-custom">
              <input
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                autoFocus
                aria-label="Custom expiry amount"
                aria-invalid={!expiry.valid}
                aria-describedby={id + 'expiry-hint'}
                value={expiry.amount}
                onChange={(e) => expiry.onAmount(e.target.value)}
              />
              <Dropdown
                label="Custom expiry unit"
                minWidth={140}
                value={expiry.unit}
                options={UNITS.filter(({ value }) => value !== 'days' || expiry.max >= 1440)}
                onChange={expiry.onUnit}
              />
              {back(id + 'transfer-expiry', () => expiry.onMode('preset'))}
            </div>
          ) : (
            expiry.preset !== undefined && (
              <Dropdown
                id={id + 'transfer-expiry'}
                label="Open for"
                minWidth={170}
                value={String(expiry.preset)}
                options={expiry.choices}
                onChange={(value) => {
                  if (value === 'custom') return expiry.onMode('custom');
                  expiry.onMode('preset');
                  expiry.onPreset(Number(value));
                }}
              />
            )
          )}
        </div>
        <div className="term">
          <label htmlFor={id + 'transfer-downloads'}>Downloads</label>
          {downloads.mode === 'custom' ? (
            <div className="term-custom">
              <input
                type="number"
                min={1}
                max={downloads.max}
                step={1}
                inputMode="numeric"
                autoFocus
                aria-label="Custom download limit"
                aria-invalid={!downloads.valid}
                aria-describedby={id + 'downloads-hint'}
                value={downloads.count}
                onChange={(e) => downloads.onCount(e.target.value)}
              />
              {back(id + 'transfer-downloads', () => downloads.onMode('preset'))}
            </div>
          ) : (
            downloads.preset !== undefined && (
              <Dropdown
                id={id + 'transfer-downloads'}
                label="Downloads"
                minWidth={170}
                value={String(downloads.preset)}
                options={downloads.choices}
                onChange={(value) => {
                  if (value === 'custom') {
                    const from = downloads.preset ?? 0;
                    if (!downloads.unlimited(from) && from > 0) downloads.onCount(String(from));
                    return downloads.onMode('custom');
                  }
                  downloads.onMode('preset');
                  downloads.onPreset(Number(value));
                }}
              />
            )
          )}
        </div>
        <div className="term">
          <label htmlFor={id + 'send-passphrase'}>Passphrase</label>
          <PassphraseInput
            id={id + 'send-passphrase'}
            autoComplete="new-password"
            placeholder="Optional"
            value={passphrase}
            onChange={(e) => onPassphrase(e.target.value)}
          />
        </div>
      </div>
      {expiry.mode === 'custom' && (
        <p id={id + 'expiry-hint'} className={'term-hint' + (expiry.valid ? '' : ' invalid')}>
          {expiry.valid
            ? `Open for ${duration(expiry.minutes)}. Anything from ${duration(expiry.min)} to ${duration(expiry.max)} works.`
            : `Choose between ${duration(expiry.min)} and ${duration(expiry.max)}.`}
        </p>
      )}
      {downloads.mode === 'custom' && (
        <p id={id + 'downloads-hint'} className={'term-hint' + (downloads.valid ? '' : ' invalid')}>
          {downloads.valid
            ? `Allows ${downloads.label(downloads.parsed)}. Anything from 1 to ${downloads.max.toLocaleString()} works.`
            : `Choose between 1 and ${downloads.max.toLocaleString()} downloads.`}
        </p>
      )}
      {children}
    </>
  );
}

export type Route = 'link' | 'nearby';

/** How the letter travels. Nearby sits beside the link as an equal, because it still works with no internet. */
export function RouteChoice({ value, onChange, linkOff }: {
  value: Route;
  onChange: (route: Route) => void;
  /** Why a link is not possible just now. */
  linkOff?: string;
}) {
  const routes: [Route, string, string][] = [
    ['link', 'By link', linkOff ?? 'Anyone, anywhere'],
    ['nearby', 'Nearby', 'Same Wi-Fi, no internet'],
  ];
  return (
    <div className="route" role="radiogroup" aria-label="How to send" data-route={value} data-tour="route">
      {routes.map(([route, name, about]) => (
        <label key={route}>
          <input type="radio" name="route" value={route} checked={value === route} disabled={route === 'link' && !!linkOff} onChange={() => onChange(route)} />
          <strong>{name}</strong>
          <span>{about}</span>
        </label>
      ))}
      <i aria-hidden="true" />
    </div>
  );
}
