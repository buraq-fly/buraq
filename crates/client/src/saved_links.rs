// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The CLI and desktop share this store. A file lock serializes disk transactions
//! across processes. A rewrite either takes effect in full or leaves the old store.

mod keyring;
pub use keyring::{KeystoreProvider, register_keystore};

use crate::{
    backup, session,
    state::{StateDir, now},
};
use anyhow::{Context, Result, ensure};
use buraq_crypto_core::{MasterKey, saved_links as crypto, vault};
use buraq_protocol::TransferId;
use keyring::Key;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

pub const FALLBACK_NOTICE: &str = "No unlocked system password store was available. Buraq keeps the saved-links key in a file only you can read.";

const VERSION: u8 = 1;
const STORE: &str = "saved-links.json";
const KEY_FILE: &str = "saved-links.key";

/// An unlocked private key, held only in memory. Changing the passphrase rotates
/// the key so an older unlock cannot open new entries.
pub struct Access(Key);

#[derive(Serialize, Deserialize)]
struct Store {
    version: u8,
    file_key: bool,
    locked: bool,
    public: [u8; 32],
    private: Vec<u8>,
    links: BTreeMap<String, Vec<u8>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    recovered: BTreeMap<String, Vec<u8>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    resume_keys: BTreeMap<String, Vec<u8>>,
}

impl Store {
    fn aad(&self) -> Vec<u8> {
        let mut aad = b"buraq/v1/saved-links/private-key".to_vec();
        aad.extend([self.version, self.file_key.into(), self.locked.into()]);
        aad.extend(self.public);
        aad
    }

    fn with_key(file_key: bool, root: &Key, passphrase: Option<&[u8]>) -> Result<Self> {
        let private = random_key()?;
        let mut store = Self {
            version: VERSION,
            file_key,
            locked: passphrase.is_some(),
            public: crypto::public_key(&private),
            private: Vec::new(),
            links: BTreeMap::new(),
            recovered: BTreeMap::new(),
            resume_keys: BTreeMap::new(),
        };
        let protected = match passphrase {
            Some(passphrase) => {
                Zeroizing::new(vault::seal(private.as_slice(), passphrase, &mut OsRng)?)
            }
            None => Zeroizing::new(private.to_vec()),
        };
        store.private = crypto::wrap(root, &protected, &store.aad(), &mut OsRng)?;
        Ok(store)
    }

    fn unlock(&self, root: &Key, passphrase: Option<&[u8]>) -> Result<Access> {
        let private = crypto::unwrap(root, &self.private, &self.aad())
            .context("could not decrypt the saved-links store")?;
        let private = if self.locked {
            let passphrase = passphrase.context("saved links are locked")?;
            vault::open(&private, passphrase).context("that saved-links passphrase did not fit")?
        } else {
            private
        };
        let access = Access(Zeroizing::new(private.as_slice().try_into()?));
        ensure!(access.matches(self), "the saved-links key is damaged");
        Ok(access)
    }

    fn insert(&mut self, id: &str, link: &str) -> Result<()> {
        let sealed = crypto::seal(&self.public, link.as_bytes(), id.as_bytes(), &mut OsRng)?;
        self.links.insert(id.to_owned(), sealed);
        Ok(())
    }

    fn insert_recovered(&mut self, entry: &backup::Entry) -> Result<()> {
        let aad = format!("recovered-link:{}", entry.id);
        let plaintext = Zeroizing::new(serde_json::to_vec(entry)?);
        let sealed = crypto::seal(&self.public, &plaintext, aad.as_bytes(), &mut OsRng)?;
        self.recovered.insert(entry.id.clone(), sealed);
        Ok(())
    }

    fn insert_resume_key(&mut self, id: &str, key: &[u8; 32]) -> Result<()> {
        let aad = format!("upload-resume:{id}");
        let sealed = crypto::seal(&self.public, key, aad.as_bytes(), &mut OsRng)?;
        self.resume_keys.insert(id.to_owned(), sealed);
        Ok(())
    }
}

impl Access {
    fn matches(&self, store: &Store) -> bool {
        crypto::public_key(&self.0) == store.public
    }

    fn open(&self, id: &str, sealed: &[u8]) -> Result<Zeroizing<String>> {
        let link = crypto::open(&self.0, sealed, id.as_bytes())?;
        Ok(Zeroizing::new(std::str::from_utf8(&link)?.to_owned()))
    }

    fn open_recovered(&self, id: &str, sealed: &[u8]) -> Result<backup::Entry> {
        let aad = format!("recovered-link:{id}");
        let plain = crypto::open(&self.0, sealed, aad.as_bytes())?;
        Ok(serde_json::from_slice(&plain)?)
    }

    fn open_resume_key(&self, id: &str, sealed: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        let aad = format!("upload-resume:{id}");
        let raw = crypto::open(&self.0, sealed, aad.as_bytes())?;
        let arr: [u8; 32] = raw
            .as_slice()
            .try_into()
            .context("the saved upload resume key is damaged")?;
        Ok(Zeroizing::new(arr))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    Restored,
    Existing,
}

pub struct SavedLinks<'a> {
    state: &'a StateDir,
}

pub struct Snapshot {
    /// Whether the passphrase option is enabled.
    pub protected: bool,
    /// Whether this caller still needs to unlock it.
    pub locked: bool,
    pub links: HashMap<String, Zeroizing<String>>,
    pub recovered: HashMap<String, backup::Entry>,
}

impl<'a> SavedLinks<'a> {
    pub fn new(state: &'a StateDir) -> Self {
        Self { state }
    }

    fn lock(&self) -> Result<File> {
        session::check_state_dir(self.state)?;
        let mut opts = OpenOptions::new();
        opts.create(true).truncate(false).write(true).read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let lock = opts.open(self.state.0.join("saved-links.lock"))?;
        crate::state::lock_exclusive(&lock)?;
        Ok(lock)
    }

    fn read(&self) -> Result<Option<Store>> {
        let store = match File::open(self.state.0.join(STORE)) {
            Ok(file) => serde_json::from_reader::<_, Store>(io::BufReader::new(file))
                .context("could not read the saved-links store")?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        ensure!(
            store.version == VERSION,
            "unknown saved-links store version"
        );
        Ok(Some(store))
    }

    fn write(&self, store: &Store) -> Result<()> {
        let mut tmp = self.temporary()?;
        serde_json::to_writer(&mut tmp, store)?;
        tmp.as_file().sync_all()?;
        tmp.persist(self.state.0.join(STORE))?;
        Ok(())
    }

    fn temporary(&self) -> Result<tempfile::NamedTempFile> {
        let tmp = tempfile::NamedTempFile::new_in(&self.state.0)?;
        #[cfg(windows)]
        crate::win::make_private(tmp.path(), false)?;
        Ok(tmp)
    }

    fn account(&self) -> Result<String> {
        let path = fs::canonicalize(&self.state.0)?;
        Ok(format!(
            "{:x}",
            Sha256::digest(path.as_os_str().as_encoded_bytes())
        ))
    }

    fn root(&self, file_key: bool) -> Result<Key> {
        if file_key {
            return self.file_key();
        }
        keyring::get(&self.account()?, None)
            .context("could not read the system password store for saved links")?
            .context("the saved-links key is missing from the system password store")
    }

    fn file_key(&self) -> Result<Key> {
        let path = self.state.0.join(KEY_FILE);
        let mut bytes = Zeroizing::new(Vec::with_capacity(33));
        open_private(&path)?.take(33).read_to_end(&mut bytes)?;
        Ok(Zeroizing::new(
            bytes
                .as_slice()
                .try_into()
                .context("the saved-links key is damaged")?,
        ))
    }

    /// The boolean is true only when the fallback key is created. The caller
    /// shows the notice in its normal UI, including on detached sends.
    fn new_root(&self) -> Result<(Key, bool, bool)> {
        // The first write was interrupted before the storage notice could be shown.
        if self.state.0.join(KEY_FILE).try_exists()? {
            return Ok((self.file_key()?, true, true));
        }
        let key = random_key()?;
        if let Ok(Some(key)) = keyring::get(&self.account()?, Some(&key)) {
            return Ok((key, false, false));
        }
        let mut tmp = self.temporary()?;
        tmp.write_all(key.as_slice())?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(self.state.0.join(KEY_FILE))?;
        Ok((key, true, true))
    }

    pub(crate) fn wrap_device(&self, secret: &[u8], aad: &[u8]) -> Result<(bool, Vec<u8>)> {
        let _lock = self.lock()?;
        let (root, file_key) = match self.read()? {
            Some(store) => (self.root(store.file_key)?, store.file_key),
            None => {
                let (key, file, _) = self.new_root()?;
                (key, file)
            }
        };
        Ok((file_key, crypto::wrap(&root, secret, aad, &mut OsRng)?))
    }

    pub(crate) fn unwrap_device(
        &self,
        file_key: bool,
        sealed: &[u8],
        aad: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>> {
        crypto::unwrap(&*self.root(file_key)?, sealed, aad).map_err(Into::into)
    }

    fn active(&self, id: &str) -> Result<bool> {
        if TransferId::try_from(id.to_owned()).is_err() {
            return Ok(false);
        }
        Ok(self.state.load(id)?.is_some_and(|record| {
            record.error.is_none() && (record.expires == 0 || record.expires > now())
        }))
    }

    fn prune(&self, store: &mut Store) -> bool {
        let before = store.links.len() + store.resume_keys.len();
        // Keep an entry if a temporary I/O failure prevents checking its record.
        store
            .links
            .retain(|id, _| !matches!(self.active(id), Ok(false)));
        store
            .resume_keys
            .retain(|id, _| !matches!(self.active(id), Ok(false)));
        store.links.len() + store.resume_keys.len() != before
    }

    pub fn forget_ended(&self) -> Result<()> {
        let _guard = self.lock()?;
        if let Some(mut store) = self.read()?
            && self.prune(&mut store)
        {
            self.write(&store)?;
        }
        Ok(())
    }

    /// IDs available for checking status even while saved links are locked.
    pub fn ids(&self) -> Result<Vec<String>> {
        let _guard = self.lock()?;
        Ok(self.read()?.map_or_else(Vec::new, |store| {
            store
                .links
                .into_keys()
                .filter(|id| TransferId::try_from(id.clone()).is_ok())
                .collect()
        }))
    }

    /// Saves a link and its optional resume key together, including while locked.
    pub fn remember(&self, id: &str, link: &str, resume_key: Option<&[u8; 32]>) -> Result<bool> {
        let _guard = self.lock()?;
        if !self.active(id)? {
            return Ok(false);
        }
        let (mut store, notice) = match self.read()? {
            Some(store) => (store, false),
            None => {
                let (root, file_key, notice) = self.new_root()?;
                (Store::with_key(file_key, &root, None)?, notice)
            }
        };
        self.prune(&mut store);
        store.insert(id, link)?;
        store.recovered.remove(id);
        if let Some(key) = resume_key {
            store.insert_resume_key(id, key)?;
        }
        self.write(&store)?;
        Ok(notice)
    }

    /// Saves validated recovery links without attaching them to existing sender records.
    /// Existing links and records always win, even if the backup carries a different key.
    pub fn recover(&self, entries: &[backup::Entry]) -> Result<Vec<Recovery>> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let _guard = self.lock()?;
        let mut store = match self.read()? {
            Some(store) => store,
            None => {
                let (root, file_key, _) = self.new_root()?;
                Store::with_key(file_key, &root, None)?
            }
        };
        let mut results = Vec::with_capacity(entries.len());
        for entry in entries {
            let id = &entry.id;
            if store.links.contains_key(id)
                || store.recovered.contains_key(id)
                || self.state.load(id)?.is_some()
            {
                results.push(Recovery::Existing);
            } else {
                store.insert_recovered(entry)?;
                results.push(Recovery::Restored);
            }
        }
        if results.contains(&Recovery::Restored) {
            self.write(&store)?;
        }
        Ok(results)
    }

    /// Opens a transfer's sealed upload resume key, honoring any saved-links passphrase lock.
    pub fn open_resume_key(
        &self,
        id: &str,
        access: Option<&Access>,
    ) -> Result<Option<Zeroizing<[u8; 32]>>> {
        let _guard = self.lock()?;
        let Some(store) = self.read()? else {
            return Ok(None);
        };
        let Some(sealed) = store.resume_keys.get(id) else {
            return Ok(None);
        };
        let default_access;
        let access = if store.locked {
            access
                .filter(|access| access.matches(&store))
                .context("saved links are locked; unlock them with your passphrase to resume")?
        } else {
            default_access = store.unlock(&self.root(store.file_key)?, None)?;
            &default_access
        };
        Ok(Some(access.open_resume_key(id, sealed)?))
    }

    /// Drops the upload resume key once an upload finishes, keeping its saved link intact.
    pub fn forget_resume_key(&self, id: &str) -> Result<()> {
        let _guard = self.lock()?;
        if let Some(mut store) = self.read()?
            && store.resume_keys.remove(id).is_some()
        {
            self.write(&store)?;
        }
        Ok(())
    }

    /// Whether the saved-links store requires a passphrase to unlock.
    pub fn is_locked(&self) -> Result<bool> {
        let _guard = self.lock()?;
        Ok(self.read()?.is_some_and(|store| store.locked))
    }

    /// Drops just this ID, even when the credential store is unavailable or locked.
    pub fn forget(&self, id: &str) -> Result<()> {
        let _guard = self.lock()?;
        if let Some(mut store) = self.read()? {
            let link = store.links.remove(id).is_some();
            let resume_key = store.resume_keys.remove(id).is_some();
            if link || resume_key {
                store.recovered.remove(id);
                self.write(&store)?;
            }
        }
        Ok(())
    }

    pub fn forget_recovered(&self, id: &str) -> Result<()> {
        let _guard = self.lock()?;
        if let Some(mut store) = self.read()?
            && store.recovered.remove(id).is_some()
        {
            self.write(&store)?;
        }
        Ok(())
    }

    pub fn unlock(&self, passphrase: &[u8]) -> Result<Access> {
        let _guard = self.lock()?;
        let store = self.read()?.context("there are no saved links to unlock")?;
        ensure!(store.locked, "saved links are already unlocked");
        store.unlock(&self.root(store.file_key)?, Some(passphrase))
    }

    pub fn snapshot(&self, access: Option<&Access>) -> Result<Snapshot> {
        let _guard = self.lock()?;
        let mut view = Snapshot {
            protected: false,
            locked: false,
            links: HashMap::new(),
            recovered: HashMap::new(),
        };
        let Some(mut store) = self.read()? else {
            return Ok(view);
        };
        if self.prune(&mut store) {
            self.write(&store)?;
        }
        view.protected = store.locked;

        let default_access;
        let access = if store.locked {
            let Some(access) = access.filter(|access| access.matches(&store)) else {
                view.locked = true;
                return Ok(view);
            };
            access
        } else if store.links.is_empty() && store.recovered.is_empty() {
            return Ok(view);
        } else {
            default_access = store.unlock(&self.root(store.file_key)?, None)?;
            &default_access
        };
        for (id, sealed) in store.links {
            let link = access
                .open(&id, &sealed)
                .context("could not decrypt a saved link")?;
            view.links.insert(id, link);
        }
        for (id, sealed) in store.recovered {
            let entry = access.open_recovered(&id, &sealed)?;
            view.recovered.insert(id, entry);
        }
        Ok(view)
    }

    pub fn recovered_count(&self) -> Result<usize> {
        let _guard = self.lock()?;
        Ok(self.read()?.map_or(0, |store| store.recovered.len()))
    }

    /// Enables or disables passphrase protection as one transaction. Re-encrypting the
    /// entries prevents access with the old private key after the switch.
    pub fn set_passphrase(&self, current: Option<&[u8]>, new: Option<&[u8]>) -> Result<bool> {
        let _guard = self.lock()?;
        ensure!(
            new.is_none_or(|pass| !pass.is_empty()),
            "enter a passphrase"
        );
        let old = self.read()?;
        if new.is_none() && old.as_ref().is_none_or(|store| !store.locked) {
            return Ok(false);
        }
        let (root, file_key, notice) = match &old {
            Some(store) => (self.root(store.file_key)?, store.file_key, false),
            None => self.new_root()?,
        };
        let old_access = old
            .as_ref()
            .map(|store| store.unlock(&root, current))
            .transpose()?;
        let mut changed = Store::with_key(file_key, &root, new)?;
        if let (Some(old), Some(access)) = (old, old_access) {
            for (id, sealed) in old.links {
                if !matches!(self.active(&id), Ok(false)) {
                    changed.insert(&id, &access.open(&id, &sealed)?)?;
                }
            }
            for (id, sealed) in old.recovered {
                changed.insert_recovered(&access.open_recovered(&id, &sealed)?)?;
            }
            for (id, sealed) in old.resume_keys {
                if !matches!(self.active(&id), Ok(false)) {
                    let key = access.open_resume_key(&id, &sealed)?;
                    changed.insert_resume_key(&id, &key)?;
                }
            }
        }
        self.write(&changed)?;
        Ok(notice)
    }

    /// Imports the old desktop-only plaintext map after it has been sealed successfully.
    /// Records are separate, so stopped and expired transfers can be discarded during import.
    pub fn import_desktop(&self, path: &Path) -> Result<bool> {
        let _guard = self.lock()?;
        let draft = path.with_extension("json.tmp");
        let mut entries = BTreeMap::new();
        let mut imported = Vec::new();
        for old in [path, draft.as_path()] {
            if !old.try_exists()? {
                continue;
            }
            let read = serde_json::from_reader::<_, HashMap<String, Zeroizing<String>>>(
                io::BufReader::new(open_private(old)?),
            );
            match read {
                Ok(legacy) => {
                    for (id, link) in legacy {
                        if valid_legacy_link(&id, &link) && self.active(&id)? {
                            entries.entry(id).or_insert(link);
                        }
                    }
                }
                // The old app never committed a draft it couldn't finish writing.
                Err(_) if old == draft => {}
                Err(error) => return Err(error).context("could not read the old desktop links"),
            }
            imported.push(old);
        }
        let mut notice = false;
        if !entries.is_empty() {
            let mut store = match self.read()? {
                Some(store) => store,
                None => {
                    let (root, file_key, fallback) = self.new_root()?;
                    notice = fallback;
                    Store::with_key(file_key, &root, None)?
                }
            };
            for (id, link) in entries {
                if !store.links.contains_key(&id) {
                    store.insert(&id, &link)?;
                }
            }
            self.write(&store)?;
        }
        for old in imported {
            fs::remove_file(old).context("could not remove the old desktop links file")?;
        }
        Ok(notice)
    }
}

fn random_key() -> Result<Key> {
    let mut key = Zeroizing::new([0; 32]);
    OsRng
        .try_fill_bytes(key.as_mut())
        .map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    Ok(key)
}

fn open_private(path: &Path) -> Result<File> {
    crate::session::open_private(path)
        .context("the saved-links file is not private")?
        .context("invalid saved-links file")
}

fn valid_legacy_link(id: &str, link: &str) -> bool {
    link.len() <= 2048
        && url::Url::parse(link).is_ok_and(|url| {
            matches!(url.scheme(), "https" | "http")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.path().strip_prefix("/t/") == Some(id)
                && url
                    .fragment()
                    .is_some_and(|fragment| MasterKey::from_fragment(fragment).is_ok())
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Record;

    fn state() -> (tempfile::TempDir, StateDir) {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        crate::win::make_private(dir.path(), true).unwrap();
        let state = StateDir(dir.path().to_owned());
        let tmp = SavedLinks::new(&state).temporary().unwrap();
        fs::write(tmp.path(), [42; 32]).unwrap();
        tmp.persist(dir.path().join(KEY_FILE)).unwrap();
        (dir, state)
    }

    fn transfer(state: &StateDir, expires: u64) -> (String, Zeroizing<String>) {
        let id = String::from(buraq_crypto_core::new_transfer_id(&mut OsRng).unwrap());
        state
            .store(
                &id,
                &Record {
                    origin: "https://api.example.org".into(),
                    manage_token: Zeroizing::new("test-token".into()),
                    name: "Sample".into(),
                    size: 42,
                    created: now(),
                    expires,
                    segments: 1,
                    locked: false,
                    error: None,
                    pending_close: false,
                },
            )
            .unwrap();
        let fragment = MasterKey::generate(&mut OsRng).unwrap().fragment();
        let link = Zeroizing::new(format!(
            "https://s.example.org/t/{id}#{}",
            fragment.as_str()
        ));
        (id, link)
    }

    #[test]
    fn concurrent_writers_share_an_encrypted_list() {
        let (dir, state) = state();
        let first = transfer(&state, 0);
        let second = transfer(&state, 0);
        std::thread::scope(|scope| {
            let writers = [&first, &second].map(|(id, link)| {
                scope.spawn(|| {
                    let other = StateDir(dir.path().to_owned());
                    SavedLinks::new(&other).remember(id, link, None).unwrap()
                })
            });
            let [first, second] = writers.map(|writer| writer.join().unwrap());
            assert_ne!(
                first, second,
                "only the first writer announces the fallback"
            );
        });
        let store = SavedLinks::new(&state);
        let snapshot = store.snapshot(None).unwrap();
        let raw = fs::read_to_string(dir.path().join(STORE)).unwrap();
        for (id, link) in [&first, &second] {
            assert_eq!(snapshot.links[id].as_str(), link.as_str());
            assert!(!raw.contains(link.as_str()));
        }
        state.remove(&first.0);
        assert_eq!(store.ids().unwrap(), [second.0]);
    }

    #[test]
    fn locked_links_can_be_added_and_forgotten_without_unlocking() {
        let (dir, state) = state();
        let store = SavedLinks::new(&state);
        let (first, link) = transfer(&state, 0);
        store.remember(&first, &link, None).unwrap();
        store.set_passphrase(None, Some(b"correct horse")).unwrap();
        let another_client = StateDir(dir.path().to_owned());
        let other = SavedLinks::new(&another_client);
        let (second, new_link) = transfer(&another_client, 0);
        other.remember(&second, &new_link, None).unwrap();
        assert!(other.snapshot(None).unwrap().locked);
        assert!(other.unlock(b"wrong horse").is_err());
        another_client.remove(&first);
        let access = store.unlock(b"correct horse").unwrap();
        assert_eq!(store.ids().unwrap(), std::slice::from_ref(&second));
        assert_eq!(
            store.snapshot(Some(&access)).unwrap().links[&second].as_str(),
            new_link.as_str()
        );
        other.set_passphrase(Some(b"correct horse"), None).unwrap();
        assert!(!store.snapshot(None).unwrap().protected);
        store.set_passphrase(None, Some(b"new horse")).unwrap();
        assert!(
            other.snapshot(Some(&access)).unwrap().locked,
            "old unlock must stop working"
        );
    }

    #[test]
    fn migrates_legacy_links_and_drops_ended_entries() {
        let (dir, state) = state();
        let store = SavedLinks::new(&state);
        let (id, link) = transfer(&state, now() + 600);
        let (expired, old_link) = transfer(&state, now() - 1);
        let file = store.temporary().unwrap();
        serde_json::to_writer(
            file.as_file(),
            &HashMap::from([(&id, &link), (&expired, &old_link)]),
        )
        .unwrap();
        let legacy = dir.path().join("links.json");
        file.persist(&legacy).unwrap();
        let draft = legacy.with_extension("json.tmp");
        let file = store.temporary().unwrap();
        fs::write(file.path(), b"{").unwrap();
        file.persist(&draft).unwrap();
        store.import_desktop(&legacy).unwrap();
        assert!(!legacy.exists());
        assert!(!draft.exists());
        assert_eq!(store.ids().unwrap(), std::slice::from_ref(&id));
        assert_eq!(
            store.snapshot(None).unwrap().links[&id].as_str(),
            link.as_str()
        );
        let mut record = state.load(&id).unwrap().unwrap();
        record.expires = now() - 1;
        state.replace(&id, &record).unwrap();
        store.forget_ended().unwrap();
        assert!(store.ids().unwrap().is_empty());
    }

    #[test]
    fn forgetting_a_link_forgets_its_resume_key() {
        let (_dir, state) = state();
        let store = SavedLinks::new(&state);
        let (id, link) = transfer(&state, 0);
        store.remember(&id, &link, Some(&[7; 32])).unwrap();
        assert!(store.open_resume_key(&id, None).unwrap().is_some());
        store.forget(&id).unwrap();
        assert!(store.ids().unwrap().is_empty());
        assert!(store.open_resume_key(&id, None).unwrap().is_none());
    }
}
