//! Lines: how the Worker asks for something from the server, and how the
//! answer reaches it, sealed (`seal.rs`), so that the page between them can
//! only pass it on. The Worker's side is `Line` in `worker/shell.ts`.
//!
//! A line is one request and all that comes of it: a socket from opening to
//! close, a snapshot, or one question. The Worker names it with an id of its
//! own making, and every message on it, each way, carries that id and its
//! number. A line is begun once, so an old opening sent again is refused.
//! A number that is not the next one means that the page held a message back
//! or changed the order: the socket then ends, and the engine makes another.

use std::{collections::HashSet, sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex}};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc::UnboundedSender;

use crate::{connection::Refusal, net::Asked, seal::Seal};

const TO_SHELL: &str = "atlas-sync-ask";
const TO_WORKER: &str = "atlas-sync-answer";

#[derive(Deserialize)]
struct Said {
    line: String,
    n: u64,
    ask: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    code: u16,
    #[serde(default)]
    reason: String,
}

pub struct Lines {
    seal: Arc<Seal>,
    begun: Mutex<HashSet<String>>,
}

/// The shell's end of one line: it seals and numbers what is said on it.
pub struct Teller {
    seal: Arc<Seal>,
    line: String,
    said: AtomicU64,
}

impl Teller {
    /// The next message. Each must be handed on in the order it was made.
    pub fn tell(&self, event: &impl Serialize) -> String {
        let n = self.said.fetch_add(1, Ordering::SeqCst);
        // Without randomness there is no seal. Nothing is not a sealed message, and the Worker takes it for none.
        self.seal.seal(TO_WORKER, json!({ "line": self.line, "n": n, "event": event }).to_string().into_bytes()).unwrap_or_default()
    }
}

/// The one open socket. Dropping it ends the socket.
pub struct Held {
    line: String,
    heard: u64,
    ask: UnboundedSender<Asked>,
}

impl Lines {
    pub fn new(seal: Arc<Seal>) -> Self {
        Self { seal, begun: Mutex::default() }
    }

    fn said(&self, sealed: &str) -> Option<Said> {
        serde_json::from_slice(&self.seal.unseal(TO_SHELL, sealed)?).ok()
    }

    /// Begins a line with its first message, which must ask for `what`.
    pub fn begin(&self, sealed: &str, what: &str) -> Result<Teller, Refusal> {
        self.said(sealed)
            .filter(|said| said.ask == what && said.n == 0 && self.begun.lock().unwrap().insert(said.line.clone()))
            .map(|said| Teller { seal: self.seal.clone(), line: said.line, said: AtomicU64::new(0) })
            .ok_or_else(|| Refusal::new("refused", "That is not for the page to ask."))
    }

    pub fn hold(teller: &Teller, ask: UnboundedSender<Asked>) -> Held {
        Held { line: teller.line.clone(), heard: 0, ask }
    }

    /// One more message from the Worker on the open socket's line. Anything else, and a repeat, does nothing.
    pub fn hear(&self, held: &mut Option<Held>, sealed: &str) {
        let Some(said) = self.said(sealed) else { return };
        let Some(open) = held.as_mut().filter(|open| open.line == said.line && said.n > open.heard) else { return };
        let next = said.n == open.heard + 1;
        open.heard = said.n;
        match said.ask.as_str() {
            "send" if next => {
                let _ = open.ask.send(Asked::Send(said.text));
            }
            "close" if next => {
                let _ = open.ask.send(Asked::Close(said.code, said.reason));
                *held = None;
            }
            // One before it was held back.
            _ => *held = None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn the_page_can_neither_make_nor_repeat_nor_reorder_what_goes_to_the_server() {
        let seal = Arc::new(Seal::new(&[7; 32]));
        let lines = Lines::new(seal.clone());
        let by = |seal: &Seal, said: Value| seal.seal(TO_SHELL, said.to_string().into_bytes()).unwrap();
        let from_worker = |said: Value| by(&seal, said);
        let open = json!({ "line": "a", "n": 0, "ask": "open" });
        for forged in [open.to_string(), by(&Seal::new(&[8; 32]), open.clone()), seal.seal(TO_WORKER, open.to_string().into_bytes()).unwrap(), String::new()] {
            assert!(lines.begin(&forged, "open").is_err());
        }
        assert!(lines.begin(&from_worker(open.clone()), "snapshot").is_err());
        let teller = lines.begin(&from_worker(open.clone()), "open").unwrap();
        assert!(lines.begin(&from_worker(open), "open").is_err(), "a line was begun twice");
        let heard = |n: u64| -> Value { serde_json::from_slice(&seal.unseal(TO_WORKER, &teller.tell(&json!(n))).unwrap()).unwrap() };
        assert_eq!([heard(5), heard(6)], [json!({ "line": "a", "n": 0, "event": 5 }), json!({ "line": "a", "n": 1, "event": 6 })]);

        let (ask, mut asked) = tokio::sync::mpsc::unbounded_channel();
        let mut held = Some(Lines::hold(&teller, ask));
        let send = |line: &str, n: u64| from_worker(json!({ "line": line, "n": n, "ask": "send", "text": n.to_string() }));
        for message in [&send("a", 1), &send("a", 1), &send("b", 2), &"junk".to_owned(), &send("a", 2)] {
            lines.hear(&mut held, message);
        }
        for expected in ["1", "2"] {
            assert!(matches!(asked.try_recv(), Ok(Asked::Send(text)) if text == expected));
        }
        assert!(asked.try_recv().is_err() && held.is_some());
        lines.hear(&mut held, &send("a", 4));
        assert!(held.is_none(), "a message was held back and the socket went on");
    }
}
