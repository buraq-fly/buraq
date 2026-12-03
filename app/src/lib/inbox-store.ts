// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
export interface InboxDevice { accountId: string; deviceId: string; secret: string; public_key: string; fingerprint: string }
function database(): Promise<IDBDatabase> {
  return new Promise((resolve,reject)=>{
    const r=indexedDB.open('buraq-inbox',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('device');
    r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error);
  });
}
/** Reads `key`, or writes it when `value` is given (`null` deletes). */
async function slot<T>(key: string, value?: T | null): Promise<T | undefined> {
  const db=await database();
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('device',value===undefined?'readonly':'readwrite');
      const store=tx.objectStore('device');
      const request=value===undefined?store.get(key):value===null?store.delete(key):store.put(value,key);
      tx.oncomplete=()=>resolve(value===undefined?request.result as T|undefined:undefined);
      tx.onerror=()=>reject(tx.error); tx.onabort=()=>reject(tx.error);
    });
  } finally {db.close();}
}
/**
 * This browser's inbox key for one account. Each account keeps its own, so signing out and back
 * in, or switching accounts, never replaces a key that messages are already sealed for.
 */
export async function deviceStore(accountId: string, value?: InboxDevice | null): Promise<InboxDevice | undefined> {
  const key = 'device:' + accountId;
  if (value !== undefined) return slot<InboxDevice>(key, value);
  const kept = await slot<InboxDevice>(key);
  if (kept) return kept;
  // Earlier versions kept a single key under 'current'.
  const legacy = await slot<InboxDevice>('current');
  if (legacy?.accountId !== accountId) return undefined;
  await slot(key, legacy);
  await slot('current', null);
  return legacy;
}

/** Device keys someone was verified with on this browser. */
export interface Pin { handle: string; keys: string[]; verified_unix: number }
export type Pins = Record<string, Pin>;
/** Pins of the signed-in account, by contact account id. They never leave this browser. */
export const pinStore = (accountId: string, value?: Pins | null) => slot<Pins>('verified:' + accountId, value);
/**
 * Each own handle, with the account it named when contacts were verified under it. Handles never
 * change hands while their account exists, so another account behind the same handle later means
 * the service is not describing the account these pins belong to.
 */
export const ownerStore = (value?: Record<string, string> | null) => slot<Record<string, string>>('owners', value);
