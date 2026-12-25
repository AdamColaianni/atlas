//! Where this phone syncs, and with which token. The two are kept in one
//! file in the app's private storage, `connection.json`, which only this
//! code reads. The rules are the Linux app's (`packages/desktop/sidecar/config.ts`):
//!
//! - The address is the server's own and nothing after it, `https://` only,
//!   with a name short enough to read whole in the dialog that asks about it.
//! - A token belongs to the server it was entered for, and is used with no
//!   other. Another address removes it. It is taken only while there is one.
//! - Nothing here gives the token to the page. `Settings` says whether there
//!   is one by naming the device it belongs to, which the page's own copy
//!   of the device list says too.

use std::{
    fs,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::Url;

/// A refusal the page can show: a code the screens know, and words that never repeat a token.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// The longest server name taken: the person has to be able to read all of it in the dialog.
const LONGEST_HOST: usize = 100;

/// The address checked and tidied (`https://name` or `https://name:port`), or why it is not one.
pub fn checked_address(raw: &str) -> Result<String, Refusal> {
    let refused = || {
        Refusal::new(
            "invalid_server_url",
            "That is not an address Atlas can sync with: it is the server's own address with nothing after it, with a name of at most 100 characters, and starts with https://.",
        )
    };
    let raw = raw.trim();
    let url = Url::parse(raw).map_err(|_| refused())?;
    let host = url.host_str().unwrap_or("");
    let plain = url.scheme() == "https" && url.username().is_empty() && url.password().is_none() && url.path() == "/" && !raw.contains(['?', '#', '@', '\\']);
    // What is left of a name after parsing is letters, digits, dots, and hyphens: nothing that could be read as words in the dialog.
    let readable = !host.is_empty() && host.len() <= LONGEST_HOST && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':' | b'[' | b']'));
    if plain && readable {
        Ok(url.origin().ascii_serialization())
    } else {
        Err(refused())
    }
}

/// The device a token names, or None when the text is not a token (`atlas_<26 characters>_<secret>`).
fn device_of(token: &str) -> Option<&str> {
    let (device, secret) = token.strip_prefix("atlas_")?.split_once('_')?;
    let id = device.len() == 26 && device.bytes().all(|byte| byte.is_ascii_digit() || (byte.is_ascii_uppercase() && !matches!(byte, b'I' | b'L' | b'O' | b'U')));
    let rest = secret.len() >= 16 && secret.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    (id && rest).then_some(device)
}

/// The file. No `Debug`: it holds the token.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    server_url: Option<String>,
    token: Option<String>,
    /// The server the token was entered for.
    token_origin: Option<String>,
}

/// What the page may know.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub server_url: Option<String>,
    /// The device the token names, when there is a token for the server at the address.
    pub device_id: Option<String>,
}

/// What a request to the server is made with. No `Debug`, for the same reason.
#[derive(Clone)]
pub struct Access {
    pub server: String,
    pub token: String,
}

/// The file is there, and what it says is not known.
#[derive(Clone, Copy, PartialEq)]
enum Unread {
    /// The phone did not give it. It is asked again each time.
    Failed,
    /// It holds something else. Only another address, which the person confirms, is written in its place.
    Damaged,
}

pub struct Connection {
    path: PathBuf,
    /// Empty while the file is unread.
    saved: Saved,
    unread: Option<Unread>,
}

fn read(path: &Path) -> Result<Saved, Unread> {
    let bytes = match fs::read(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Saved::default()),
        read => read.map_err(|_| Unread::Failed)?,
    };
    let mut saved: Saved = serde_json::from_slice(&bytes).map_err(|_| Unread::Damaged)?;
    saved.server_url = saved.server_url.and_then(|url| checked_address(&url).ok());
    Ok(saved)
}

impl Connection {
    /// Reads the file. Only a missing one is empty: one that cannot be read is an error at every use (`check`), and changes nothing.
    pub fn open(directory: &Path) -> Self {
        let mut connection = Self { path: directory.join("connection.json"), saved: Saved::default(), unread: None };
        connection.read();
        connection
    }

    fn read(&mut self) {
        (self.saved, self.unread) = match read(&self.path) {
            Ok(saved) => (saved, None),
            Err(why) => (Saved::default(), Some(why)),
        };
    }

    /// Ok when what the file says is known. One that could not be read is tried again here.
    pub fn check(&mut self) -> Result<(), Refusal> {
        if self.unread == Some(Unread::Failed) {
            self.read();
        }
        let message = match self.unread {
            None => return Ok(()),
            Some(Unread::Failed) => "Atlas could not read its settings on this phone. Nothing was changed. Close Atlas and open it again.",
            Some(Unread::Damaged) => "The file with the server address and the token is damaged. Nothing was changed. Enter the address again, then the token.",
        };
        Err(Refusal::new("config_unreadable", message))
    }

    pub fn access(&self) -> Option<Access> {
        let server = self.saved.server_url.clone()?;
        let token = self.saved.token.clone().filter(|token| device_of(token).is_some())?;
        (self.saved.token_origin.as_deref() == Some(server.as_str())).then_some(Access { server, token })
    }

    pub fn settings(&self) -> Settings {
        Settings {
            server_url: self.saved.server_url.clone(),
            device_id: self.access().and_then(|access| device_of(&access.token).map(str::to_owned)),
        }
    }

    /// The server now, when there is one.
    pub fn server(&self) -> Option<String> {
        self.saved.server_url.clone()
    }

    /// Sets the address (already checked, and confirmed by the person), or takes it away. A token entered for another server goes.
    pub fn set_server(&mut self, server: Option<String>) -> Result<(), Refusal> {
        let checked = self.check();
        if server.is_none() || self.unread != Some(Unread::Damaged) {
            checked?;
        }
        let mut next = self.saved.clone();
        if server.is_some() && next.token_origin != server {
            next.token = None;
            next.token_origin = None;
        }
        next.server_url = server;
        self.save(next)
    }

    pub fn set_token(&mut self, token: &str) -> Result<(), Refusal> {
        let token = token.trim();
        if device_of(token).is_none() {
            return Err(Refusal::new("invalid_token", "That is not a device token. A token starts with atlas_ and is made on the server with `atlas device add`."));
        }
        self.check()?;
        let Some(server) = self.saved.server_url.clone() else {
            return Err(Refusal::new("server_needed", "Set the server address first. A token is kept for the server it was entered for."));
        };
        self.save(Saved { server_url: Some(server.clone()), token: Some(token.to_owned()), token_origin: Some(server) })
    }

    /// Writes a new file, syncs it, and renames it over the old one, so a crash leaves one or the other whole.
    fn save(&mut self, next: Saved) -> Result<(), Refusal> {
        let write = || -> io::Result<()> {
            let directory = self.path.parent().ok_or(io::ErrorKind::NotFound)?;
            fs::create_dir_all(directory)?;
            let temporary = self.path.with_extension("tmp");
            let _ = fs::remove_file(&temporary);
            let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
            file.write_all(&serde_json::to_vec(&next)?)?;
            file.sync_all()?;
            fs::rename(&temporary, &self.path)?;
            fs::File::open(directory)?.sync_all()
        };
        write().map_err(|_| Refusal::new("config_unwritable", "Atlas could not save its settings on this phone."))?;
        self.saved = next;
        self.unread = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx";
    const OTHER: &str = "atlas_01HYYYYYYYYYYYYYYYYYYYYYYY_abcdefghijklmnopqrstuvwx";

    fn scratch(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!("atlas-android-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        directory
    }

    #[test]
    fn an_address_is_https_and_nothing_after_the_name() {
        assert_eq!(checked_address(" https://atlas.example.com/ ").unwrap(), "https://atlas.example.com");
        assert_eq!(checked_address("https://Atlas.Example.com:8443").unwrap(), "https://atlas.example.com:8443");
        assert_eq!(checked_address("https://atlas.example.com:443").unwrap(), "https://atlas.example.com");
        // A name that only looks like another is shown as what it is.
        assert!(checked_address("https://аtlas.example").unwrap().starts_with("https://xn--"));
        let long = format!("https://atlas.example.com.{}.example", "a".repeat(60) + "." + &"b".repeat(60));
        for bad in [
            "",
            "atlas.example.com",
            "http://atlas.example.com",
            "http://127.0.0.1:4317",
            "ws://atlas.example.com",
            "file:///data",
            "https://",
            "https://atlas.example.com/path",
            "https://atlas.example.com?",
            "https://atlas.example.com/#x",
            "https://user@atlas.example.com",
            "https://user:secret@atlas.example.com",
            "https://@atlas.example.com",
            "https://atlas.example.com\\@evil.example",
            long.as_str(),
        ] {
            assert_eq!(checked_address(bad).map_err(|refused| refused.code), Err("invalid_server_url"), "{bad:?} was taken");
        }
    }

    #[test]
    fn a_token_stays_with_the_server_it_was_entered_for() {
        let directory = scratch("bound");
        let mut connection = Connection::open(&directory);
        assert_eq!(connection.set_token(TOKEN).unwrap_err().code, "server_needed");
        connection.set_server(Some("https://a.example".into())).unwrap();
        assert_eq!(connection.set_token("atlas_nonsense").unwrap_err().code, "invalid_token");
        connection.set_token(TOKEN).unwrap();
        assert_eq!(connection.access().unwrap().token, TOKEN);

        // Another server never gets it, and going back does not bring it back.
        connection.set_server(Some("https://b.example".into())).unwrap();
        assert!(connection.access().is_none());
        assert_eq!(connection.settings(), Settings { server_url: Some("https://b.example".into()), device_id: None });
        connection.set_server(Some("https://a.example".into())).unwrap();
        assert!(connection.access().is_none());
        assert!(!fs::read_to_string(directory.join("connection.json")).unwrap().contains("abcdefghijklmnop"));

        // The same server taken away and given again keeps it, as on Linux; while it is away the token is not used.
        connection.set_token(OTHER).unwrap();
        connection.set_server(None).unwrap();
        assert!(connection.access().is_none());
        assert_eq!(connection.set_token(TOKEN).unwrap_err().code, "server_needed");
        connection.set_server(Some("https://a.example".into())).unwrap();
        assert_eq!(Connection::open(&directory).access().unwrap().token, OTHER);

        // A file changed behind the app's back does not send a token to a server it was not entered for.
        let text = fs::read_to_string(directory.join("connection.json")).unwrap();
        fs::write(directory.join("connection.json"), text.replacen("https://a.example", "https://c.example", 1)).unwrap();
        assert!(Connection::open(&directory).access().is_none());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn what_the_page_may_know_and_what_a_refusal_says_never_hold_the_token() {
        let directory = scratch("page");
        let mut connection = Connection::open(&directory);
        connection.set_server(Some("https://a.example".into())).unwrap();
        connection.set_token(TOKEN).unwrap();
        let told = serde_json::to_string(&connection.settings()).unwrap();
        assert_eq!(told, r#"{"serverUrl":"https://a.example","deviceId":"01HZZZZZZZZZZZZZZZZZZZZZZZ"}"#);
        assert!(!connection.set_token("atlas_01HZ_secretsecretsecret").unwrap_err().message.contains("secret"));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(directory.join("connection.json")).unwrap().permissions().mode() & 0o777, 0o600);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn only_a_missing_file_is_an_empty_one() {
        let directory = scratch("unread");
        let file = directory.join("connection.json");
        assert!(Connection::open(&directory).check().is_ok());
        // Something that cannot be read as a file.
        fs::create_dir_all(&file).unwrap();
        let mut connection = Connection::open(&directory);
        for refused in [connection.check(), connection.set_server(Some("https://b.example".into())), connection.set_server(None), connection.set_token(TOKEN)] {
            assert_eq!(refused.unwrap_err().code, "config_unreadable");
        }
        // It can be read again: what it says is there.
        fs::remove_dir(&file).unwrap();
        let whole = format!(r#"{{"serverUrl":"https://a.example","token":"{TOKEN}","tokenOrigin":"https://a.example"}}"#);
        fs::write(&file, &whole).unwrap();
        connection.check().unwrap();
        assert_eq!(connection.access().unwrap().token, TOKEN);
        // Damaged: left as it is until another address is entered.
        fs::write(&file, &whole[..40]).unwrap();
        let mut connection = Connection::open(&directory);
        assert!(connection.check().is_err() && connection.set_server(None).is_err() && connection.set_token(TOKEN).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), whole[..40]);
        connection.set_server(Some("https://a.example".into())).unwrap();
        assert!(connection.check().is_ok() && connection.access().is_none());
        fs::remove_dir_all(directory).unwrap();
    }
}
