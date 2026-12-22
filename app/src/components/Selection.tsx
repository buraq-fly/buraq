// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState } from 'react';
import { ChevronDown, File, FolderOpen, Plus, X } from 'lucide-react';
import { humanSize } from '../lib/transfers';

const KINDS: [RegExp, string, string][] = [
  [/\.(jpe?g|png|gif|webp|heic|heif|avif|tiff?|bmp|raw|cr2|nef|arw|dng|svg)$/i, 'photo', 'photos'],
  [/\.(mp4|mov|m4v|mkv|avi|webm|wmv|mts|m2ts|3gp)$/i, 'video', 'videos'],
  [/\.(mp3|wav|flac|aac|m4a|ogg|opus|aiff?)$/i, 'song', 'audio files'],
  [/\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|txt|md|rtf|csv|pages|numbers|key)$/i, 'document', 'documents'],
];
const count = new Intl.NumberFormat();
const files = (n: number) => `${count.format(n)} ${n === 1 ? 'file' : 'files'}`;

/** "820 photos, 300 videos and 128 others", so a folder can be judged without opening it. */
function makeup(list: File[]) {
  const tally = new Map<string, number>();
  for (const f of list) {
    const kind = KINDS.find(([test]) => test.test(f.name));
    const key = kind ? kind[2] : 'others';
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const parts = [...tally].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${count.format(n)} ${kind}`);
  if (parts.length < 2) return '';
  return parts.length === 2 ? parts.join(' and ') : `${parts.slice(0, 2).join(', ')} and ${parts.slice(2).length > 1 ? 'more' : parts[2]}`;
}

interface Group {
  key: string;
  files: File[];
  size: number;
}

/** Folders become one line each and loose files stay visible, so a huge selection still reads at a glance. */
function group(list: File[]): Group[] {
  const map = new Map<string, Group>();
  for (const f of list) {
    const path = f.webkitRelativePath;
    const key = path.includes('/') ? path.slice(0, path.indexOf('/')) + '/' : '\0' + path + f.name + f.size;
    const g = map.get(key) ?? { key, files: [], size: 0 };
    g.files.push(f);
    g.size += f.size;
    map.set(key, g);
  }
  return [...map.values()];
}

const SHOWN = 5;

/** One name for everything chosen: the file, the folder, or how many there are. */
export function selectionName(list: File[]) {
  if (list.length === 1) return list[0].name;
  const groups = group(list);
  return groups.length === 1 ? groups[0].key.slice(0, -1) : files(list.length);
}

export function Selection({ list, titleId, onRemove, onAdd, onClear }: {
  list: File[];
  titleId: string;
  onRemove: (gone: File[]) => void;
  onAdd: () => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const groups = group(list);
  const folders = groups.filter((g) => g.key.endsWith('/'));
  const loose = groups.filter((g) => !g.key.endsWith('/'));
  const looseShown = all ? loose : loose.slice(0, Math.max(SHOWN - folders.length, 3));
  const size = list.reduce((sum, f) => sum + f.size, 0);

  return (
    <div className="selection">
      <div className="sheet-head">
        <div>
          <h1 id={titleId}>{selectionName(list)}</h1>
          <p>
            {humanSize(size)}
            {list.length > 1 && `, ${files(list.length)} sent as one ZIP`}
          </p>
        </div>
        <div className="sheet-tools">
          <button type="button" className="plain" onClick={onAdd}>
            <Plus size={16} aria-hidden="true" />
            Add more
          </button>
          <button type="button" className="icon-button" aria-label="Clear the paper" title="Clear the paper" onClick={onClear}>
            <X size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
      {list.length > 1 && (
      <ul className="file-list">
        {folders.map((g) => {
          const name = g.key.slice(0, -1);
          const expanded = open === g.key;
          const biggest = expanded ? [...g.files].sort((a, b) => b.size - a.size).slice(0, 8) : [];
          return (
            <li key={g.key} className="folder-row">
              <div className="file-row">
                <FolderOpen size={18} />
                <button
                  className="folder-name"
                  aria-expanded={expanded}
                  onClick={() => setOpen(expanded ? null : g.key)}
                >
                  <span>{name}</span>
                  <small>
                    {files(g.files.length)}
                    {makeup(g.files) && ` · ${makeup(g.files)}`}
                  </small>
                  <ChevronDown size={15} aria-hidden="true" />
                </button>
                <small>{humanSize(g.size)}</small>
                <button className="icon-button" aria-label={'Remove ' + name} onClick={() => onRemove(g.files)}>
                  <X size={16} />
                </button>
              </div>
              {expanded && (
                <ul className="folder-peek">
                  {biggest.map((f) => (
                    <li key={f.webkitRelativePath}>
                      <span>{f.webkitRelativePath.slice(g.key.length)}</span>
                      <small>{humanSize(f.size)}</small>
                    </li>
                  ))}
                  {g.files.length > biggest.length && (
                    <li className="folder-more">
                      The largest {biggest.length} of {files(g.files.length)}. The rest travel with them.
                    </li>
                  )}
                </ul>
              )}
            </li>
          );
        })}
        {looseShown.map(({ key, files: [f] }) => (
          <li key={key}>
            <div className="file-row">
              <File size={18} />
              <span>{f.name}</span>
              <small>{humanSize(f.size)}</small>
              <button className="icon-button" aria-label={'Remove ' + f.name} onClick={() => onRemove([f])}>
                <X size={16} />
              </button>
            </div>
          </li>
        ))}
      </ul>
      )}
      {loose.length > looseShown.length && (
        <button className="plain selection-more" onClick={() => setAll(true)}>
          Show {count.format(loose.length - looseShown.length)} more
        </button>
      )}
    </div>
  );
}
