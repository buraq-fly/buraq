// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { FolderOpen, Plus } from 'lucide-react';

const PARCEL =
  'M80 88 C83 101 94 109 94 121 C94 132 86 140 80 147 C74 140 66 132 66 121 C66 109 77 101 80 88 Z';

/** The Lanternwing's parcel, unlit until there is something to carry. */
export function Parcel({ lit }: { lit: boolean }) {
  return (
    <svg className={'parcel' + (lit ? ' lit' : '')} viewBox="56 78 48 78" aria-hidden="true">
      <path className="parcel-light" d={PARCEL} />
      <path className="parcel-shell" d={PARCEL} />
    </svg>
  );
}

export function DropPanel({ limit, onFiles, onFolder }: {
  limit?: string;
  onFiles: () => void;
  onFolder: () => void;
}) {
  return (
    <div className="dropzone">
      <div className="drop-actions">
        <button className="primary picker" onClick={onFiles}>
          <Plus size={20} />
          Choose files
        </button>
        <button className="picker-second" onClick={onFolder}>
          <FolderOpen size={17} />
          Folder
        </button>
      </div>
      <small>{limit && `Up to ${limit}. `}Encrypted on this device before it leaves.</small>
    </div>
  );
}
