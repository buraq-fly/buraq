// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![forbid(unsafe_code)]

//! Browser bindings to the same authenticated stream and segment layout as the CLI.
use buraq_crypto_core::*;
use buraq_protocol::*;
use rand_core::OsRng;
use serde_json::json;
use sha2::Digest;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

fn error(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}
fn password(value: String) -> Option<Zeroizing<Vec<u8>>> {
    (!value.is_empty()).then(|| Zeroizing::new(value.into_bytes()))
}

#[wasm_bindgen]
pub struct Sender {
    descriptor: String,
    stream_key: Zeroizing<[u8; 32]>,
}

#[wasm_bindgen]
impl Sender {
    #[wasm_bindgen(constructor)]
    /// `bytes_per_second` is this browser's last measured upload speed, or 0 when unknown.
    pub fn new(
        metadata: String,
        passphrase: String,
        max_segments: u16,
        bytes_per_second: f64,
    ) -> Result<Sender, JsError> {
        let metadata: Metadata = serde_json::from_str(&metadata).map_err(error)?;
        let bytes = metadata.total_plaintext_size;
        // Segments grow from small, up to a size this browser's upload speed fills in seconds.
        let growth = Growth::Doubling;
        let speed = (bytes_per_second.is_finite() && bytes_per_second >= 1.0)
            .then(|| bytes_per_second.min(u64::MAX as f64) as u64);
        let segment_size = upload_segment_mib_with(
            bytes,
            segment_mib_for_speed(web_segment_mib(bytes), speed),
            false,
            max_segments.min(MAX_PROTOCOL_SEGMENTS),
            growth,
        )
        .map_err(|_| error("Payload cannot fit in the server’s segment limit"))?;
        let pass = password(passphrase);
        let params = pass
            .as_ref()
            .map(|_| new_passphrase_params(&mut OsRng))
            .transpose()
            .map_err(error)?;
        let master = MasterKey::generate(&mut OsRng).map_err(error)?;
        let id = new_transfer_id(&mut OsRng).map_err(error)?;
        let prepared = prepare_upload(
            &master,
            id,
            &metadata,
            params.as_ref().zip(pass.as_ref()),
            segment_size,
            growth,
            &mut OsRng,
        )
        .map_err(error)?;
        let layout = Layout::with_growth(
            metadata.total_plaintext_size,
            segment_size,
            MAX_PROTOCOL_SEGMENTS,
            growth,
        )
        .map_err(|_| error("Invalid transfer size"))?;
        let stream_key = Zeroizing::new(*prepared.stream_key());
        let root_fragment = inbox::root_key_fragment(prepared.root_key());
        let body = CreateTransfer {
            transfer_id: id,
            envelope: prepared.envelope,
            access_verifier: prepared.access_verifier,
            max_downloads: None,
            ttl_minutes: None,
        };
        Ok(Self {
            descriptor: json!({
                "fragment": master.fragment().as_str(),
                "root_fragment": root_fragment.as_str(),
                "body": body,
                "specs": segment_specs(&layout)
            })
            .to_string(),
            stream_key,
        })
    }
    pub fn descriptor(&self) -> String {
        self.descriptor.clone()
    }
    pub fn stream_key(&self) -> Vec<u8> {
        self.stream_key.to_vec()
    }
}

// Incrementally hashes a piece and optionally seals it using the shared frame stream.
#[wasm_bindgen]
pub struct UploadSegment {
    digest: sha2::Sha256,
    stream: Option<StreamEncryptor>,
    empty: bool,
}

#[wasm_bindgen]
impl UploadSegment {
    #[wasm_bindgen(constructor)]
    pub fn new(
        stream_key: &[u8],
        id: String,
        total: u64,
        start_frame: u64,
        encrypt: bool,
    ) -> Result<UploadSegment, JsError> {
        let key = stream_key
            .try_into()
            .map_err(|_| error("Invalid stream key"))?;
        let id = id.try_into().map_err(error)?;
        let stream = encrypt
            .then(|| StreamEncryptor::from_frame(key, id, total, start_frame))
            .transpose()
            .map_err(error)?;
        Ok(Self {
            digest: sha2::Sha256::new(),
            stream,
            empty: total == 0,
        })
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>, JsError> {
        self.digest.update(bytes);
        let mut out = Vec::new();
        let mut append = |frame: &[u8]| {
            out.extend_from_slice(frame);
            Ok(())
        };
        if self.empty {
            if let Some(stream) = self.stream.take() {
                stream.finish(&mut append).map_err(error)?;
            }
        } else if let Some(stream) = &mut self.stream {
            stream.push(bytes, &mut append).map_err(error)?;
        }
        Ok(out)
    }

    pub fn digest(self) -> Vec<u8> {
        self.digest.finalize().to_vec()
    }
}

#[wasm_bindgen]
pub fn encrypt_segment_from_key(
    stream_key: &[u8],
    id: String,
    total_plaintext_size: u64,
    start_frame: u64,
    plaintext: &[u8],
) -> Result<Vec<u8>, JsError> {
    let key: [u8; 32] = stream_key
        .try_into()
        .map_err(|_| error("Invalid stream key"))?;
    let id: TransferId = id.try_into().map_err(error)?;
    let cipher = FrameCipher::from_stream_key(&key, id, total_plaintext_size);
    if total_plaintext_size == 0 {
        if start_frame != 0 || !plaintext.is_empty() {
            return Err(error("Invalid segment length"));
        }
        return cipher.encrypt_frame(0, &[]).map_err(error);
    }
    let mut out = Vec::with_capacity(plaintext.len() + 64 * TAG_BYTES as usize);
    let mut offset = 0usize;
    let mut frame = start_frame;
    while offset < plaintext.len() {
        let need = frame_plain_len(total_plaintext_size, frame)
            .ok_or_else(|| error("Frame index out of range"))? as usize;
        if plaintext.len() - offset < need {
            return Err(error("Incomplete frame plaintext"));
        }
        let ct = cipher
            .encrypt_frame(frame, &plaintext[offset..offset + need])
            .map_err(error)?;
        out.extend_from_slice(&ct);
        offset += need;
        frame += 1;
    }
    Ok(out)
}

#[wasm_bindgen]
pub fn sha256_bytes(bytes: &[u8]) -> Vec<u8> {
    sha2::Sha256::digest(bytes).to_vec()
}

/// Whether this build can open a link with this envelope version. Checked as soon as a link is
/// found, so a link from a newer version asks for an update rather than a passphrase.
#[wasm_bindgen]
pub fn envelope_supported(version: u8) -> bool {
    Growth::of_envelope(version).is_some()
}

#[wasm_bindgen]
pub fn layout_segments(
    total_plaintext_size: u64,
    segment_size_mib: u16,
    envelope_version: u8,
) -> Result<String, JsError> {
    let growth = Growth::of_envelope(envelope_version).ok_or_else(|| error("NewerFormat"))?;
    let layout = Layout::with_growth(
        total_plaintext_size,
        segment_size_mib,
        MAX_PROTOCOL_SEGMENTS,
        growth,
    )
    .map_err(|_| error("Invalid transfer layout"))?;
    Ok(json!(segment_specs(&layout)).to_string())
}

fn segment_specs(layout: &Layout) -> Vec<serde_json::Value> {
    layout
        .segments()
        .iter()
        .map(|s| {
            let plain_len =
                s.ciphertext_len - (s.frame_range.end - s.frame_range.start) * TAG_BYTES;
            json!({
                "index": s.segment_index,
                "start_frame": s.frame_range.start,
                "end_frame": s.frame_range.end,
                "plaintext_len": plain_len,
                "ciphertext_len": s.ciphertext_len,
            })
        })
        .collect()
}

#[wasm_bindgen]
pub struct Receiver {
    layout: Layout,
    digest: sha2::Sha256,
    opened: OpenedTransfer,
    cipher: FrameCipher,
    stream: Option<StreamDecryptor>,
}

#[wasm_bindgen]
impl Receiver {
    #[wasm_bindgen(constructor)]
    pub fn new(
        id: String,
        fragment: String,
        envelope: String,
        passphrase: String,
    ) -> Result<Receiver, JsError> {
        Self::new_from_frame(id, fragment, envelope, passphrase, 0)
    }
    pub fn new_from_frame(
        id: String,
        fragment: String,
        envelope: String,
        passphrase: String,
        start_frame: u64,
    ) -> Result<Receiver, JsError> {
        let envelope: Envelope = serde_json::from_str(&envelope).map_err(error)?;
        let id: TransferId = id.try_into().map_err(error)?;
        let opened = if fragment.starts_with("r.") {
            let root = inbox::parse_root_key_fragment(&fragment).map_err(error)?;
            open_transfer_with_root_key(&root, id, &envelope).map_err(error)?
        } else {
            let master = MasterKey::from_fragment(&fragment).map_err(error)?;
            open_transfer(&master, id, &envelope, password(passphrase).as_ref()).map_err(error)?
        };
        let cipher = opened.frame_cipher();
        Ok(Self {
            layout: Layout::for_envelope(&envelope)
                .ok()
                .filter(|l| {
                    let size = opened.metadata.total_plaintext_size;
                    l.total_encrypted_size() == size + frame_count(size) * TAG_BYTES
                })
                .ok_or_else(|| error("Invalid transfer layout"))?,
            digest: sha2::Sha256::new(),
            stream: Some(opened.decryptor(start_frame).map_err(error)?),
            opened,
            cipher,
        })
    }
    pub fn decrypt_frame(&self, frame_index: u64, ciphertext: &[u8]) -> Result<Vec<u8>, JsError> {
        self.cipher
            .decrypt_frame(frame_index, ciphertext)
            .map_err(error)
    }
    pub fn segment_specs(&self) -> String {
        json!(
            self.layout
                .segments()
                .iter()
                .map(|s| json!({
                    "index": s.segment_index,
                    "start_frame": s.frame_range.start,
                    "end_frame": s.frame_range.end,
                    "ciphertext_len": s.ciphertext_len,
                }))
                .collect::<Vec<_>>()
        )
        .to_string()
    }
    pub fn reset_prefix(&mut self) {
        self.digest = sha2::Sha256::new();
    }
    pub fn hash_prefix(&mut self, bytes: &[u8]) {
        self.digest.update(bytes);
    }
    pub fn prefix_digest(&self) -> Vec<u8> {
        self.digest.clone().finalize().to_vec()
    }
    pub fn resume(&mut self, bytes: u64) -> Result<String, JsError> {
        if !bytes.is_multiple_of(FRAME_BYTES) {
            return Err(error("Invalid download checkpoint"));
        }
        let frame = bytes / FRAME_BYTES;
        self.stream = Some(self.opened.decryptor(frame).map_err(error)?);
        let (index, offset) = self
            .layout
            .frame_to_segment_offset(frame)
            .ok_or_else(|| error("Invalid resume frame"))?;
        Ok(json!({"index":index, "offset":offset}).to_string())
    }
    pub fn segment_lengths(&self) -> Vec<f64> {
        self.layout
            .segments()
            .iter()
            .map(|s| s.ciphertext_len as f64)
            .collect()
    }
    pub fn metadata(&self) -> String {
        json!(&self.opened.metadata).to_string()
    }
    pub fn filename(&self) -> String {
        sanitize_filename(&self.opened.metadata.display_name)
    }
    pub fn proof(&self) -> Vec<u8> {
        self.opened.access_key().to_vec()
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>, JsError> {
        let mut out = Vec::new();
        self.stream
            .as_mut()
            .ok_or_else(|| error("Download closed"))?
            .push(bytes, |f| {
                out.extend(f);
                Ok(())
            })
            .map_err(error)?;
        self.digest.update(&out);
        Ok(out)
    }
    pub fn finish(&mut self) -> Result<(), JsError> {
        self.stream
            .take()
            .ok_or_else(|| error("Download closed"))?
            .finish()
            .map_err(error)
    }
}

/// Seals a backup of this browser's links with the person's passphrase (crypto-core's vault).
#[wasm_bindgen]
pub fn seal_backup(plain: String, passphrase: String) -> Result<Vec<u8>, JsError> {
    let plain = Zeroizing::new(plain.into_bytes());
    let pass = Zeroizing::new(passphrase.into_bytes());
    vault::seal(&plain, &pass, &mut OsRng).map_err(error)
}

/// Opens a backup made by [`seal_backup`]. Fails with "Authentication" for a wrong passphrase
/// or a changed file, and "Parameters" for something that is not a backup.
#[wasm_bindgen]
pub fn open_backup(sealed: Vec<u8>, passphrase: String) -> Result<String, JsError> {
    let pass = Zeroizing::new(passphrase.into_bytes());
    let plain = vault::open(&sealed, &pass).map_err(error)?;
    String::from_utf8(plain.to_vec()).map_err(|_| JsError::new("Parameters"))
}

fn parse_uuid_bytes(hex_or_uuid: &str) -> Result<[u8; 16], JsError> {
    let clean: String = hex_or_uuid.chars().filter(|&c| c != '-').collect();
    if clean.len() != 32 {
        return Err(error("Invalid UUID"));
    }
    let mut out = [0u8; 16];
    for (i, chunk) in clean.as_bytes().chunks_exact(2).enumerate() {
        let s = std::str::from_utf8(chunk).map_err(error)?;
        out[i] = u8::from_str_radix(s, 16).map_err(error)?;
    }
    Ok(out)
}

fn decode_b64_32(encoded: &str) -> Result<Zeroizing<[u8; 32]>, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut out = Zeroizing::new([0u8; 32]);
    if encoded.len() != 43 || URL_SAFE_NO_PAD.decode_slice(encoded, out.as_mut()).ok() != Some(32) {
        return Err(error("Invalid key encoding"));
    }
    Ok(out)
}

#[wasm_bindgen]
pub fn inbox_generate_keypair() -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let pair = inbox::DeviceKeyPair::generate(&mut OsRng).map_err(error)?;
    let secret = Zeroizing::new(URL_SAFE_NO_PAD.encode(pair.secret()));
    let public = URL_SAFE_NO_PAD.encode(pair.public());
    let fingerprint = inbox::device_fingerprint(pair.public());
    Ok(json!({
        "secret": secret.as_str(),
        "public_key": public,
        "fingerprint": fingerprint,
    })
    .to_string())
}

/// The public key and fingerprint of a saved device secret, so a browser that stored an older
/// form of its key registers the current one.
#[wasm_bindgen]
pub fn inbox_device_public(secret_b64: String) -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let pair = inbox::DeviceKeyPair::from_secret(*decode_b64_32(&secret_b64)?);
    Ok(json!({
        "public_key": URL_SAFE_NO_PAD.encode(pair.public()),
        "fingerprint": inbox::device_fingerprint(pair.public()),
    })
    .to_string())
}

#[wasm_bindgen]
pub fn inbox_fingerprint(public_b64: String) -> Result<String, JsError> {
    let pk = inbox::decode_public_key(&public_b64).map_err(|_| error("Invalid key encoding"))?;
    Ok(inbox::device_fingerprint(&pk))
}

#[wasm_bindgen]
pub fn inbox_seal_key(
    fragment: String,
    recipient_pub_b64: String,
    transfer_id: String,
    sender_account_id: String,
    recipient_account_id: String,
    recipient_device_id: String,
    sender_secret_b64: Option<String>,
) -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let key = if fragment.starts_with("r.") {
        inbox::InboxKey::Root(inbox::parse_root_key_fragment(&fragment).map_err(error)?)
    } else {
        inbox::InboxKey::Master(MasterKey::from_fragment(&fragment).map_err(error)?)
    };
    let pk =
        inbox::decode_public_key(&recipient_pub_b64).map_err(|_| error("Invalid key encoding"))?;
    let ctx = inbox::EnvelopeContext {
        transfer_id: transfer_id.try_into().map_err(error)?,
        sender_account_id: parse_uuid_bytes(&sender_account_id)?,
        recipient_account_id: parse_uuid_bytes(&recipient_account_id)?,
        recipient_device_id: parse_uuid_bytes(&recipient_device_id)?,
    };
    let sealed = match sender_secret_b64 {
        Some(secret) => {
            let sender = inbox::DeviceKeyPair::from_secret(*decode_b64_32(&secret)?);
            inbox::seal_inbox_key_from(&key, &pk, &ctx, &sender, &mut OsRng)
        }
        None => inbox::seal_inbox_key(&key, &pk, &ctx, &mut OsRng),
    }
    .map_err(error)?;
    Ok(URL_SAFE_NO_PAD.encode(sealed))
}

/// Flat arguments keep the JavaScript boundary simple.
#[allow(clippy::too_many_arguments)]
#[wasm_bindgen]
pub fn inbox_open_item(
    device_secret_b64: String,
    ciphertext_b64: String,
    transfer_id: String,
    sender_account_id: String,
    recipient_account_id: String,
    recipient_device_id: String,
    envelope_json: String,
    sender_pub_b64: Option<String>,
) -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let secret = decode_b64_32(&device_secret_b64)?;
    let mut sealed = [0u8; inbox::ENVELOPE_BYTES];
    if URL_SAFE_NO_PAD
        .decode_slice(&ciphertext_b64, &mut sealed)
        .ok()
        != Some(inbox::ENVELOPE_BYTES)
    {
        return Err(error("Invalid ciphertext"));
    }
    let tid: TransferId = transfer_id.try_into().map_err(error)?;
    let ctx = inbox::EnvelopeContext {
        transfer_id: tid,
        sender_account_id: parse_uuid_bytes(&sender_account_id)?,
        recipient_account_id: parse_uuid_bytes(&recipient_account_id)?,
        recipient_device_id: parse_uuid_bytes(&recipient_device_id)?,
    };
    let sender = sender_pub_b64
        .map(|k| inbox::decode_public_key(&k).map_err(|_| error("Invalid key encoding")))
        .transpose()?;
    let (key, sender_confirmed) =
        inbox::open_inbox_key_any(&secret, &sealed, &ctx, sender.as_ref()).map_err(error)?;
    let envelope: Envelope = serde_json::from_str(&envelope_json).map_err(error)?;
    let has_passphrase = envelope.passphrase_params.is_some();

    match key {
        inbox::InboxKey::Master(master) => {
            let frag = master.fragment();
            if has_passphrase {
                Ok(json!({
                    "fragment": frag.as_str(),
                    "auto_unlocked": false,
                    "passphrase_required": true,
                    "metadata": null,
                    "filename": null,
                    "sender_confirmed": sender_confirmed,
                })
                .to_string())
            } else {
                let opened = open_transfer(&master, tid, &envelope, None).map_err(error)?;
                let filename = sanitize_filename(&opened.metadata.display_name);
                Ok(json!({
                    "fragment": frag.as_str(),
                    "auto_unlocked": true,
                    "passphrase_required": false,
                    "metadata": opened.metadata,
                    "filename": filename,
                    "sender_confirmed": sender_confirmed,
                })
                .to_string())
            }
        }
        inbox::InboxKey::Root(root) => {
            let opened = open_transfer_with_root_key(&root, tid, &envelope).map_err(error)?;
            let filename = sanitize_filename(&opened.metadata.display_name);
            let frag = inbox::root_key_fragment(&root);
            Ok(json!({
                "fragment": frag.as_str(),
                "auto_unlocked": true,
                "passphrase_required": false,
                "metadata": opened.metadata,
                "filename": filename,
                "sender_confirmed": sender_confirmed,
            })
            .to_string())
        }
    }
}

fn decode_device_key(encoded: &str) -> Result<inbox::DeviceKey, JsError> {
    inbox::decode_public_key(encoded).map_err(|_| error("Invalid key encoding"))
}

fn decode_keys(json_list: &str) -> Result<Vec<inbox::DeviceKey>, JsError> {
    let raw: Vec<String> = serde_json::from_str(json_list).map_err(error)?;
    raw.iter().map(|k| decode_device_key(k)).collect()
}

/// The 60-digit safety number for two accounts and their device keys (JSON arrays of base64url).
#[wasm_bindgen]
pub fn inbox_safety_number(
    my_account_id: String,
    my_keys_json: String,
    their_account_id: String,
    their_keys_json: String,
) -> Result<String, JsError> {
    Ok(buraq_crypto_core::verify::safety_number(
        &parse_uuid_bytes(&my_account_id)?,
        &decode_keys(&my_keys_json)?,
        &parse_uuid_bytes(&their_account_id)?,
        &decode_keys(&their_keys_json)?,
    ))
}

/// `{added, removed}` between pinned and current keys.
#[wasm_bindgen]
pub fn inbox_pin_changes(pinned_json: String, current_json: String) -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let changes = buraq_crypto_core::verify::pin_changes(
        &decode_keys(&pinned_json)?,
        &decode_keys(&current_json)?,
    );
    let encode = |keys: &[inbox::DeviceKey]| {
        keys.iter()
            .map(|k| URL_SAFE_NO_PAD.encode(k))
            .collect::<Vec<_>>()
    };
    Ok(json!({ "added": encode(&changes.added), "removed": encode(&changes.removed) }).to_string())
}

/// Pins as the web app keeps them: `{ "<account id>": { "handle": "...", "keys": ["..."] } }`.
/// A key that no longer decodes is left out, as the native clients do.
fn pins_from_json(pins_json: &str) -> Result<Vec<verify::Pinned>, JsError> {
    let stored: serde_json::Value = serde_json::from_str(pins_json).map_err(error)?;
    let Some(stored) = stored.as_object() else {
        return Ok(Vec::new());
    };
    stored
        .iter()
        .map(|(account_id, pin)| {
            let handle = pin["handle"].as_str().ok_or_else(|| error("Invalid pin"))?;
            let keys = pin["keys"].as_array().ok_or_else(|| error("Invalid pin"))?;
            Ok(verify::Pinned {
                account_id: account_id.clone(),
                handle: handle.to_owned(),
                keys: keys
                    .iter()
                    .filter_map(|k| inbox::decode_public_key(k.as_str()?).ok())
                    .collect(),
            })
        })
        .collect()
}

/// Checks a lookup answer against the handles asked for and picks who gets a key:
/// `{recipients: [{handle, account_id, devices: [{device_id, public_key}], held_back}],
/// unavailable: [handle]}`. Fails when the answer names anyone not asked for, misses or repeats
/// someone, or swaps the account of a verified handle. `requested_json` holds handles without
/// `@`, with `self` already replaced by `my_handle`.
#[wasm_bindgen]
pub fn inbox_plan_delivery(
    my_account_id: String,
    my_handle: String,
    requested_json: String,
    lookup_json: String,
    pins_json: String,
    include_new: bool,
) -> Result<String, JsError> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let requested: Vec<String> = serde_json::from_str(&requested_json).map_err(error)?;
    let lookup: LookupRecipientsResponse = serde_json::from_str(&lookup_json).map_err(error)?;
    let pins = pins_from_json(&pins_json)?;
    let plan = verify::plan_delivery(
        &my_account_id,
        &my_handle,
        &requested,
        &lookup,
        &pins,
        include_new,
    )
    .map_err(|e| {
        let text = e.to_string();
        let mut chars = text.chars();
        let first = chars.next().map(|c| c.to_uppercase().collect::<String>());
        error(format!("{}{}.", first.unwrap_or_default(), chars.as_str()))
    })?;
    let recipients: Vec<_> = plan
        .recipients
        .iter()
        .map(|r| {
            json!({
                "handle": r.handle,
                "account_id": r.account_id,
                "held_back": r.held_back,
                "devices": r.seal_to.iter().map(|d| json!({
                    "device_id": d.device_id,
                    "public_key": URL_SAFE_NO_PAD.encode(d.key),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(json!({ "recipients": recipients, "unavailable": plan.unavailable }).to_string())
}

/// `verified`, `unverified` or `unconfirmed` for an incoming delivery, given every pin
/// (`pins_json` as [`inbox_plan_delivery`] takes it). Fails closed if `pins_json` is malformed;
/// a sender key that does not decode counts as not sealed by a verified device.
#[wasm_bindgen]
pub fn inbox_delivery_trust(
    pins_json: String,
    sender_account_id: String,
    sender_handle: String,
    sender_key: Option<String>,
    confirmed: bool,
) -> Result<String, JsError> {
    let pins = pins_from_json(&pins_json)?;
    let sender = sender_key.and_then(|k| inbox::decode_public_key(&k).ok());
    Ok(verify::delivery_trust(
        &pins,
        &sender_account_id,
        &sender_handle,
        sender.as_ref(),
        confirmed,
    )
    .as_str()
    .into())
}

fn encode_qr_json(text: &str) -> Result<String, &'static str> {
    use std::fmt::Write;
    let code = qrcodegen::QrCode::encode_text(text, qrcodegen::QrCodeEcc::Medium)
        .map_err(|_| "That link is too long for a QR code.")?;
    let size = code.size();
    let mut path = String::with_capacity((size * size) as usize * 8);
    for y in 0..size {
        for x in 0..size {
            if code.get_module(x, y) {
                let _ = write!(path, "M{x},{y}h1v1h-1z");
            }
        }
    }
    Ok(json!({ "size": size, "path": path }).to_string())
}

/// Encodes a link as a QR code SVG path (`{"size": N, "path": "..."}`), matching the desktop app.
#[wasm_bindgen]
pub fn qr_code(text: String) -> Result<String, JsError> {
    encode_qr_json(&text).map_err(error)
}

#[cfg(test)]
mod upload_tests {
    use super::*;

    /// The web app shows the no-limit count by name, so it must match the protocol's.
    #[test]
    fn web_app_knows_the_unlimited_download_count() {
        let source = include_str!("../../../app/src/lib/downloads.ts");
        let wanted = format!(
            "export const UNLIMITED_DOWNLOADS = {};",
            buraq_protocol::UNLIMITED_DOWNLOADS
        );
        assert!(
            source.contains(&wanted),
            "app/src/lib/downloads.ts needs `{wanted}`"
        );
    }

    #[test]
    fn qr_code_encodes_links_and_rejects_oversized_input() {
        let encoded = encode_qr_json(
            "https://s.buraq.fly/t/AAAAAAAAAAAAAAAAAAAAAA#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        )
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        let size = parsed["size"].as_i64().unwrap();
        let path = parsed["path"].as_str().unwrap();
        assert!(size >= 29);
        assert!(path.starts_with("M0,0h1v1h-1z"));
        assert!(encode_qr_json(&"x".repeat(4000)).is_err());
    }

    #[test]
    fn incremental_upload_matches_whole_segment_encryption_and_digest() {
        let id = "AAAAAAAAAAAAAAAAAAAAAA".to_owned();
        let key = [91; 32];
        for (start, plain) in [(0, Vec::new()), (1, vec![57; FRAME_BYTES as usize + 23])] {
            let total = start * FRAME_BYTES + plain.len() as u64;
            let mut encoder = UploadSegment::new(&key, id.clone(), total, start, true).unwrap();
            let mut cipher = encoder.push(&[]).unwrap();
            for block in plain.chunks(173 * 1024) {
                cipher.extend(encoder.push(block).unwrap());
            }
            assert_eq!(encoder.digest(), sha256_bytes(&plain));
            assert_eq!(
                cipher,
                encrypt_segment_from_key(&key, id.clone(), total, start, &plain).unwrap()
            );
        }
    }
}
