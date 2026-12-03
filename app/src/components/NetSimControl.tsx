// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import { Gauge, SlidersHorizontal, Wifi, WifiOff } from 'lucide-react';
import {
  getNetConfig,
  faults, changeFault,
  isLocalDevHost,
  NET_PRESETS,
  setNetConfig,
  subscribeNetConfig,
  type NetConfig,
  type NetPresetId,
} from '../lib/netSim';

const PRESET_ORDER: Exclude<NetPresetId, 'custom'>[] = [
  'off',
  'crawl',
  'slow3g',
  'fast4g',
  'wifi',
  'fiber',
];

export function NetSimControl() {
  const [seconds, setSeconds] = useState(10);
  const [, refreshFaults] = useState(0);
  useEffect(() => subscribeNetConfig(() => refreshFaults(n => n+1)), []);
  const [config, setConfig] = useState<NetConfig>(getNetConfig);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeNetConfig(() => setConfig(getNetConfig())), []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!isLocalDevHost) return null;

  const active = config.preset !== 'off';
  const label =
    config.preset === 'custom'
      ? `Custom · ${config.uploadMbps}↑ / ${config.downloadMbps}↓ Mbps`
      : config.preset === 'off'
        ? 'Local instant'
        : `${NET_PRESETS[config.preset].shortLabel} · ${config.uploadMbps}↑ / ${config.downloadMbps}↓ Mbps`;

  function updateCustom(patch: Partial<NetConfig>) {
    setNetConfig({ ...config, ...patch, preset: 'custom' });
  }

  return (
    <div className="netsim" ref={rootRef}>
      <button
        type="button"
        className={'netsim-trigger' + (active ? ' active' : '')}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title="Simulated Internet speed for local testing"
      >
        {active ? <Gauge size={14} /> : <WifiOff size={14} />}
        <span>{label}</span>
      </button>

      {open && (
        <div className="netsim-popover" role="dialog" aria-label="Local network speed simulation">
          <div className="netsim-head">
            <Wifi size={15} />
            <strong>Local network speed</strong>
            <small>Dev only</small>
          </div>
          <div className="netsim-presets" role="radiogroup" aria-label="Speed presets">
            {PRESET_ORDER.map((id) => {
              const p = NET_PRESETS[id];
              const selected = config.preset === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={'netsim-option' + (selected ? ' selected' : '')}
                  onClick={() => setNetConfig(id)}
                >
                  <span>{p.label}</span>
                  <small>{p.description}</small>
                </button>
              );
            })}
          </div>
          <div className="netsim-fields">
            <label><input type="checkbox" checked={faults.blackhole} onChange={e => changeFault({ blackhole: e.target.checked })} />Silent blackhole</label>
            <label><input type="checkbox" checked={faults.stalledSender} onChange={e => changeFault({ stalledSender: e.target.checked })} />Stalled sender</label>
            <label>Mid-stream drop (%)<input type="number" min="0" max="100" value={faults.dropPercent} onChange={e => changeFault({ dropPercent: Math.min(100,Math.max(0,Number(e.target.value))) })} /></label>
            <label>Seconds offline<input type="number" min="1" max="3600" value={seconds} onChange={e => setSeconds(Math.min(3600,Math.max(1,Number(e.target.value))))} /></label>
            <button type="button" onClick={() => changeFault({ disconnectedUntil: Date.now()+seconds*1000 })}>Disconnect</button>
            <button type="button" onClick={() => changeFault({},true)}>Switch network</button>
          </div>
          <div className="netsim-custom">
            <div className="netsim-custom-title">
              <SlidersHorizontal size={13} />
              <span>Custom throughput</span>
            </div>
            <div className="netsim-fields">
              <label>
                Upload (Mbps)
                <input
                  type="number"
                  min={0.05}
                  max={1000}
                  step={0.25}
                  value={config.preset === 'off' ? 3 : config.uploadMbps}
                  onChange={(e) => updateCustom({ uploadMbps: Number(e.target.value) })}
                />
              </label>
              <label>
                Download (Mbps)
                <input
                  type="number"
                  min={0.05}
                  max={1000}
                  step={0.5}
                  value={config.preset === 'off' ? 8 : config.downloadMbps}
                  onChange={(e) => updateCustom({ downloadMbps: Number(e.target.value) })}
                />
              </label>
              <label>
                RTT (ms)
                <input
                  type="number"
                  min={0}
                  max={3000}
                  step={10}
                  value={config.preset === 'off' ? 90 : config.latencyMs}
                  onChange={(e) => updateCustom({ latencyMs: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
