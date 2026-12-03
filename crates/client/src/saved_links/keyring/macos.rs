// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The login keychain is shared by the two unsigned clients. Allow this item's
//! decrypt operation for the logged-in user without an application ACL prompt.

#![allow(unsafe_code)]

use super::{Key, SERVICE, key};
use anyhow::{Result, ensure};
use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFType, TCFType},
    data::CFData,
    string::{CFString, CFStringRef},
};
use security_framework::{
    base::Error,
    passwords::{PasswordOptions, get_generic_password},
};
use security_framework_sys::{
    base::{SecAccessRef, errSecDuplicateItem, errSecItemNotFound},
    item::kSecValueData,
    keychain::{SecKeychainGetUserInteractionAllowed, SecKeychainSetUserInteractionAllowed},
    keychain_item::SecItemAdd,
};
use std::{ffi::c_void, ptr, sync::Mutex};
use zeroize::Zeroizing;

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    static kSecAttrAccess: CFStringRef;
    static kSecACLAuthorizationDecrypt: CFStringRef;
    fn SecAccessCreate(label: CFStringRef, apps: CFArrayRef, out: *mut SecAccessRef) -> i32;
    fn SecAccessCopyMatchingACLList(
        access: SecAccessRef,
        authorization: CFStringRef,
        list: *mut CFArrayRef,
    ) -> i32;
    fn SecACLSetContents(
        acl: *const c_void,
        apps: CFArrayRef,
        label: CFStringRef,
        prompt: u16,
    ) -> i32;
}

fn check(code: i32) -> Result<()> {
    if code != 0 {
        return Err(Error::from_code(code).into());
    }
    Ok(())
}

static KEYCHAIN: Mutex<()> = Mutex::new(());

struct Interaction(u8);
impl Drop for Interaction {
    fn drop(&mut self) {
        // Restore the previous process setting, including on error.
        unsafe { SecKeychainSetUserInteractionAllowed(self.0) };
    }
}

pub(in crate::saved_links) fn get(account: &str, create: Option<&Key>) -> Result<Option<Key>> {
    let _lock = KEYCHAIN.lock().expect("keychain");
    let mut previous = 0;
    // Use the interaction switch for the file-based login keychain. The modern
    // data-protection keychain's access groups require a signing identity.
    unsafe {
        check(SecKeychainGetUserInteractionAllowed(&mut previous))?;
        check(SecKeychainSetUserInteractionAllowed(0))?;
    }
    let _restore = Interaction(previous);
    match get_generic_password(SERVICE, account) {
        Ok(bytes) => return key(&Zeroizing::new(bytes)).map(Some),
        Err(error) if error.code() == errSecItemNotFound => {}
        Err(error) => return Err(error.into()),
    }
    let Some(password) = create else {
        return Ok(None);
    };
    let label = CFString::from("Buraq saved links");
    let mut access = ptr::null_mut();
    // These Copy/Create calls return owned Security and Core Foundation objects.
    // Keep them alive until SecItemAdd returns, and leave the owner ACL untouched.
    let code = unsafe {
        check(SecAccessCreate(
            label.as_concrete_TypeRef(),
            ptr::null(),
            &mut access,
        ))?;
        let access_value = CFType::wrap_under_create_rule(access.cast());
        let mut list = ptr::null();
        check(SecAccessCopyMatchingACLList(
            access,
            kSecACLAuthorizationDecrypt,
            &mut list,
        ))?;
        let list = CFArray::<CFType>::wrap_under_create_rule(list);
        ensure!(!list.is_empty(), "missing Keychain decrypt ACL");
        for acl in list.iter() {
            check(SecACLSetContents(
                acl.as_CFTypeRef(),
                ptr::null(),
                label.as_concrete_TypeRef(),
                0,
            ))?;
        }
        #[allow(deprecated)]
        let mut options = PasswordOptions::new_generic_password(SERVICE, account).query;
        options.push((CFString::wrap_under_get_rule(kSecAttrAccess), access_value));
        options.push((
            CFString::wrap_under_get_rule(kSecValueData),
            CFData::from_buffer(password.as_slice()).into_CFType(),
        ));
        let query = core_foundation::dictionary::CFDictionary::from_CFType_pairs(&options);
        SecItemAdd(query.as_concrete_TypeRef(), ptr::null_mut())
    };
    if code == errSecDuplicateItem {
        return key(&Zeroizing::new(get_generic_password(SERVICE, account)?)).map(Some);
    }
    check(code)?;
    Ok(Some(password.clone()))
}
