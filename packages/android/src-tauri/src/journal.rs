//! The journal: every change the server has not answered yet, in a file of
//! the app's own (`journal.log`, mode 0600, beside `connection.json`). The
//! webview may clear the copy when the phone runs low on space; it cannot
//! touch this. The Worker keeps it equal to the copy's queue
//! (`worker/journal.ts`) and puts back from it what a cleared copy lost.
//!
//! **The file** is a row of records, each with a checksum. A change is
//! appended and forced to disk. A record that is cut short or damaged is
//! passed over, and the ones around it are still read. What an entry means
//! is the Worker's business: here it is an id and a text.
//!
//! **What could not be read is kept.** Its bytes go to `journal.damaged`
//! before the file is written anew, and how many such records there are is
//! told at each opening. They may hold what a scrub is to erase, so a later
//! scrub or emptied trash removes them.
//!
//! **Room.** `journal.reserve` holds a mebibyte of nothing. When the phone is
//! full it is given up, so that the change at hand still fits.
//!
//! **What was typed does not stay behind.** A removed or replaced entry is
//! still in the file until the file is written anew, so it is written anew
//! when an entry is replaced (a scrub masks text so), when the Worker asks,
//! when the leftovers outweigh the rest, and at each start. When nothing is
//! left it is cut to nothing.
//!
//! **The door.** The Worker's messages pass through the page, so they are
//! sealed (`seal.rs`). One sent before is refused too: each opening starts a
//! session, and the messages in it are counted.

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{prelude::BASE64_STANDARD, Engine};
use ring::{
    digest::{digest, SHA256},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{connection::Refusal, seal::Seal};

/// How each record starts. The first byte is never part of UTF-8 text, so it is not found inside one.
const MARK: [u8; 4] = [0xff, b'A', b'J', 0xfe];
/// The mark, the length of the text, and its SHA-256.
const HEAD: usize = 4 + 4 + 32;
/// Leftovers under this size wait for a better moment.
const SPARE: usize = 64 * 1024;
/// The room kept for a full phone, and how long to wait before taking it again.
const RESERVE: usize = 1024 * 1024;
const RESERVE_AGAIN: Duration = Duration::from_secs(60);

#[derive(Clone, Default, Serialize, Deserialize)]
struct Record {
    /// Entries to keep: an id and its text. An id that is there already is replaced.
    put: Vec<(String, String)>,
    remove: Vec<String>,
}

fn framed(record: &Record) -> io::Result<Vec<u8>> {
    let text = serde_json::to_vec(record)?;
    let length = u32::try_from(text.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let mut bytes = Vec::with_capacity(HEAD + text.len());
    bytes.extend_from_slice(&MARK);
    bytes.extend_from_slice(&length.to_le_bytes());
    bytes.extend_from_slice(digest(&SHA256, &text).as_ref());
    bytes.extend_from_slice(&text);
    Ok(bytes)
}

/// The record these bytes start with and its size, or None when it is not whole.
fn record_at(bytes: &[u8]) -> Option<(Record, usize)> {
    let head = bytes.get(..HEAD)?;
    if head[..4] != MARK {
        return None;
    }
    let size = HEAD.checked_add(u32::from_le_bytes(head[4..8].try_into().ok()?) as usize)?;
    let text = bytes.get(HEAD..size)?;
    if digest(&SHA256, text).as_ref() != &head[8..] {
        return None;
    }
    Some((serde_json::from_slice(text).ok()?, size))
}

#[derive(Clone, Default)]
struct Entries {
    live: BTreeMap<String, String>,
    /// About how many bytes of the file belong to entries that are gone.
    left: usize,
}

impl Entries {
    /// Takes a record in. Says whether it replaced an entry.
    fn take(&mut self, record: Record) -> bool {
        let mut replaced = false;
        for (id, text) in record.put {
            if let Some(old) = self.live.insert(id, text) {
                self.left += HEAD + old.len();
                replaced = true;
            }
        }
        for id in record.remove {
            self.left += HEAD + self.live.remove(&id).map_or(0, |old| old.len());
        }
        replaced
    }
}

/// Bytes of the file that are no whole record.
#[derive(Clone, PartialEq)]
struct Damaged {
    /// False for the end of a file that was cut short: that change was being written, and was never confirmed.
    counts: bool,
    bytes: Vec<u8>,
}

impl Damaged {
    /// None when there is nothing in it: a file may end in zeros after a power cut.
    fn found(bytes: &[u8], last: bool) -> Option<Self> {
        let begun = bytes.len() < HEAD && bytes.starts_with(&MARK[..bytes.len().min(4)])
            || bytes.len() >= HEAD && bytes[..4] == MARK && HEAD + u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize > bytes.len();
        bytes.iter().any(|byte| *byte != 0).then(|| Self { counts: !(last && begun), bytes: bytes.to_vec() })
    }
}

/// `journal.damaged`: for each piece, whether it counts (a byte), its length (four bytes), and the piece as it was found.
fn read_damaged(path: &Path) -> io::Result<Vec<Damaged>> {
    let bytes = match fs::read(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        read => read?,
    };
    let mut rest = &bytes[..];
    let mut pieces = Vec::new();
    while !rest.is_empty() {
        let size = rest.get(1..5).map_or(usize::MAX, |size| u32::from_le_bytes([size[0], size[1], size[2], size[3]]) as usize);
        let Some(piece) = size.checked_add(5).and_then(|end| rest.get(5..end)) else {
            // Not as it was written. It is carried along as it is.
            pieces.push(Damaged { counts: false, bytes: rest.to_vec() });
            break;
        };
        pieces.push(Damaged { counts: rest[0] == 1, bytes: piece.to_vec() });
        rest = &rest[5 + size..];
    }
    Ok(pieces)
}

struct Journal {
    path: PathBuf,
    file: fs::File,
    entries: Entries,
    /// False after a failed write: what the file holds is not known, so the next write makes a new one.
    sound: bool,
    /// How many damaged records were found and not yet erased by a scrub.
    damaged: usize,
    /// Those that are in `journal.log` alone. It is not written anew before they are in `journal.damaged`.
    unsaved: Vec<Damaged>,
    /// When the last damage was found.
    found: SystemTime,
    /// `journal.reserve` is there.
    reserve: bool,
    /// When it was last given up, or could not be made.
    without: Option<Instant>,
    /// How large everything in the folder may be, as if the phone were full.
    #[cfg(test)]
    room: Option<u64>,
}

fn open_file(path: &Path, fresh: bool) -> io::Result<fs::File> {
    fs::OpenOptions::new().append(true).create(true).create_new(fresh).mode(0o600).open(path)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    fs::File::open(path.parent().ok_or(io::ErrorKind::NotFound)?)?.sync_all()
}

/// ENOSPC, or EDQUOT.
fn no_room(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(28 | 122))
}

impl Journal {
    fn open(directory: &Path) -> io::Result<Self> {
        fs::create_dir_all(directory)?;
        let path = directory.join("journal.log");
        // Left by a rewrite that was cut short: the file itself is still the whole one.
        for left in ["tmp", "damaged-tmp", "reserve-tmp"] {
            let _ = fs::remove_file(path.with_extension(left));
        }
        let bytes = match fs::read(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            read => read?,
        };
        let file = open_file(&path, false)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        sync_directory(&path)?;
        let aside = path.with_extension("damaged");
        let saved = read_damaged(&aside).unwrap_or_default();
        let mut journal = Self {
            reserve: fs::metadata(path.with_extension("reserve")).is_ok_and(|reserve| reserve.len() == RESERVE as u64),
            path,
            file,
            entries: Entries::default(),
            sound: true,
            damaged: 0,
            unsaved: Vec::new(),
            found: fs::metadata(&aside).and_then(|aside| aside.modified()).unwrap_or(UNIX_EPOCH),
            without: None,
            #[cfg(test)]
            room: None,
        };
        let mut at = 0;
        while at < bytes.len() {
            if let Some((record, size)) = record_at(&bytes[at..]) {
                journal.entries.take(record);
                at += size;
            } else {
                journal.sound = false;
                let next = bytes[at + 1..].windows(MARK.len()).position(|four| four == MARK).map_or(bytes.len(), |next| at + 1 + next);
                // One that is saved already was found by a start that got no further.
                journal.unsaved.extend(Damaged::found(&bytes[at..next], next == bytes.len()).filter(|piece| !saved.contains(piece)));
                at = next;
            }
        }
        if !journal.unsaved.is_empty() {
            journal.found = SystemTime::now();
        }
        journal.damaged = saved.iter().chain(&journal.unsaved).filter(|piece| piece.counts).count();
        if !journal.sound || journal.entries.left > 0 {
            // With no room for it now, the next write does it.
            let _ = journal.rewrite(journal.entries.clone());
        }
        journal.keep_reserve();
        Ok(journal)
    }

    /// Writes the change to disk, and returns whether nothing of a gone entry is left in the file. `erased` is when the
    /// newest scrub or emptied trash was, if there is one the shell was not told of.
    fn write(&mut self, change: Record, purge: bool, erased: Option<u64>) -> io::Result<bool> {
        let forgotten = erased.is_none_or(|at| self.forget_damaged(UNIX_EPOCH + Duration::from_millis(at)).is_ok());
        let clean = match self.put_down(change.clone(), purge) {
            Err(error) if no_room(&error) && self.give_up_reserve() => self.put_down(change, purge),
            other => other,
        }?;
        self.keep_reserve();
        Ok(clean && forgotten)
    }

    fn put_down(&mut self, change: Record, purge: bool) -> io::Result<bool> {
        if !self.sound {
            let mut next = self.entries.clone();
            next.take(change);
            self.rewrite(next)?;
            return Ok(true);
        }
        let mut anew = purge;
        if !change.put.is_empty() || !change.remove.is_empty() {
            let gone: HashSet<&String> = change.remove.iter().collect();
            if change.put.is_empty() && self.entries.live.keys().all(|id| gone.contains(id)) {
                self.rewrite(Entries::default())?;
                return Ok(true);
            }
            // Whatever the rewrite below comes to, the change is on disk first.
            let before = self.file.metadata()?.len();
            let written = framed(&change).and_then(|bytes| {
                self.room_for(bytes.len())?;
                self.file.write_all(&bytes)?;
                self.file.sync_data()
            });
            if let Err(error) = written {
                // Without the part that was written, the file is as it was.
                self.sound = self.file.set_len(before).is_ok();
                return Err(error);
            }
            anew |= self.entries.take(change);
        }
        let left = self.entries.left;
        let heavy = left > SPARE && left > self.entries.live.values().map(String::len).sum();
        if left > 0 && (anew || heavy) {
            let _ = self.rewrite(self.entries.clone());
        }
        Ok(self.entries.left == 0)
    }

    /// Makes the file hold these entries and nothing else. A crash leaves the old file or the new one, whole.
    fn rewrite(&mut self, mut entries: Entries) -> io::Result<()> {
        self.save_damaged()?;
        let was_sound = self.sound;
        self.sound = false;
        if entries.live.is_empty() {
            self.file.set_len(0)?;
            self.file.sync_all()?;
        } else {
            let mut bytes = Vec::new();
            for (id, text) in &entries.live {
                bytes.extend(framed(&Record { put: vec![(id.clone(), text.clone())], remove: Vec::new() })?);
            }
            match self.replace("journal.log", "tmp", &bytes) {
                Ok(file) => self.file = file,
                Err(error) => {
                    // The old file was not touched.
                    self.sound = was_sound;
                    return Err(error);
                }
            }
            sync_directory(&self.path)?;
        }
        entries.left = 0;
        self.entries = entries;
        self.sound = true;
        Ok(())
    }

    /// Writes a file of the folder anew: whole under another name first, and then in the old one's place.
    fn replace(&self, name: &str, temporary: &str, bytes: &[u8]) -> io::Result<fs::File> {
        let temporary = self.path.with_extension(temporary);
        let _ = fs::remove_file(&temporary);
        let made = (|| {
            self.room_for(bytes.len())?;
            let mut file = open_file(&temporary, true)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            fs::rename(&temporary, self.path.with_file_name(name))?;
            Ok(file)
        })();
        if made.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        made
    }

    fn save_damaged(&mut self) -> io::Result<()> {
        if self.unsaved.is_empty() {
            return Ok(());
        }
        let mut bytes = Vec::new();
        for piece in read_damaged(&self.path.with_extension("damaged"))?.iter().chain(&self.unsaved) {
            bytes.push(u8::from(piece.counts));
            bytes.extend_from_slice(&u32::try_from(piece.bytes.len()).map_err(|_| io::ErrorKind::InvalidInput)?.to_le_bytes());
            bytes.extend_from_slice(&piece.bytes);
        }
        self.replace("journal.damaged", "damaged-tmp", &bytes)?;
        sync_directory(&self.path)?;
        self.unsaved.clear();
        Ok(())
    }

    /// Something was erased at this time: damage found before it may hold a copy.
    fn forget_damaged(&mut self, erased: SystemTime) -> io::Result<()> {
        if erased < self.found {
            return Ok(());
        }
        self.unsaved.clear();
        match fs::remove_file(self.path.with_extension("damaged")) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            removed => {
                removed?;
                sync_directory(&self.path)?;
            }
        }
        self.damaged = 0;
        Ok(())
    }

    /// Makes the reserve when it is not there. It is filled with noise, so that no file system can store it as less.
    fn keep_reserve(&mut self) {
        if self.reserve || self.without.is_some_and(|since| since.elapsed() < RESERVE_AGAIN) {
            return;
        }
        let mut noise = vec![0; RESERVE];
        self.reserve = SystemRandom::new().fill(&mut noise).is_ok() && self.replace("journal.reserve", "reserve-tmp", &noise).is_ok();
        self.without = (!self.reserve).then(Instant::now);
    }

    /// Says whether there is room now that there was not before.
    fn give_up_reserve(&mut self) -> bool {
        let there = self.reserve && fs::remove_file(self.path.with_extension("reserve")).is_ok();
        self.reserve = false;
        self.without = Some(Instant::now());
        let _ = sync_directory(&self.path);
        there
    }

    #[cfg(not(test))]
    fn room_for(&self, _more: usize) -> io::Result<()> {
        Ok(())
    }
    #[cfg(test)]
    fn room_for(&self, more: usize) -> io::Result<()> {
        match self.room {
            Some(room) if tests::size_of(self.path.parent().unwrap()) + more as u64 > room => Err(io::Error::from_raw_os_error(28)),
            _ => Ok(()),
        }
    }
}

/// What the Worker asks, once opened (`worker/seal.ts`).
#[derive(Deserialize)]
#[serde(tag = "ask", rename_all = "lowercase")]
enum Ask {
    Open { nonce: String },
    Write { session: String, n: u64, put: Vec<(String, String)>, remove: Vec<String>, purge: bool, erased: Option<u64> },
}

const TO_SHELL: &str = "atlas-journal-ask";
const TO_WORKER: &str = "atlas-journal-answer";

/// The one way to the journal. No `Debug`: it holds what was typed.
pub struct Door {
    directory: PathBuf,
    seal: Arc<Seal>,
    journal: Option<Journal>,
    /// The session of the last opening, and the number of its last message.
    session: Option<(String, u64)>,
}

impl Door {
    pub fn new(directory: &Path, seal: Arc<Seal>) -> Self {
        Self { directory: directory.to_owned(), seal, journal: None, session: None }
    }

    /// Opens the journal, if that was not done yet. When it cannot be opened, the Worker's first question tries again.
    pub fn open_early(&mut self) {
        if self.journal.is_none() {
            self.journal = Journal::open(&self.directory).ok();
        }
    }

    /// Answers one sealed message with another.
    pub fn ask(&mut self, sealed: &str) -> Result<String, Refusal> {
        // The one answer to a message the Worker did not seal. It says nothing about the journal.
        let refused = || Refusal::new("refused", "That is not for the page to ask.");
        let text = self.seal.unseal(TO_SHELL, sealed).ok_or_else(refused)?;
        let answer = match serde_json::from_slice(&text).map_err(|_| refused())? {
            Ask::Open { nonce } => self.open(nonce),
            Ask::Write { session, n, put, remove, purge, erased } => {
                let error = match (&mut self.session, &mut self.journal) {
                    (Some((open, last)), Some(journal)) if *open == session && n > *last => {
                        *last = n;
                        journal.write(Record { put, remove }, purge, erased).map(|clean| (clean, journal.damaged)).map_err(|_| "unwritable")
                    }
                    _ => Err("session"),
                };
                match error {
                    Ok((clean, damaged)) => json!({ "to": n, "session": session, "clean": clean, "damaged": damaged }),
                    Err(why) => json!({ "to": n, "session": session, "error": why }),
                }
            }
        };
        self.seal.seal(TO_WORKER, answer.to_string().into_bytes()).ok_or_else(refused)
    }

    fn open(&mut self, nonce: String) -> Value {
        self.session = None;
        self.open_early();
        match (&self.journal, self.seal.random()) {
            (Some(journal), Some(session)) => {
                let session = BASE64_STANDARD.encode(session);
                self.session = Some((session.clone(), 0));
                json!({ "to": nonce, "session": session, "entries": journal.entries.live.values().collect::<Vec<_>>(), "damaged": journal.damaged })
            }
            _ => json!({ "to": nonce, "error": "unreadable" }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!("atlas-android-journal-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        directory
    }
    fn put(id: &str, text: &str) -> Record {
        Record { put: vec![(id.into(), text.into())], remove: Vec::new() }
    }
    fn remove(id: &str) -> Record {
        Record { put: Vec::new(), remove: vec![id.into()] }
    }
    fn ids(journal: &Journal) -> Vec<&str> {
        journal.entries.live.keys().map(String::as_str).collect()
    }
    pub(super) fn size_of(directory: &Path) -> u64 {
        fs::read_dir(directory).unwrap().map(|file| file.unwrap().metadata().unwrap().len()).sum()
    }
    fn holds(directory: &Path, text: &str) -> bool {
        fs::read(directory.join("journal.log")).unwrap().windows(text.len()).any(|part| part == text.as_bytes())
    }

    #[test]
    fn a_record_cut_short_anywhere_or_damaged_costs_no_other() {
        let directory = scratch("torn");
        let file = directory.join("journal.log");
        let mut journal = Journal::open(&directory).unwrap();
        journal.write(put("1", "first"), false, None).unwrap();
        journal.write(put("2", "second"), false, None).unwrap();
        let two = fs::metadata(&file).unwrap().len() as usize;
        journal.write(put("3", "third"), false, None).unwrap();
        let whole = fs::read(&file).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        for cut in two..whole.len() {
            fs::write(&file, &whole[..cut]).unwrap();
            let mut journal = Journal::open(&directory).unwrap();
            assert_eq!(ids(&journal), ["1", "2"], "cut at {cut}");
            // What is written after it is found again.
            journal.write(put("4", "fourth"), false, None).unwrap();
            assert_eq!(ids(&Journal::open(&directory).unwrap()), ["1", "2", "4"]);
        }
        for at in 0..two / 2 {
            let mut bytes = whole.clone();
            bytes[at] ^= 0x55;
            fs::write(&file, &bytes).unwrap();
            let journal = Journal::open(&directory).unwrap();
            assert!(ids(&journal).ends_with(&["2", "3"]), "damaged at {at}");
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn nothing_of_a_replaced_or_removed_entry_stays_in_the_file() {
        let directory = scratch("purge");
        let mut journal = Journal::open(&directory).unwrap();
        journal.write(put("1", "the secret words"), false, None).unwrap();
        journal.write(put("2", "other"), false, None).unwrap();
        // Masked by a scrub.
        assert!(journal.write(put("1", "[scrubbed]"), false, None).unwrap());
        assert!(!holds(&directory, "secret") && holds(&directory, "scrubbed") && holds(&directory, "other"));
        // Answered: gone when asked, and at the next start.
        assert!(!journal.write(remove("2"), false, None).unwrap());
        assert!(holds(&directory, "other"));
        assert!(journal.write(Record::default(), true, None).unwrap());
        assert!(!holds(&directory, "other"));
        journal.write(put("3", "third"), false, None).unwrap();
        journal.write(remove("3"), false, None).unwrap();
        assert_eq!(ids(&Journal::open(&directory).unwrap()), ["1"]);
        assert!(!holds(&directory, "third"));
        // The last one: nothing is left at all.
        let mut journal = Journal::open(&directory).unwrap();
        assert!(journal.write(remove("1"), false, None).unwrap());
        assert_eq!(fs::metadata(directory.join("journal.log")).unwrap().len(), 0);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn leftovers_do_not_pile_up_and_a_large_entry_is_kept_whole() {
        let directory = scratch("size");
        let mut journal = Journal::open(&directory).unwrap();
        let large = "x\"\n".repeat(3 * 1024 * 1024);
        journal.write(put("large", &large), false, None).unwrap();
        assert_eq!(Journal::open(&directory).unwrap().entries.live["large"], large);
        journal.write(put("kept", "kept"), false, None).unwrap();
        journal.write(remove("large"), false, None).unwrap();
        for n in 0..2000 {
            journal.write(put(&n.to_string(), &"y".repeat(400)), false, None).unwrap();
            journal.write(remove(&n.to_string()), false, None).unwrap();
            assert!(fs::metadata(directory.join("journal.log")).unwrap().len() < 200 * 1024);
        }
        assert_eq!(ids(&Journal::open(&directory).unwrap()), ["kept"]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_full_phone_takes_one_more_change_from_the_reserve_and_then_says_no() {
        let directory = scratch("full");
        let reserve = directory.join("journal.reserve");
        let mut journal = Journal::open(&directory).unwrap();
        journal.write(put("1", "first"), false, None).unwrap();
        assert_eq!(fs::metadata(&reserve).unwrap().len(), RESERVE as u64);
        journal.room = Some(size_of(&directory));
        journal.write(put("2", &"second".repeat(1000)), false, None).unwrap();
        assert!(!reserve.exists());
        // And when that is used up too.
        journal.room = Some(size_of(&directory));
        assert!(journal.write(put("3", "third"), false, None).is_err());
        assert_eq!(ids(&journal), ["1", "2"]);
        assert!(!holds(&directory, "third"));
        // A write that broke off in the middle, on a device with no room, and one after it.
        journal.room = None;
        journal.file = fs::OpenOptions::new().append(true).open("/dev/full").unwrap();
        assert!(journal.write(put("3", "third"), false, None).is_err());
        journal.without = None;
        journal.write(put("3", "third"), false, None).unwrap();
        assert_eq!(fs::metadata(&reserve).unwrap().len(), RESERVE as u64);
        assert_eq!(ids(&Journal::open(&directory).unwrap()), ["1", "2", "3"]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_damaged_record_is_kept_aside_and_told_of_until_a_scrub() {
        let directory = scratch("damaged");
        let (file, aside) = (directory.join("journal.log"), directory.join("journal.damaged"));
        let mut journal = Journal::open(&directory).unwrap();
        journal.write(put("1", "first"), false, None).unwrap();
        let one = fs::metadata(&file).unwrap().len() as usize;
        journal.write(put("2", "second"), false, None).unwrap();
        journal.write(put("3", "third"), false, None).unwrap();
        let mut bytes = fs::read(&file).unwrap();
        bytes[one + HEAD + 3] ^= 1;
        fs::write(&file, &bytes).unwrap();
        let mut journal = Journal::open(&directory).unwrap();
        assert_eq!((ids(&journal), journal.damaged), (vec!["1", "3"], 1));
        assert!(!holds(&directory, "second"));
        assert_eq!(fs::metadata(&aside).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(fs::read(&aside).unwrap().windows(6).any(|part| part == b"second"));
        // Found again by a start after one that was cut short, it is one still.
        fs::write(&file, &bytes).unwrap();
        journal = Journal::open(&directory).unwrap();
        assert_eq!(journal.damaged, 1);
        // Something erased before it was found was erased here then. Something erased since may be in it.
        journal.write(Record::default(), true, Some(1000)).unwrap();
        assert!(aside.exists());
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        assert!(journal.write(Record::default(), true, Some(now + 1000)).unwrap());
        assert!(!aside.exists());
        assert_eq!(Journal::open(&directory).unwrap().damaged, 0);
        fs::remove_dir_all(directory).unwrap();
    }

    /// Seals as the Worker does.
    fn from_worker(key: &[u8; 32], text: &Value) -> String {
        Seal::new(key).seal(TO_SHELL, text.to_string().into_bytes()).unwrap()
    }
    fn heard(key: &[u8; 32], sealed: &str) -> Value {
        serde_json::from_slice(&Seal::new(key).unseal(TO_WORKER, sealed).unwrap()).unwrap()
    }

    #[test]
    fn a_script_in_the_page_can_neither_read_nor_wipe_nor_repeat() {
        let directory = scratch("door");
        let key = [7; 32];
        let mut door = Door::new(&directory, Arc::new(Seal::new(&key)));
        let opening = from_worker(&key, &json!({ "ask": "open", "nonce": "a" }));
        let session = heard(&key, &door.ask(&opening).unwrap())["session"].clone();
        let write = |n: u64, put: Value, remove: Value| from_worker(&key, &json!({ "ask": "write", "session": session, "n": n, "put": put, "remove": remove, "purge": false }));
        let first = write(1, json!([["1", "typed words"]]), json!([]));
        let second = write(2, json!([["2", "more"]]), json!(["1"]));
        for message in [&first, &second, &write(3, json!([["1", "typed words"]]), json!([]))] {
            assert_eq!(heard(&key, &door.ask(message).unwrap()).get("error"), None);
        }

        // Its own words, in the clear or sealed with a key it made up, and an answer sent back as a question.
        let plain = json!({ "ask": "open", "nonce": "b" });
        let answer = door.ask(&from_worker(&key, &json!({ "ask": "write", "session": "x", "n": 9, "put": [], "remove": [], "purge": true }))).unwrap();
        for forged in [plain.to_string(), BASE64_STANDARD.encode(plain.to_string()), from_worker(&[8; 32], &plain), answer, String::new()] {
            assert_eq!(door.ask(&forged).unwrap_err().code, "refused");
        }
        // A message it saw go by, sent again: `second` would remove an entry.
        assert_eq!(heard(&key, &door.ask(&second).unwrap())["error"], "session");
        // The opening sent again answers what it cannot read, and does not make old messages good.
        assert!(!door.ask(&opening).unwrap().contains("typed"));
        assert_eq!(heard(&key, &door.ask(&second).unwrap())["error"], "session");
        assert_eq!(ids(door.journal.as_ref().unwrap()), ["1", "2"]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn read_before_it_is_asked_for_it_says_the_same_and_opens_nothing_to_the_page() {
        let directory = scratch("early");
        let key = [7; 32];
        let door = || Door::new(&directory, Arc::new(Seal::new(&key)));
        let opening = from_worker(&key, &json!({ "ask": "open", "nonce": "a" }));
        let mut first = door();
        let session = heard(&key, &first.ask(&opening).unwrap())["session"].clone();
        first.ask(&from_worker(&key, &json!({ "ask": "write", "session": session, "n": 1, "put": [["1", "typed words"]], "remove": [], "purge": false }))).unwrap();
        drop(first);

        let mut early = door();
        early.open_early();
        // No session yet: nothing is written before the Worker has read it.
        let write = from_worker(&key, &json!({ "ask": "write", "session": "", "n": 1, "put": [], "remove": ["1"], "purge": true }));
        assert_eq!(heard(&key, &early.ask(&write).unwrap())["error"], "session");
        assert_eq!(heard(&key, &early.ask(&opening).unwrap())["entries"], json!(["typed words"]));

        // One that could not be read then is read at the first question.
        fs::remove_dir_all(&directory).unwrap();
        fs::write(&directory, "in the way").unwrap();
        let mut later = door();
        later.open_early();
        assert_eq!(heard(&key, &later.ask(&opening).unwrap())["error"], "unreadable");
        fs::remove_file(&directory).unwrap();
        assert_eq!(heard(&key, &later.ask(&opening).unwrap())["entries"], json!([]));
        fs::remove_dir_all(directory).unwrap();
    }
}
