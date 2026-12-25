//! Atlas for Android: the shell.
//!
//! The screens are native (`../gen/android/ui`). Under them lies one webview
//! that shows nothing: the local copy, core, and the sync engine run in a
//! Worker of its page (`../worker`), read from the files inside the app.
//! This side does what the page must not be able to do:
//!
//! 1. It keeps the server address and the device token (`connection.rs`),
//!    and never gives the token back.
//! 2. It is the app's only way to the network (`net.rs`): three requests, to
//!    that server alone, each with the token in its header.
//! 3. It asks the person, in Android's own dialog, before another server is
//!    synced with (`confirm.rs`).
//! 4. It keeps what the server has not answered yet in a file of the app's
//!    own (`journal.rs`), where the webview cannot clear it.
//!
//! The commands below are all the page can call. A script running in the
//! page could call them too, so each is safe in its hands. All but the two
//! that change the settings take a message only the Worker can make, and
//! answer with one only the Worker can read (`seal.rs`). Those two can
//! neither read the token nor change the server without the person's Yes.

mod confirm;
mod connection;
/// Public for `examples/journal.rs` alone.
#[doc(hidden)]
pub mod journal;
mod line;
mod net;
#[doc(hidden)]
pub mod seal;

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Condvar, Mutex,
};

use connection::{checked_address, Access, Connection, Refusal};
use journal::Door;
use line::{Held, Lines};
use seal::Seal;
use tauri::{ipc::Channel, AppHandle, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::mpsc::unbounded_channel;

const WINDOW: &str = "main";

struct Shell {
    connection: Mutex<Connection>,
    lines: Lines,
    /// The one socket. Dropping it ends it.
    socket: Mutex<Option<Held>>,
    /// Counts what makes a snapshot on its way unwanted: a newer one, or new settings.
    snapshots: Arc<AtomicU64>,
    /// The dialog is open. A second question is refused, so dialogs cannot be stacked.
    asking: AtomicBool,
    journal: Arc<Mutex<Door>>,
}

impl Shell {
    fn access(&self) -> Result<Access, Refusal> {
        access_of(&mut self.connection.lock().unwrap())
    }

    /// Changes the settings. What was connected with the old ones ends, whatever the page does.
    fn change(&self, work: impl FnOnce(&mut Connection) -> Result<(), Refusal>) -> Result<(), Refusal> {
        // Held to the end, so a socket opened meanwhile (`sync_open`) is of the new settings or is ended here.
        let mut connection = self.connection.lock().unwrap();
        work(&mut connection)?;
        self.socket.lock().unwrap().take();
        self.snapshots.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn access_of(connection: &mut Connection) -> Result<Access, Refusal> {
    connection.check()?;
    connection.access().ok_or_else(|| Refusal::new("offline", "This copy has no server and token."))
}

/// The page is the one inside the app, at its own address and port. A link to anywhere else does nothing.
fn is_own_page(target: &Url) -> bool {
    target.scheme() == "http" && target.host_str() == Some("tauri.localhost") && target.port().is_none()
}

/// Takes WebRTC out of every frame before a script can run there. It is the one way to another machine that the content
/// security policy does not close, and Atlas has no use for it.
const NO_WEBRTC: &str = "for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport', 'WebTransport'])
  Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });";

/// What `MainActivity.kt` has said: nothing yet, or that the first native picture is on screen and whether the webview can
/// run a script before the page. In one that cannot, Tauri writes the scripts into the page's HTML, where every script
/// could read the key of the seal.
static MAY_START: (Mutex<Option<bool>>, Condvar) = (Mutex::new(None), Condvar::new());

/// Waits for that word. Making the webview holds the app's main thread, and the native screens are to be drawn first.
fn runs_scripts_first() -> bool {
    let (said, heard) = &MAY_START;
    let said = heard.wait_while(said.lock().unwrap(), |said| said.is_none()).unwrap();
    *said == Some(true)
}

/// `MainActivity.engineMayStart`.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_atlas_android_MainActivity_engineMayStart(_env: *mut std::ffi::c_void, _activity: *mut std::ffi::c_void, scripts_first: u8) {
    *MAY_START.0.lock().unwrap() = Some(scripts_first != 0);
    MAY_START.1.notify_all();
}

#[tauri::command]
fn connection_get(shell: State<'_, Shell>, sealed: String) -> Result<String, Refusal> {
    let line = shell.lines.begin(&sealed, "connection")?;
    let mut connection = shell.connection.lock().unwrap();
    connection.check()?;
    Ok(line.tell(&connection.settings()))
}

#[tauri::command]
async fn connection_set_server(app: AppHandle, shell: State<'_, Shell>, url: Option<String>) -> Result<(), Refusal> {
    let Some(url) = url else {
        return shell.change(|connection| connection.set_server(None));
    };
    let next = checked_address(&url)?;
    let current = {
        let mut connection = shell.connection.lock().unwrap();
        // One that is damaged has no address to show. Setting another is the way out of it.
        let _ = connection.check();
        connection.server()
    };
    // The same server, written another way perhaps: nothing changes hands, so there is nothing to ask.
    if current.as_deref() != Some(next.as_str()) {
        if shell.asking.swap(true, Ordering::SeqCst) {
            return Err(Refusal::new("confirmation_open", "Atlas is already asking about a server address. Answer that first."));
        }
        let yes = confirm::ask(&app, confirm::question(&next, current.as_deref())).await;
        shell.asking.store(false, Ordering::SeqCst);
        if !yes {
            return Err(Refusal::new("not_confirmed", "The server address was not changed."));
        }
    }
    shell.change(|connection| connection.set_server(Some(next)))
}

#[tauri::command]
fn connection_set_token(shell: State<'_, Shell>, token: String) -> Result<(), Refusal> {
    shell.change(|connection| connection.set_token(&token))
}

#[tauri::command]
async fn server_access(shell: State<'_, Shell>, sealed: String) -> Result<String, Refusal> {
    let line = shell.lines.begin(&sealed, "access")?;
    let access = shell.access()?;
    let unreachable = |message: String| Refusal::new("unreachable", message);
    tauri::async_runtime::spawn_blocking(move || net::ask_access(&access)).await.map_err(|_| unreachable("The request failed.".to_owned()))?.map(|answer| line.tell(&answer)).map_err(unreachable)
}

/// Sends the snapshot in pieces, then null.
#[tauri::command]
async fn server_snapshot(shell: State<'_, Shell>, sealed: String, on_event: Channel<String>) -> Result<(), Refusal> {
    let line = shell.lines.begin(&sealed, "snapshot")?;
    let access = shell.access()?;
    let counter = shell.snapshots.clone();
    let mine = counter.fetch_add(1, Ordering::SeqCst) + 1;
    let unreachable = |message: String| Refusal::new("unreachable", message);
    tauri::async_runtime::spawn_blocking(move || {
        net::read_snapshot(&access, || counter.load(Ordering::SeqCst) == mine, |piece| {
            let _ = on_event.send(line.tell(&piece));
        })?;
        let _ = on_event.send(line.tell(&None::<String>));
        Ok(())
    })
    .await
    .map_err(|_| unreachable("The request failed.".to_owned()))?
    .map_err(unreachable)
}

/// Opens the socket to the server. There is one: an earlier one, left by a page that was reloaded, ends.
#[tauri::command]
fn sync_open(shell: State<'_, Shell>, sealed: String, on_event: Channel<String>) -> Result<(), Refusal> {
    let line = shell.lines.begin(&sealed, "open")?;
    let mut connection = shell.connection.lock().unwrap();
    let access = access_of(&mut connection)?;
    let (ask, asked) = unbounded_channel();
    shell.socket.lock().unwrap().replace(Lines::hold(&line, ask));
    tauri::async_runtime::spawn(net::hold_socket(access, asked, move |event| {
        let _ = on_event.send(line.tell(&event));
    }));
    Ok(())
}

/// Not `async`, like `sync_close`: Tauri runs these in the order the page called them, and messages must keep it.
#[tauri::command]
fn sync_send(shell: State<'_, Shell>, sealed: String) {
    shell.lines.hear(&mut shell.socket.lock().unwrap(), &sealed);
}

#[tauri::command]
fn sync_close(shell: State<'_, Shell>, sealed: String) {
    shell.lines.hear(&mut shell.socket.lock().unwrap(), &sealed);
}

/// The Worker's way to the journal. The message is sealed, so a script in the page can only be refused here.
#[tauri::command]
async fn journal_ask(shell: State<'_, Shell>, sealed: String) -> Result<String, Refusal> {
    let door = shell.journal.clone();
    tauri::async_runtime::spawn_blocking(move || door.lock().unwrap().ask(&sealed))
        .await
        .map_err(|_| Refusal::new("journal_failed", "The app could not keep that on this phone."))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(confirm::plugin())
        .invoke_handler(tauri::generate_handler![
            connection_get,
            connection_set_server,
            connection_set_token,
            server_access,
            server_snapshot,
            sync_open,
            sync_send,
            sync_close,
            journal_ask
        ])
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            let (seal, script) = Seal::with_script()?;
            let seal = Arc::new(seal);
            let journal = Arc::new(Mutex::new(Door::new(&data, seal.clone())));
            // Read while the webview is made. A question that comes sooner waits for it.
            let door = journal.clone();
            std::thread::spawn(move || door.lock().unwrap().open_early());
            app.manage(Shell {
                connection: Mutex::new(Connection::open(&data)),
                lines: Lines::new(seal),
                socket: Mutex::new(None),
                snapshots: Arc::new(AtomicU64::new(0)),
                asking: AtomicBool::new(false),
                journal,
            });
            let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                .initialization_script_for_all_frames(NO_WEBRTC)
                .on_navigation(is_own_page);
            // Without its key the Worker opens nothing, and `MainActivity.kt` has said why.
            let window = if runs_scripts_first() { window.initialization_script(script) } else { window };
            window.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Atlas could not start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_stays_the_apps_own() {
        for own in ["http://tauri.localhost/", "http://tauri.localhost:80/index.html#/inbox"] {
            assert!(is_own_page(&Url::parse(own).unwrap()), "{own}");
        }
        for other in [
            "http://tauri.localhost:8080/",
            "https://tauri.localhost/",
            "http://tauri.localhost.evil.example/",
            "http://tauri.localhost@evil.example/",
            "http://ipc.localhost/",
            "https://example.com/",
            "file:///data/data/app.atlas.android/connection.json",
            "content://media/external/file/1",
            "data:text/html,x",
            "javascript:alert(1)",
            "intent://x#Intent;end",
            "about:blank",
        ] {
            assert!(!is_own_page(&Url::parse(other).unwrap()), "{other}");
        }
    }
}
