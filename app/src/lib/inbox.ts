// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { ApiClientError, getMe, request, type AccountProfile } from './api';
import { CryptoStream } from './crypto';
import { deviceStore, type InboxDevice } from './inbox-store';
import { deliveryPins } from './verify';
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
/** A delivery or device id from the service, checked before it goes into a request path. */
export function pathId(id:string):string {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('The service sent an invalid id.');
  return encodeURIComponent(id);
}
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
        await mutate(`/v1/inbox/devices/${pathId(deviceId)}`, 'DELETE');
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

export const listInbox=(device:InboxDevice,signal?:AbortSignal)=>request<InboxList>(`/v1/inbox?device_id=${pathId(device.deviceId)}`,{signal});
export async function openItem(device:InboxDevice,item:InboxItem,engine?:CryptoStream):Promise<OpenItem|null> {
  if(!item.ciphertext) return null;
  const crypto=engine??new CryptoStream();
  try { return await crypto.call<OpenItem>('inboxOpenItem',{secret:device.secret,ciphertext:item.ciphertext,transferId:item.transfer_id,senderId:item.sender_account_id,recipientId:device.accountId,deviceId:device.deviceId,envelope:item.envelope,senderKey:item.sender_device_key}); }
  finally {if(!engine)crypto.close();}
}
export const itemLink=(item:InboxItem,opened:OpenItem)=>`${receiveOrigin}/t/${item.transfer_id}#${opened.fragment}`;
/** The server leaves `devices` out when the list is empty. */
export interface Lookup { recipients:{handle:string;available:boolean;account_id?:string;devices?:{device_id:string;public_key:string}[]}[] }
const normalize=(me:AccountProfile,handles:string[])=>{
  const normalized=[...new Set(handles.map(h=>(h==='self'?me.username:h.trim().replace(/^@/,'')).toLowerCase()))];
  if(!normalized.length) throw new Error('Choose at least one recipient.');
  return normalized;
};
const lookup=(handles:string[],signal?:AbortSignal)=>request<Lookup>('/v1/inbox/lookup',{method:'POST',body:JSON.stringify({handles}),signal});
/** Whether each handle can take a delivery. The answer is the same for every reason it cannot. */
export async function checkRecipients(me:AccountProfile,handles:string[],signal?:AbortSignal):Promise<Check[]> {
  const asked=normalize(me,handles);
  const reply=await lookup(asked,signal);
  const own=me.username.toLowerCase();
  return reply.recipients.filter(r=>asked.includes(r.handle.toLowerCase())).map(r=>({handle:r.handle,available:r.available,own:r.handle.toLowerCase()===own,devices:r.handle.toLowerCase()===own?(r.devices??[]).length:0}));
}
/** Who gets a key, as the shared Rust code decides it from the lookup answer and the pins. */
interface Plan { recipients:{handle:string;account_id:string;held_back:boolean;devices:{device_id:string;public_key:string}[]}[]; unavailable:string[] }
/**
 * Seals the link key for each recipient's devices, then delivers. People verified in this browser
 * get it only on their verified devices unless `includeNew` is set. With this browser's own inbox
 * key, envelopes are sealed so recipients can confirm the sending device.
 */
export async function deliver(me:AccountProfile,id:string,fragment:string,handles:string[],includeNew=false):Promise<Outcome[]> {
  const requested=normalize(me,handles);
  // Pins that cannot be read stop the delivery rather than count as nobody verified.
  const [device,verified]=await Promise.all([deviceStore(me.account_id),deliveryPins(me)]);
  const found=await lookup(requested);
  const own=device?.deviceId?device:undefined;
  const crypto=new CryptoStream();
  try {
    // Only the people asked for, each once, and verified ones under the account verified.
    const plan=await crypto.call<Plan>('inboxPlanDelivery',{me:me.account_id,myHandle:me.username.toLowerCase(),requested,lookup:found,pins:verified,includeNew});
    const missed:Outcome[]=plan.unavailable.map(handle=>({handle,status:'unavailable'}));
    const deliveries=[];
    const heldBack=new Set<string>();
    for(const r of plan.recipients) {
      if(r.held_back) {
        heldBack.add(r.handle);
        if(!r.devices.length) {missed.push({handle:r.handle,status:'unavailable',heldBack:true});continue;}
      }
      const envelopes=[];
      for(const d of r.devices) envelopes.push({device_id:d.device_id,ciphertext:await crypto.call<string>('inboxSealKey',{fragment,publicKey:d.public_key,transferId:id,senderId:me.account_id,recipientId:r.account_id,deviceId:d.device_id,senderSecret:own?.secret})});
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

