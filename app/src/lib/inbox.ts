// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { ApiClientError, getMe, request, type AccountProfile } from './api';
import { CryptoStream } from './crypto';
import { deviceStore, pinStore, type InboxDevice } from './inbox-store';
import { apiOrigin, receiveOrigin } from './origins';
import { getPasskeyCredential, type ServerPublicKeyRequestOptions } from './webauthn';
import type { Check, Outcome } from '../inbox/model';
export type Policy='requests'|'approved_only'|'self_only'|'anyone'|'off';
export interface InboxItem { delivery_id:string; transfer_id:string; sender_account_id:string; sender_handle:string; sender_device_id?:string; sender_device_key?:string; is_self:boolean; state:'inbox'|'request'; read_unix:number|null; created_unix:number; expires_unix:number; max_downloads:number; download_count:number; envelope:unknown; ciphertext?:string }
export interface OpenItem { fragment:string; passphrase_required:boolean; filename:string|null; metadata:{total_plaintext_size:number}|null; sender_confirmed?:boolean }
export interface InboxList {items:InboxItem[];unread_count:number;requests_count:number;unacknowledged_devices:number;policy:Policy}
export interface DeviceInfo {device_id:string;label:string;fingerprint:string;client_kind:string;unacknowledged:boolean;created_unix:number;last_seen_unix:number}
export interface Settings {policy:Policy;approved:{handle:string}[];blocked:{handle:string}[]}
/** A name people recognise in their device list, such as "Firefox on Linux". */
function browserLabel() {
  const ua=navigator.userAgent;
  const browser=/Edg\//.test(ua)?'Edge':/Firefox\//.test(ua)?'Firefox':/OPR\//.test(ua)?'Opera':/Chrome\//.test(ua)?'Chrome':/Safari\//.test(ua)?'Safari':'Browser';
  const system=/iPhone/.test(ua)?'iPhone':/iPad/.test(ua)?'iPad':/Android/.test(ua)?'Android':/Windows/.test(ua)?'Windows':/Mac OS X/.test(ua)?'Mac':/CrOS/.test(ua)?'ChromeOS':/Linux/.test(ua)?'Linux':'';
  return system?`${browser} on ${system}`:browser;
}
export const mutate=<T=void>(path:string,method='POST',body?:unknown)=>request<T>(path,{method,body:body===undefined?undefined:JSON.stringify(body)});
const deviceLock = 'buraq-inbox-device';
export async function registeredDevice(me: AccountProfile): Promise<InboxDevice | undefined> {
  const device = await deviceStore(me.account_id);
  return device?.deviceId ? device : undefined;
}

export interface InboxEnrollment {
  ceremony: string;
  options: ServerPublicKeyRequestOptions;
}

export async function verifyInboxEnrollment({ ceremony, options }: InboxEnrollment) {
  const credential = await getPasskeyCredential(options);
  return mutate<{ device_id: string }>('/v1/inbox/devices/verify', 'POST', { ceremony, credential });
}

export async function ensureDevice(me:AccountProfile):Promise<InboxDevice> {
  return navigator.locks.request(deviceLock,async()=>{
    let device=await deviceStore(me.account_id);

    // A refresh can be queued in another tab whose account view is now stale.
    if ((await getMe())?.account_id !== me.account_id) {
      throw new Error('Your sign-in changed. Refresh the page to open your inbox.');
    }
    if(device?.accountId!==me.account_id) {
      const crypto=new CryptoStream();
      try {device={...await crypto.call<{secret:string;public_key:string;fingerprint:string}>('inboxGenerateKeypair'),accountId:me.account_id,deviceId:''};}
      finally {crypto.close();}
      await deviceStore(me.account_id,device);
    } else {
      // The public key always follows from the secret, so a key saved in an older form is renewed.
      const crypto=new CryptoStream();
      let current:{public_key:string;fingerprint:string};
      try {current=await crypto.call<{public_key:string;fingerprint:string}>('inboxDevicePublic',{secret:device.secret});}
      finally {crypto.close();}
      if(current.public_key!==device.public_key){device={...device,...current,deviceId:''};await deviceStore(me.account_id,device);}
    }
    if(!device) throw new Error('Could not prepare this browser’s inbox.');
    const listed = await request<{ devices: { device_id: string; public_key: string }[] }>('/v1/inbox/devices');
    const existing = listed.devices.find((row) => row.public_key === device?.public_key);
    const deviceId = existing?.device_id ?? (await verifyInboxEnrollment(
      await mutate<InboxEnrollment>('/v1/inbox/devices/options', 'POST', {
        public_key: device.public_key, label: browserLabel(), client_kind: 'web',
      }),
    )).device_id;
    device.deviceId = deviceId;
    await deviceStore(me.account_id, device);
    return device;
  });
}
async function clearStoredDevice(accountId: string) {
  const device = await deviceStore(accountId);
  if (device) {
    // The verifier may have installed the key even if the browser lost its reply.
    const deviceId = device.deviceId || (await request<{ devices: { device_id: string; public_key: string }[] }>(
      '/v1/inbox/devices',
    )).devices.find((item) => item.public_key === device.public_key)?.device_id;
    if (deviceId) {
      try {
        await mutate(`/v1/inbox/devices/${deviceId}`, 'DELETE');
      } catch (error) {
        if (!(error instanceof ApiClientError) || error.status !== 404) throw error;
      }
    }
  }
  await deviceStore(accountId, null);
}

/** Removes this browser from the account's inbox and deletes its key here. */
export function clearDevice(accountId: string) {
  return navigator.locks.request(deviceLock, () => clearStoredDevice(accountId));
}

export const listInbox=(device:InboxDevice)=>request<InboxList>(`/v1/inbox?device_id=${device.deviceId}`);
export async function openItem(device:InboxDevice,item:InboxItem,engine?:CryptoStream):Promise<OpenItem|null> {
  if(!item.ciphertext) return null;
  const crypto=engine??new CryptoStream();
  try { return await crypto.call<OpenItem>('inboxOpenItem',{secret:device.secret,ciphertext:item.ciphertext,transferId:item.transfer_id,senderId:item.sender_account_id,recipientId:device.accountId,deviceId:device.deviceId,envelope:item.envelope,senderKey:item.sender_device_key}); }
  finally {if(!engine)crypto.close();}
}
export const itemLink=(item:InboxItem,opened:OpenItem)=>`${receiveOrigin}/t/${item.transfer_id}#${opened.fragment}`;
/** The server leaves `devices` out when the list is empty. */
export interface Lookup { recipients:{handle:string;available:boolean;account_id?:string;devices?:{device_id:string;public_key:string}[]}[] }
const lookup=(me:AccountProfile,handles:string[])=>{
  const normalized=[...new Set(handles.map(h=>h==='self'?me.username:h.trim().replace(/^@/,'').toLowerCase()))];
  if(!normalized.length) throw new Error('Choose at least one recipient.');
  return mutate<Lookup>('/v1/inbox/lookup','POST',{handles:normalized}).then(reply=>({recipients:reply.recipients.map(r=>({...r,devices:r.devices??[]}))}));
};
/** Whether each handle can take a delivery. The answer is the same for every reason it cannot. */
export async function checkRecipients(me:AccountProfile,handles:string[]):Promise<Check[]> {
  const reply=await lookup(me,handles);
  return reply.recipients.map(r=>({handle:r.handle,available:r.available,own:r.handle===me.username,devices:r.handle===me.username?r.devices.length:0}));
}
/**
 * Seals the link key for each recipient's devices, then delivers. People verified in this browser
 * get it only on their verified devices unless `includeNew` is set. With this browser's own inbox
 * key, envelopes are sealed so recipients can confirm the sending device.
 */
export async function deliver(me:AccountProfile,id:string,fragment:string,handles:string[],includeNew=false):Promise<Outcome[]> {
  const found=await lookup(me,handles);
  const ready=found.recipients.filter(r=>r.available&&r.account_id);
  const missed:Outcome[]=found.recipients.filter(r=>!r.available||!r.account_id).map(r=>({handle:r.handle,status:'unavailable'}));
  if(!ready.length) return missed;
  const [device,verified]=await Promise.all([deviceStore(me.account_id),pinStore(me.account_id).catch(()=>undefined)]);
  const own=device?.deviceId?device:undefined;
  const crypto=new CryptoStream();
  try {
    const deliveries=[];
    const heldBack=new Set<string>();
    for(const r of ready) {
      const pinned=verified?.[r.account_id!]?.keys??null;
      const picked=await crypto.call<{seal_to:string[];held_back:string[]}>('inboxSelectDevices',{pinned,current:r.devices.map(d=>d.public_key),includeNew});
      if(picked.held_back.length) {
        heldBack.add(r.handle);
        if(!picked.seal_to.length) {missed.push({handle:r.handle,status:'unavailable',heldBack:true});continue;}
      }
      const envelopes=[];
      for(const d of r.devices.filter(d=>picked.seal_to.includes(d.public_key))) envelopes.push({device_id:d.device_id,ciphertext:await crypto.call<string>('inboxSealKey',{fragment,publicKey:d.public_key,transferId:id,senderId:me.account_id,recipientId:r.account_id,deviceId:d.device_id,senderSecret:own?.secret})});
      deliveries.push({handle:r.handle,envelopes});
    }
    if(!deliveries.length) return missed;
    const reply=await mutate<{results:Outcome[]}>(`/v1/transfers/${id}/deliveries`,'POST',{deliveries,sender_device_id:own?.deviceId});
    return [...reply.results.map(o=>heldBack.has(o.handle)?{...o,heldBack:true}:o),...missed];
  } finally {crypto.close();}
}
// One authenticated fetch stream across tabs. Followers receive only change signals, never keys.
export function watchInbox(changed:()=>void) {
  const abort=new AbortController();
  const channel=new BroadcastChannel('buraq-inbox');
  channel.onmessage=()=>changed();
  const poll=window.setInterval(changed,30000);
  void navigator.locks.request('buraq-inbox-stream',{signal:abort.signal},async()=>{
    while(!abort.signal.aborted) {
      let watchdog:number|undefined;
      const connection=new AbortController();
      try {
        const response=await fetch(apiOrigin+'/v1/inbox/events',{credentials:'include',signal:AbortSignal.any([abort.signal,connection.signal])});
        if(!response.ok || !response.body) throw new Error('Stream unavailable');
        const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending='';
        try {
          while(true) {
            watchdog=window.setTimeout(()=>connection.abort(),35000);
            const {value,done}=await reader.read(); clearTimeout(watchdog);
            if(done) break;
            pending+=value;
            const lines=pending.split('\n'); pending=lines.pop()!;
            if(pending.length>16384 || lines.some(l=>l.length>16384)) throw new Error('Invalid inbox event');
            if(lines.some(l=>l.startsWith('data:'))) {changed();channel.postMessage('changed');}
          }
        } finally {await reader.cancel().catch(()=>{});}
      } catch { /* Polling remains active while reconnecting. */ }
      finally {clearTimeout(watchdog);connection.abort();}
      if(!abort.signal.aborted) await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);abort.signal.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,5000);abort.signal.addEventListener('abort',done,{once:true});});
    }
  }).catch(()=>{});
  return ()=>{abort.abort();channel.close();clearInterval(poll);};
}

