//! The seal on everything that passes between the shell and the Worker.
//!
//! A Worker cannot call the shell, so its messages pass through the page,
//! where a script could read or make them. So they are sealed (AES-256-GCM)
//! with a key made at each start of the app, which the page's first script
//! hands to the Worker before any other script runs (`page/bridge.ts`,
//! `worker/seal.ts`). A message that key did not seal is refused. Each kind
//! of message and each direction has a name of its own inside the seal
//! (`way`), so one is never taken for another. That a message is not taken
//! twice, or out of order, is the business of those who read them: `line.rs`
//! for the server's messages, `journal.rs` for the journal's.

use std::io;

use base64::{prelude::BASE64_STANDARD, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};

/// No `Debug`: it holds the key.
pub struct Seal {
    key: LessSafeKey,
    random: SystemRandom,
}

impl Seal {
    pub fn new(key: &[u8; 32]) -> Self {
        Self { key: LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).expect("the key has the right length")), random: SystemRandom::new() }
    }

    /// A seal with a new key, and the script that gives the key to the page's first script. It runs before anything
    /// in the page, in the page itself and in no frame inside it.
    pub fn with_script() -> io::Result<(Self, String)> {
        let mut key = [0; 32];
        SystemRandom::new().fill(&mut key).map_err(|_| io::ErrorKind::Other)?;
        let script = format!("if (window === window.top) Object.defineProperty(window, '__ATLAS_SEAL__', {{ value: '{}', configurable: true }});", BASE64_STANDARD.encode(key));
        Ok((Self::new(&key), script))
    }

    pub fn random(&self) -> Option<[u8; 16]> {
        let mut bytes = [0; 16];
        self.random.fill(&mut bytes).ok()?;
        Some(bytes)
    }

    pub fn seal(&self, way: &str, mut text: Vec<u8>) -> Option<String> {
        let mut nonce = [0; NONCE_LEN];
        self.random.fill(&mut nonce).ok()?;
        self.key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(way.as_bytes()), &mut text).ok()?;
        Some(BASE64_STANDARD.encode([&nonce[..], &text].concat()))
    }

    /// None when it was not sealed with this key, for this way.
    pub fn unseal(&self, way: &str, sealed: &str) -> Option<Vec<u8>> {
        let mut bytes = BASE64_STANDARD.decode(sealed).ok()?;
        let nonce = Nonce::try_assume_unique_for_key(bytes.get(..NONCE_LEN)?).ok()?;
        let length = self.key.open_within(nonce, Aad::from(way.as_bytes()), &mut bytes, NONCE_LEN..).ok()?.len();
        bytes.truncate(length);
        Some(bytes)
    }
}
