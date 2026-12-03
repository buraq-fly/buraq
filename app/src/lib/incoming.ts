// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
/** Files as people bring them in: dropped, pasted or picked. */

/** Folder files carry their path, the way the browser's own folder picker sets it. */
function withPath(file: File, path: string): File {
  Object.defineProperty(file, 'webkitRelativePath', { value: path, configurable: true });
  return file;
}

function readEntries(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const found: FileSystemEntry[] = [];
  return new Promise((resolve, reject) => {
    // Browsers hand over about a hundred at a time, and an empty batch at the end.
    const next = () =>
      reader.readEntries((batch) => {
        if (!batch.length) return resolve(found);
        found.push(...batch);
        next();
      }, reject);
    next();
  });
}

async function walk(entry: FileSystemEntry, into: File[]): Promise<void> {
  if (entry.isDirectory) {
    for (const child of await readEntries(entry as FileSystemDirectoryEntry)) await walk(child, into);
    return;
  }
  const file = await new Promise<File>((resolve, reject) =>
    (entry as FileSystemFileEntry).file(resolve, reject),
  );
  const path = entry.fullPath.replace(/^\//, '');
  into.push(path.includes('/') ? withPath(file, path) : file);
}

/** Everything in a drop, folders included. Call it inside the drop handler, before any await. */
export function dropped(data: DataTransfer): Promise<File[]> {
  const entries = Array.from(data.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  const plain = Array.from(data.files);
  if (!entries.some((entry) => entry?.isDirectory)) return Promise.resolve(plain);
  return (async () => {
    const files: File[] = [];
    for (const entry of entries) if (entry) await walk(entry, files);
    return files;
  })();
}

/** Pasted files. Screenshots all arrive as image.png, so they get a name of their own. */
export function pasted(data: DataTransfer): File[] {
  return Array.from(data.files).map((file, index) => {
    if (!/^image\.\w+$/i.test(file.name)) return file;
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const stamp =
      `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ` +
      `${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
    const extension = file.name.slice(file.name.lastIndexOf('.'));
    const name = `Pasted ${stamp}${index ? ` (${index + 1})` : ''}${extension}`;
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}

const identity = (f: File) => [f.webkitRelativePath || f.name, f.size, f.lastModified].join('\0');

/** Adds new files after the ones already chosen, without repeating any. */
export function merge(current: File[], more: File[]): File[] {
  const known = new Set(current.map(identity));
  return [...current, ...more.filter((f) => !known.has(identity(f)) && known.add(identity(f)))];
}

export const carriesFiles = (data: DataTransfer | null) => !!data && Array.from(data.types).includes('Files');
