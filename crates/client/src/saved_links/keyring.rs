// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Per-user credential stores. No implementation requests that a store be unlocked.

use anyhow::Result;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use anyhow::ensure;
use zeroize::Zeroizing;

pub(super) type Key = Zeroizing<[u8; 32]>;
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
const SERVICE: &str = "fly.buraq.saved-links";

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn key(bytes: &[u8]) -> Result<Key> {
    ensure!(bytes.len() == 32, "the saved-links key is damaged");
    Ok(Zeroizing::new(bytes.try_into()?))
}

#[cfg(target_os = "linux")]
pub(super) fn get(account: &str, create: Option<&Key>) -> Result<Option<Key>> {
    use anyhow::Context;
    use std::{collections::HashMap, time::Duration};
    use zbus::{
        blocking::{Proxy, connection::Builder},
        zvariant::{OwnedObjectPath, OwnedValue, Value},
    };

    // The connection belongs to this user's session. "plain" is the Secret Service session
    // algorithm where the D-Bus connection itself carries the secret.
    let bus = Builder::session()?
        .method_timeout(Duration::from_secs(3))
        .build()?;
    let service = Proxy::new(
        &bus,
        "org.freedesktop.secrets",
        "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service",
    )?;
    let attributes = HashMap::from([("application", SERVICE), ("account", account)]);
    let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
        service.call("SearchItems", &(&attributes,))?;
    if unlocked.is_empty() {
        ensure!(locked.is_empty(), "the Linux keyring is locked");
        if create.is_none() {
            return Ok(None);
        }
    }
    let (_, session): (OwnedValue, OwnedObjectPath) =
        service.call("OpenSession", &("plain", Value::from("")))?;
    type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);
    let result = (|| {
        if let Some(item) = unlocked.first() {
            let item = Proxy::new(
                &bus,
                "org.freedesktop.secrets",
                item.as_str(),
                "org.freedesktop.Secret.Item",
            )?;
            let (_, _, bytes, _): Secret = item.call("GetSecret", &(&session,))?;
            return key(&Zeroizing::new(bytes)).map(Some);
        }
        let password = create.context("missing saved-links key")?;
        let collection: OwnedObjectPath = service.call("ReadAlias", &("default",))?;
        ensure!(collection.as_str() != "/", "no default Linux keyring");
        let collection = Proxy::new(
            &bus,
            "org.freedesktop.secrets",
            collection.as_str(),
            "org.freedesktop.Secret.Collection",
        )?;
        ensure!(
            !collection.get_property::<bool>("Locked")?,
            "the Linux keyring is locked"
        );
        let props = HashMap::from([
            (
                "org.freedesktop.Secret.Item.Label",
                Value::from("Buraq saved links"),
            ),
            (
                "org.freedesktop.Secret.Item.Attributes",
                Value::from(attributes),
            ),
        ]);
        let secret = (
            &session,
            &[] as &[u8],
            password.as_slice(),
            "application/octet-stream",
        );
        let (item, prompt): (OwnedObjectPath, OwnedObjectPath) =
            collection.call("CreateItem", &(&props, secret, false))?;
        // A prompt object is an invitation to start a separate operation. Never invoke it.
        ensure!(
            item.as_str() != "/" && prompt.as_str() == "/",
            "the Linux keyring needs to be unlocked"
        );
        Ok(Some(password.clone()))
    })();
    let _ = bus.call_method(
        Some("org.freedesktop.secrets"),
        session.as_str(),
        Some("org.freedesktop.Secret.Session"),
        "Close",
        &(),
    );
    result
}

#[cfg(windows)]
#[allow(unsafe_code)]
pub(super) fn get(account: &str, create: Option<&Key>) -> Result<Option<Key>> {
    use std::{io, ptr, slice};
    use windows_sys::Win32::{
        Foundation::ERROR_NOT_FOUND,
        Security::Credentials::{
            CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW,
            CredWriteW,
        },
    };

    let mut name: Vec<u16> = format!("{SERVICE}/{account}")
        .encode_utf16()
        .chain([0])
        .collect();
    let mut user: Vec<u16> = "Buraq".encode_utf16().chain([0]).collect();
    let mut found = ptr::null_mut();
    // The APIs use null-terminated UTF-16 names. CredRead allocates the result with CredFree.
    if unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) } != 0 {
        let result = unsafe {
            let credential = &*found;
            if credential.CredentialBlobSize != 32 || credential.CredentialBlob.is_null() {
                Err(anyhow::anyhow!("the saved-links key is damaged"))
            } else {
                key(slice::from_raw_parts(credential.CredentialBlob, 32)).map(Some)
            }
        };
        unsafe { CredFree(found.cast()) };
        return result;
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() != Some(ERROR_NOT_FOUND as i32) {
        return Err(error.into());
    }
    let Some(password) = create else {
        return Ok(None);
    };
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        UserName: user.as_mut_ptr(),
        CredentialBlobSize: 32,
        CredentialBlob: password.as_ptr().cast_mut(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // The Win32 structure predates const-correctness. CredWrite only reads this buffer.
    ensure!(
        unsafe { CredWriteW(&credential, 0) } != 0,
        "could not store the saved-links key: {}",
        io::Error::last_os_error()
    );
    Ok(Some(password.clone()))
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub(super) use macos::get;

/// Platform keystore callback for environments without a desktop Secret Service (Android Keystore).
pub trait KeystoreProvider: Send + Sync {
    /// Returns the stored 32-byte key for `account`, or stores `create` when given and returns it.
    fn get_or_create(&self, account: &str, create: Option<&[u8; 32]>) -> Result<Option<[u8; 32]>>;
}

static EXTERNAL: std::sync::OnceLock<Box<dyn KeystoreProvider>> = std::sync::OnceLock::new();

pub fn register_keystore(provider: impl KeystoreProvider + 'static) {
    let _ = EXTERNAL.set(Box::new(provider));
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub(super) fn get(account: &str, create: Option<&Key>) -> Result<Option<Key>> {
    if let Some(provider) = EXTERNAL.get() {
        let created = create.map(|k| &**k);
        return Ok(provider
            .get_or_create(account, created)?
            .map(Zeroizing::new));
    }
    anyhow::bail!("no operating system credential store")
}
