// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { Lanternwing } from './Lanternwing';
import './view-loading.css';

export function ViewLoading({ label, compact = false }: { label: string; compact?: boolean }) {
  return (
    <div className="view-loading" data-compact={compact || undefined} role="status">
      <Lanternwing mode="preparing" />
      <span>{label}</span>
    </div>
  );
}
