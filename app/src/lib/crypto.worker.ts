// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import init, {
  Receiver,
  Sender,
  UploadSegment,
  encrypt_segment_from_key,
  layout_segments,
  sha256_bytes,
  inbox_generate_keypair,
  inbox_device_public,
  inbox_seal_key,
  inbox_open_item,
  inbox_safety_number,
  inbox_pin_changes,
  inbox_plan_delivery,
  inbox_delivery_trust,
} from '../wasm/buraq_web';

let upload: UploadSegment | undefined;
let uploadParts: Uint8Array<ArrayBuffer>[] = [];
let receiver: Receiver | undefined;
let disk: {
  truncate(n: number): void;
  write(b: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
} | undefined;

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

const ready = init();
self.onmessage = async ({ data }) => {
  try {
    await ready;
    let result: unknown;
    let transfer: Transferable[] = [];
    switch (data.op) {
      case 'inboxGenerateKeypair': result = JSON.parse(inbox_generate_keypair()); break;
      case 'inboxDevicePublic': result = JSON.parse(inbox_device_public(data.secret)); break;
      case 'inboxSealKey': result = inbox_seal_key(data.fragment, data.publicKey, data.transferId, data.senderId, data.recipientId, data.deviceId, data.senderSecret ?? undefined); break;
      case 'inboxOpenItem': result = JSON.parse(inbox_open_item(data.secret, data.ciphertext, data.transferId, data.senderId, data.recipientId, data.deviceId, JSON.stringify(data.envelope), data.senderKey ?? undefined)); break;
      case 'inboxSafetyNumber': result = inbox_safety_number(data.me, JSON.stringify(data.myKeys), data.them, JSON.stringify(data.theirKeys)); break;
      case 'inboxPinChanges': result = JSON.parse(inbox_pin_changes(JSON.stringify(data.pinned), JSON.stringify(data.current))); break;
      case 'inboxPlanDelivery': result = JSON.parse(inbox_plan_delivery(data.me, data.myHandle, JSON.stringify(data.requested), JSON.stringify(data.lookup), JSON.stringify(data.pins ?? null), !!data.includeNew)); break;
      case 'inboxDeliveryTrust': result = inbox_delivery_trust(JSON.stringify(data.pins ?? null), data.senderId, data.senderHandle, data.senderKey ?? undefined, !!data.confirmed); break;
      case 'prepare': {
        const sender = new Sender(JSON.stringify(data.metadata), data.passphrase, data.maxSegments, Number(data.bytesPerSecond) || 0);
        try {
          result = {
            ...JSON.parse(sender.descriptor()),
            stream_key: Array.from(sender.stream_key()),
          };
        } finally {
          sender.free();
        }
        break;
      }
      case 'open':
        receiver = new Receiver(data.id, data.fragment, JSON.stringify(data.envelope), data.passphrase);
        result = {
          metadata: JSON.parse(receiver.metadata()),
          filename: receiver.filename(),
          proof: Array.from(receiver.proof()),
          lengths: Array.from(receiver.segment_lengths()),
          specs: JSON.parse(receiver.segment_specs()),
        };
        break;
      case 'decryptFrame': {
        const plain = receiver!.decrypt_frame(BigInt(data.frameIndex), data.bytes);
        result = plain;
        transfer = [plain.buffer];
        break;
      }
      case 'decryptAndHashFrame': {
        const plain = receiver!.decrypt_frame(BigInt(data.frameIndex), data.bytes);
        const digest = toHex(sha256_bytes(plain));
        result = { plain, digest };
        transfer = [plain.buffer];
        break;
      }
      case 'sha256':
        result = toHex(sha256_bytes(data.bytes));
        break;
      case 'encodeUploadBlock': {
        if (data.start) {
          upload?.free();
          uploadParts = [];
          upload = new UploadSegment(
            new Uint8Array(data.start.streamKey),
            data.start.id,
            BigInt(data.start.totalSize),
            BigInt(data.start.startFrame),
            data.start.encrypt,
          );
        }
        // The binding returns a copy backed by an ordinary ArrayBuffer.
        const cipher = upload!.push(data.bytes) as Uint8Array<ArrayBuffer>;
        if (cipher.byteLength) uploadParts.push(cipher);
        if (data.last) {
          const segment = upload!;
          upload = undefined;
          result = { blob: new Blob(uploadParts), digest: toHex(segment.digest()) };
          uploadParts = [];
        }
        break;
      }
      case 'encryptSegment': {
        const ct = encrypt_segment_from_key(
          new Uint8Array(data.streamKey),
          data.id,
          BigInt(data.totalSize),
          BigInt(data.startFrame),
          data.plaintext,
        );
        result = ct;
        transfer = [ct.buffer];
        break;
      }
      case 'layoutSegments':
        result = JSON.parse(layout_segments(BigInt(data.totalSize), data.segmentSizeMib, data.envelopeVersion));
        break;
      case 'openDisk': {
        const opened: NonNullable<typeof disk> = await data.handle.createSyncAccessHandle();
        try {
          if (data.truncate !== false) opened.truncate(data.offset ?? 0);
        } catch (error) {
          opened.close();
          throw error;
        }
        disk = opened;
        break;
      }
      case 'writeDisk':
        if (disk?.write(data.bytes, { at: data.offset }) !== data.bytes.length)
          throw new Error('Could not write the complete frame.');
        break;
      case 'truncateDisk':
        disk!.truncate(data.size);
        break;
      case 'flushDisk':
        disk!.flush();
        break;
      case 'closeDisk':
        disk?.close();
        disk = undefined;
        break;
      case 'resetPrefix':
        receiver!.reset_prefix();
        break;
      case 'prefix':
        receiver!.hash_prefix(data.bytes);
        break;
      case 'digest':
        result = Array.from(receiver!.prefix_digest()).join(',');
        break;
      case 'resume':
        result = JSON.parse(receiver!.resume(BigInt(data.bytes)));
        break;
      case 'push': {
        const out = receiver!.push(data.bytes);
        result = out;
        transfer = [out.buffer];
        break;
      }
      case 'finish':
        receiver!.finish();
        break;
      default:
        throw new Error('Unknown encryption operation.');
    }
    self.postMessage({ result }, { transfer });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : 'The encrypted file could not be read.',
    });
  }
};
