//! Atlas for Linux: the window.
//!
//! One window that shows the screens from the files inside this binary, and
//! one Node process beside it (the sidecar, `../sidecar`) that holds the
//! local copy. This program does four things and nothing else:
//!
//! 1. It makes sure it is the only Atlas running on this data. A second
//!    launch asks the first to raise its window, and exits.
//! 2. It starts the sidecar with the `node` found on PATH, and reads the one
//!    line the sidecar writes: where it listens, and this launch's secret.
//! 3. It opens the window and hands the page that address and secret in a
//!    script that runs before the page's own code. They are never in a URL,
//!    an argument, an environment variable, or a file. The page offers the
//!    secret to the sidecar as its socket opens.
//! 4. When the window closes it closes the sidecar's stdin, waits for it to
//!    end, and exits. Nothing stays behind: no tray, no background process.
//! 5. It asks the one question the page must not be able to answer for the
//!    person: whether to sync with another server. The sidecar asks on its
//!    stdout (a line after its first), this program shows a plain GTK box
//!    with the two addresses, and writes the answer to the sidecar's stdin.
//!    The page reaches neither pipe, so it can neither answer the box nor
//!    keep it from showing. One box at a time; No is the default, and what
//!    Enter in a fresh box, Escape, closing the box, and two minutes without
//!    an answer all mean. Yes is a press, Alt+Y, or Tab and then Enter.
//! 6. It puts the agent tools' local secret on the clipboard when the
//!    sidecar asks, over the same two pipes, so the secret never passes
//!    through the page.
//!
//! The page can call no Tauri command: there are no capabilities and no
//! plugins. All it has is the WebSocket to the sidecar.
//!
//! Nothing outside can drive or inspect the page. WebKitGTK opens an
//! inspector port, with no password, for any program whose environment names
//! one (`WEBKIT_INSPECTOR_SERVER`, `WEBKIT_INSPECTOR_HTTP_SERVER`), and Tauri
//! allows automation when `TAURI_WEBVIEW_AUTOMATION` is set. Before GTK or
//! WebKit starts, `main` removes those and every other variable WebKit, its
//! JavaScript engine, Tauri, or wry reads from this program's own
//! environment, except the two rendering switches the README names. The UI
//! run needs automation, so it uses a second binary, `atlas-ui-test`, built
//! with the cargo feature `ui-test`: only that build keeps the two variables
//! WebDriver needs, it says so on stderr, and it refuses to run under any
//! other name. The released binary is built without the feature and holds
//! none of that code.
//!
//! Threads besides the main one, both asleep in a blocking read until
//! something happens: one on the sidecar's stdout, one on the socket a second
//! launch connects to. There is no timer and no polling while the app runs,
//! except one started with each question box (two minutes).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    process::{self, Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

use gtk::prelude::*;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// The sidecar, built by `npm run build:sidecar` before this crate.
const SIDECAR: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../dist/sidecar.mjs"));
/// The oldest Node the sidecar runs on (`MINIMUM_NODE` in `sidecar/run.ts`).
const MINIMUM_NODE: u32 = 24;
const WINDOW: &str = "main";
/// How long the sidecar has to say where it listens. It takes a fraction of a second.
const SIDECAR_START: Duration = Duration::from_secs(20);
/// How long the sidecar has to close the copy once its stdin is closed.
const SIDECAR_STOP: Duration = Duration::from_secs(5);

/// The window is closing, so the sidecar ending is expected.
static STOPPING: AtomicBool = AtomicBool::new(false);
/// The sidecar's stdout has closed: it has ended.
static SIDECAR_ENDED: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();
static SIDECAR_PROCESS: Mutex<Option<(Child, ChildStdin)>> = Mutex::new(None);
static SOCKET_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The title of the box that asks about a server address. Not the window's own title, so the two can be told apart.
const SERVER_QUESTION_TITLE: &str = "Atlas server address";
/// How long the box waits for an answer before it counts as No.
const SERVER_QUESTION_SECONDS: u32 = 120;
/// A question box is open. A second question is answered No without a box, so boxes cannot be stacked.
static ASKING: AtomicBool = AtomicBool::new(false);

const NO_NODE: &str = "Atlas needs Node.js 24 or newer, and found no `node` program on your PATH.\n\nInstall it (on Arch: `sudo pacman -S nodejs`) and start Atlas again.";
const SIDECAR_STOPPED: &str = "The part of Atlas that holds your data stopped unexpectedly, so Atlas has to close.\n\nYour data is safe. Start Atlas again.";

/// `$XDG_…_HOME` when it is an absolute path, as the XDG rule says, or the fallback under the home directory.
fn base_directory(variable: &str, fallback: &str) -> Result<PathBuf, String> {
    if let Some(given) = env::var_os(variable).map(PathBuf::from) {
        if given.is_absolute() {
            return Ok(given);
        }
    }
    match env::var_os("HOME").map(PathBuf::from) {
        Some(home) if home.is_absolute() => Ok(home.join(fallback)),
        _ => Err(format!("Atlas cannot tell where to keep its files: neither {variable} nor HOME is set.")),
    }
}

/// Makes the directory if it is missing, and makes it its owner's alone.
fn private_directory(path: &Path) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .and_then(|()| fs::set_permissions(path, fs::Permissions::from_mode(0o700)))
        .map_err(|error| format!("Atlas could not make its directory {}: {error}", path.display()))
}

// ------------------------------------------------------------ one instance

/// What the first launch holds for as long as it runs.
struct FirstInstance {
    /// Locked for the life of the process. The kernel drops the lock when the process ends, however it ends.
    lock: fs::File,
    listener: UnixListener,
}

/// Takes the lock in the data directory. When another Atlas holds it, asks that one to raise its window and exits.
fn only_instance(data: &Path) -> Result<FirstInstance, String> {
    // The socket is named from inside the directory: a socket's path may be 107 bytes at most, and the
    // directory's own path may be longer than that. The sidecar starts in this directory too.
    env::set_current_dir(data).map_err(|error| format!("Atlas could not enter its directory {}: {error}", data.display()))?;
    let socket = PathBuf::from("window.sock");
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(data.join("window.lock"))
        .map_err(|error| format!("Atlas could not open its lock in {}: {error}", data.display()))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => {
            raise_the_other(&socket);
            process::exit(0);
        }
        Err(fs::TryLockError::Error(error)) => return Err(format!("Atlas could not take its lock in {}: {error}", data.display())),
    }
    // A socket file left by a launch that was killed: nothing listens on it, since the lock was free.
    let _ = fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).map_err(|error| format!("Atlas could not listen on {}: {error}", socket.display()))?;
    // The directory is the owner's alone already; the socket says so too.
    let _ = fs::set_permissions(&socket, fs::Permissions::from_mode(0o600));
    let _ = SOCKET_PATH.set(socket);
    Ok(FirstInstance { lock, listener })
}

/// The second launch's whole job: tell the first, and pass on the token a launcher gave for raising a window.
fn raise_the_other(socket: &Path) {
    let token = env::var("XDG_ACTIVATION_TOKEN").or_else(|_| env::var("DESKTOP_STARTUP_ID")).unwrap_or_default();
    // The first launch binds the socket a moment after it takes the lock.
    for _ in 0..40 {
        if let Ok(mut stream) = UnixStream::connect(socket) {
            let _ = writeln!(stream, "{}", token.replace(['\n', '\r'], ""));
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// Waits for second launches and raises the window for each. Blocks in `accept`; it never polls.
fn listen_for_second_launches(listener: UnixListener, app: AppHandle) {
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut token = String::new();
            let _ = BufReader::new(stream.take(512)).read_line(&mut token);
            let token = token.trim().to_owned();
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || raise(&handle, &token));
        }
    });
}

fn raise(app: &AppHandle, token: &str) {
    let Some(window) = app.get_webview_window(WINDOW) else { return };
    let _ = window.unminimize();
    let _ = window.show();
    if !token.is_empty() {
        // On Wayland a window may only be raised with the token the launcher handed the second launch.
        if let Ok(gtk_window) = window.gtk_window() {
            gtk_window.set_startup_id(token);
        }
    }
    let _ = window.set_focus();
}

// ------------------------------------------------------------- the sidecar

/// Writes the sidecar to its fixed place, unless what is there is already this build's.
fn place_sidecar(cache: &Path) -> Result<PathBuf, String> {
    private_directory(cache)?;
    let path = cache.join("sidecar.mjs");
    if fs::read(&path).is_ok_and(|there| there == SIDECAR) {
        return Ok(path);
    }
    let fresh = cache.join(format!("sidecar.mjs.{}", process::id()));
    fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&fresh)
        .and_then(|mut file| file.write_all(SIDECAR))
        .and_then(|()| fs::rename(&fresh, &path))
        .map_err(|error| format!("Atlas could not write {}: {error}", path.display()))?;
    Ok(path)
}

/// Whether a variable stays in this program's own environment, which WebKit's processes inherit.
///
/// WebKitGTK, its JavaScript engine, and Tauri read their environment for switches meant for developers. Two
/// of WebKit's open a port through which anyone on this machine (or, told `0.0.0.0`, on the network) runs
/// script in the page and reads it: `WEBKIT_INSPECTOR_SERVER` and `WEBKIT_INSPECTOR_HTTP_SERVER`. Tauri's
/// `TAURI_WEBVIEW_AUTOMATION` lets a WebDriver session drive the window. Others load code into the page's
/// process (`WEBKIT_INJECTED_BUNDLE_PATH`), take away its sandbox, or write what it does to a file. None is
/// part of running Atlas, so the families go whole: a variable a later WebKit adds is covered before anyone
/// knows its name. What stays is the pair that picks how the page is drawn, for a graphics driver that
/// needs it (the README's "Footprint").
///
/// `ui_test` is true only in the binary built for the UI run, which keeps the two variables a WebDriver
/// session needs: the port `WebKitWebDriver` names for the process it starts, and Tauri's switch.
fn kept_in_own_environment(name: &str, ui_test: bool) -> bool {
    const FAMILIES: [&str; 6] = ["WEBKIT_", "JSC_", "WPE_", "WEBDRIVER_", "TAURI_", "WRY_"];
    const RENDERING: [&str; 2] = ["WEBKIT_DISABLE_COMPOSITING_MODE", "WEBKIT_DISABLE_DMABUF_RENDERER"];
    const FOR_THE_UI_RUN: [&str; 2] = ["WEBKIT_INSPECTOR_SERVER", "TAURI_WEBVIEW_AUTOMATION"];
    // A proxy named in the environment: WebKit would send the page's request for its own sidecar, on this
    // machine, to it, with the page's secret in a header. The window talks to nothing else, so it has no use
    // for a proxy. (`GIO_USE_PROXY_RESOLVER` picks the resolver; `clean_own_environment` sets it itself.)
    const PROXIES: [&str; 6] = ["http_proxy", "https_proxy", "all_proxy", "ftp_proxy", "no_proxy", "gio_use_proxy_resolver"];
    // Switches that open GTK's inspector window on the app or make GLib and GTK write what they do.
    const DEBUGGING: [&str; 8] = ["GTK_DEBUG", "GTK_INSPECTOR", "GDK_DEBUG", "GSK_DEBUG", "G_MESSAGES_", "G_DEBUG", "GOBJECT_DEBUG", "GST_DEBUG"];
    if PROXIES.contains(&name.to_ascii_lowercase().as_str()) || DEBUGGING.iter().any(|prefix| name.starts_with(prefix)) {
        return false;
    }
    if !FAMILIES.iter().any(|family| name.starts_with(family)) {
        return true;
    }
    RENDERING.contains(&name) || (ui_test && FOR_THE_UI_RUN.contains(&name))
}

/// Removes what `kept_in_own_environment` does not keep. Called first in `main`, while this is the only thread.
fn clean_own_environment(ui_test: bool) {
    let dropped: Vec<_> = env::vars_os().map(|(name, _)| name).filter(|name| !name.to_str().is_some_and(|name| kept_in_own_environment(name, ui_test))).collect();
    for name in dropped {
        env::remove_var(name);
    }
    // GLib's resolver that never names a proxy: whatever the desktop's own settings say, the window's one
    // connection, to its sidecar on this machine, goes straight there.
    env::set_var("GIO_USE_PROXY_RESOLVER", "dummy");
}

/// The name the binary built for the UI run must have. A build with the feature under the app's own name does not start.
#[cfg(feature = "ui-test")]
const UI_TEST_NAME: &str = "atlas-ui-test";

/// Why the build for the UI run will not start as it was started, or `None` when it may.
///
/// It must be the file `atlas-ui-test` and be called by that name (a link named `atlas` that points at it is
/// neither), and it must be told where its data goes, somewhere that is not the user's own data directory, so
/// it can never be run on real data.
#[cfg_attr(not(any(feature = "ui-test", test)), allow(dead_code))]
fn ui_test_refusal(resolved: Option<&str>, invoked: Option<&str>, data_home: Option<&Path>, home: Option<&Path>) -> Option<String> {
    const NAME: &str = "atlas-ui-test";
    let base = |text: &str| Path::new(text).file_name().map(|name| name.to_string_lossy().into_owned());
    if resolved.and_then(base).as_deref() != Some(NAME) || invoked.and_then(base).as_deref() != Some(NAME) {
        return Some(format!("this binary was built for the UI run (feature ui-test) and only runs as {NAME}, called by that name. Build Atlas without the feature."));
    }
    let Some(data) = data_home.filter(|path| path.is_absolute()) else {
        return Some("the build for the UI run needs XDG_DATA_HOME set to a scratch directory. It never uses the default one.".to_owned());
    };
    let real = home.map(|home| home.join(".local/share"));
    let same = |a: &Path, b: &Path| a == b || fs::canonicalize(a).ok().zip(fs::canonicalize(b).ok()).is_some_and(|(a, b)| a == b);
    if real.as_deref().is_some_and(|real| same(data, real)) {
        return Some("the build for the UI run does not run on your own data directory. Give it a scratch XDG_DATA_HOME.".to_owned());
    }
    None
}

/// The window's title. The build for the UI run says what it is.
const WINDOW_TITLE: &str = if cfg!(feature = "ui-test") { "Atlas · UI test build" } else { "Atlas" };

/// Whether a variable of the shell's environment is passed on to Node.
///
/// Node reads a family of `NODE_…` variables that decide what code it loads (`NODE_OPTIONS`, `NODE_PATH`,
/// `NODE_COMPILE_CACHE`), whom it trusts (`NODE_TLS_REJECT_UNAUTHORIZED`), and what it prints, which with
/// `NODE_DEBUG` includes the headers of its requests, the device token among them. They are set for the user's
/// own Node programs and do not belong in this one, so the whole family is dropped, except the two that say
/// whom to trust on this user's network. `NODE_USE_ENV_PROXY` is dropped with the rest: with it, Node sends
/// every request through the proxy the environment names, the one to a server on this machine included, and
/// the device token with it. So Atlas does not sync through a proxy named in the environment.
fn passed_to_node(name: &str) -> bool {
    !name.starts_with("NODE_") || matches!(name, "NODE_EXTRA_CA_CERTS" | "NODE_USE_SYSTEM_CA")
}

/// A `node` command with the environment it may have.
fn node() -> Command {
    let mut command = Command::new("node");
    for (name, _) in env::vars_os() {
        if !name.to_str().is_some_and(passed_to_node) {
            command.env_remove(name);
        }
    }
    command
}

/// Starts the sidecar. Its first line arrives on the returned channel; the channel closes without one if it ends first.
fn start_sidecar(cache: &Path) -> Result<mpsc::Receiver<String>, String> {
    let script = place_sidecar(cache)?;
    let mut child = node()
        .arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|error| if error.kind() == io::ErrorKind::NotFound { NO_NODE.to_owned() } else { format!("Atlas could not start `node`: {error}") })?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.kill();
        return Err("Atlas could not talk to the process that holds its data.".to_owned());
    };
    *SIDECAR_PROCESS.lock().unwrap() = Some((child, stdin));

    let (first_line, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut lines = BufReader::new(stdout);
        let mut line = String::new();
        if lines.read_line(&mut line).is_ok_and(|read| read > 0) {
            let _ = first_line.send(line.clone());
        }
        drop(first_line);
        // After its first line the sidecar writes only what it asks of this program, one a line. This loop ends when it does.
        loop {
            line.clear();
            match (&mut lines).take(QUESTION_LINE_BYTES).read_line(&mut line) {
                Ok(read) if read > 0 => {
                    if let Some(question) = parse_question(&line) {
                        match APP.get() {
                            Some(app) => {
                                let handle = app.clone();
                                let _ = app.run_on_main_thread(move || ask_about_server(&handle, question));
                            }
                            None => answer_sidecar(question.id, false),
                        }
                    } else if let Some(request) = parse_copy(&line) {
                        match APP.get() {
                            Some(app) => {
                                let _ = app.run_on_main_thread(move || copy_secret(&request));
                            }
                            None => answer_sidecar(request.id, false),
                        }
                    } else if !line.ends_with('\n') {
                        // A line longer than any question: the rest of it is thrown away up to its end.
                        let mut rest = Vec::new();
                        let _ = lines.read_until(b'\n', &mut rest);
                    }
                }
                _ => break,
            }
        }
        SIDECAR_ENDED.store(true, Ordering::SeqCst);
        if !STOPPING.load(Ordering::SeqCst) {
            if let Some(app) = APP.get() {
                let _ = app.run_on_main_thread(|| fail(SIDECAR_STOPPED));
            }
        }
    });
    Ok(receiver)
}

/// Closes the sidecar's stdin, which tells it to close the copy and end, and waits for that.
fn stop_sidecar() {
    STOPPING.store(true, Ordering::SeqCst);
    let Some((mut child, stdin)) = SIDECAR_PROCESS.lock().unwrap().take() else { return };
    drop(stdin);
    let deadline = Instant::now() + SIDECAR_STOP;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
}

/// The version of the `node` on PATH, when it can be asked.
fn node_version() -> Option<String> {
    let output = node().arg("--version").stdin(Stdio::null()).output().ok()?;
    let text = String::from_utf8(output.stdout).ok()?;
    let version = text.trim().trim_start_matches('v');
    (!version.is_empty()).then(|| version.to_owned())
}

/// The address and the secret from the sidecar's line, or the message to show.
fn read_first_line(line: Option<String>) -> Result<(String, String), String> {
    let Some(line) = line else {
        // It ended without a word. The usual reason is a Node too old to load it; ask, now that it matters.
        return Err(match node_version() {
            Some(version) if version.split('.').next().and_then(|major| major.parse::<u32>().ok()).is_some_and(|major| major < MINIMUM_NODE) => {
                format!("Atlas needs Node.js {MINIMUM_NODE} or newer. The `node` on your PATH is {version}.\n\nUpdate it and start Atlas again.")
            }
            _ => "The part of Atlas that holds your data could not start.\n\nStart Atlas from a terminal to see why.".to_owned(),
        });
    };
    parse_first_line(&line)
}

/// What the sidecar's one line says: its address and secret, or why it could not start.
fn parse_first_line(line: &str) -> Result<(String, String), String> {
    let said: serde_json::Value = serde_json::from_str(line).map_err(|_| "The part of Atlas that holds your data said something Atlas did not understand.".to_owned())?;
    if let Some(message) = said["error"]["message"].as_str() {
        return Err(message.to_owned());
    }
    let (Some(url), Some(secret)) = (said["url"].as_str(), said["secret"].as_str()) else {
        return Err("The part of Atlas that holds your data did not say where it is.".to_owned());
    };
    // Only what the sidecar is known to write goes into the page: a port on this machine, and a base64url secret.
    let port_is_real = url
        .strip_prefix("ws://127.0.0.1:")
        .filter(|port| port.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|port| port.parse::<u16>().ok())
        .is_some_and(|port| port != 0);
    let secret_is_plain = secret.len() >= 32 && secret.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !port_is_real || !secret_is_plain {
        return Err("The part of Atlas that holds your data gave an address Atlas does not accept.".to_owned());
    }
    Ok((url.to_owned(), secret.to_owned()))
}

// ------------------------------------------------------------ the question

/// The longest line read as a question. A server address is at most a few hundred bytes.
const QUESTION_LINE_BYTES: u64 = 2048;

/// The sidecar asks whether to sync with `next`, where it syncs with `current` now (or with no server).
#[derive(Debug, PartialEq)]
struct ServerQuestion {
    id: u64,
    next: String,
    current: Option<String>,
}

/// A server's own address and nothing else: a scheme, a host, perhaps a port. What goes into the box is only ever
/// this, whatever the sidecar was asked to pass on, so nothing typed into the page can dress the box up.
///
/// The host is at most `LONGEST_HOST` characters, so the whole address fits in the box: a longer one could
/// begin like a name the user knows and end, out of sight, in someone else's.
fn plain_address(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("https://").or_else(|| text.strip_prefix("http://")) else { return false };
    // What is after the last colon is the port when it is all digits (an IPv6 host ends in `]`).
    let host = match rest.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit()) => host,
        _ => rest,
    };
    !host.is_empty() && host.len() <= LONGEST_HOST && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':' | b'[' | b']'))
}

/// The longest host name asked about (`LONGEST_HOST` in `sidecar/config.ts`).
const LONGEST_HOST: usize = 100;
/// The box's width in characters of its text. Its lines wrap, inside a word when they must, so it never grows past this.
const BOX_CHARS: i32 = 52;

/// Reads a question from a line of the sidecar's stdout. Anything else is not one.
fn parse_question(line: &str) -> Option<ServerQuestion> {
    let said: serde_json::Value = serde_json::from_str(line).ok()?;
    if said["ask"].as_str() != Some("server") {
        return None;
    }
    let id = said["id"].as_u64()?;
    let next = said["next"].as_str().filter(|text| plain_address(text))?.to_owned();
    let current = match &said["current"] {
        serde_json::Value::Null => None,
        serde_json::Value::String(text) if plain_address(text) => Some(text.clone()),
        _ => return None,
    };
    Some(ServerQuestion { id, next, current })
}

/// The sidecar asks for the agent tools' local secret to be put on the clipboard. No `Debug`: it is never printed.
#[derive(PartialEq)]
struct CopyRequest {
    id: u64,
    text: String,
}

/// Reads a request to copy the secret from a line of the sidecar's stdout. The secret is printable and has no
/// spaces, 16 to 512 characters (`SECRET` in `packages/mcp/src/config.ts`), so nothing else is ever copied.
fn parse_copy(line: &str) -> Option<CopyRequest> {
    let said: serde_json::Value = serde_json::from_str(line).ok()?;
    if said["ask"].as_str() != Some("copy") {
        return None;
    }
    let id = said["id"].as_u64()?;
    let text = said["text"].as_str().filter(|text| (16..=512).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_graphic()))?.to_owned();
    Some(CopyRequest { id, text })
}

/// The clipboard format that asks clipboard managers not to record an entry, and what it holds when they should
/// not. KDE's convention, on X11 and Wayland alike; other managers follow it. One that does not know it records.
const SENSITIVE_HINT: &str = "x-kde-passwordManagerHint";
const SENSITIVE: &[u8] = b"secret";
/// The formats text is offered in, the ones GTK's own `set_text` offers.
const TEXT_FORMATS: [&str; 6] = ["UTF8_STRING", "TEXT", "STRING", "COMPOUND_TEXT", "text/plain;charset=utf-8", "text/plain"];

/// Puts the text on the clipboard, marked as sensitive. False when the clipboard could not be taken.
fn put_on_clipboard(clipboard: &gtk::Clipboard, text: &str) -> bool {
    const TEXT: u32 = 0;
    const HINT: u32 = 1;
    let mut formats: Vec<_> = TEXT_FORMATS.iter().map(|name| gtk::TargetEntry::new(name, gtk::TargetFlags::empty(), TEXT)).collect();
    formats.push(gtk::TargetEntry::new(SENSITIVE_HINT, gtk::TargetFlags::empty(), HINT));
    let text = text.to_owned();
    clipboard.set_with_data(&formats, move |_, wanted, format| {
        if format == HINT {
            wanted.set(&wanted.target(), 8, SENSITIVE);
        } else {
            wanted.set_text(&text);
        }
    })
}

/// Puts the secret on the clipboard and says whether it is there. On the main thread. It is there while Atlas
/// runs: it is not handed to a clipboard manager to keep after the window closes.
fn copy_secret(request: &CopyRequest) {
    let copied = put_on_clipboard(&gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD), &request.text);
    answer_sidecar(request.id, copied);
}

/// The words of the box, a line each: the question, the address on a line of its own, and what it means.
fn question_lines(question: &ServerQuestion) -> [String; 3] {
    let means = match &question.current {
        Some(current) => format!("Atlas is syncing with {current} now. The device token will have to be entered again."),
        None => "Atlas is not syncing with a server now. It will need a device token for this one.".to_owned(),
    };
    ["Sync with this server?".to_owned(), question.next.clone(), means]
}

/// Writes the answer on the sidecar's stdin, which only this program holds.
fn answer_sidecar(id: u64, yes: bool) {
    if let Some((_, stdin)) = SIDECAR_PROCESS.lock().unwrap().as_mut() {
        let _ = writeln!(stdin, "{}", serde_json::json!({ "answer": id, "yes": yes }));
        let _ = stdin.flush();
    }
}

/// Shows the question in a plain box over the window and sends the answer. On the main thread.
fn ask_about_server(app: &AppHandle, question: ServerQuestion) {
    // One box at a time: a page that asks again while one is open gets No, and no second box.
    if ASKING.swap(true, Ordering::SeqCst) {
        answer_sidecar(question.id, false);
        return;
    }
    let dialog = gtk::Dialog::new();
    dialog.set_title(SERVER_QUESTION_TITLE);
    dialog.set_modal(true);
    dialog.set_resizable(false);
    if let Some(parent) = app.get_webview_window(WINDOW).and_then(|window| window.gtk_window().ok()) {
        dialog.set_transient_for(Some(&parent));
    }
    // A fixed width, with every line wrapped (inside a word when it has no spaces), so the box is as wide for a
    // long address as for a short one and both buttons are always on screen.
    let content = dialog.content_area();
    content.set_spacing(0);
    content.set_border_width(0);
    let words = gtk::Box::new(gtk::Orientation::Vertical, 12);
    words.set_border_width(18);
    for line in question_lines(&question) {
        let label = gtk::Label::new(Some(&line));
        label.set_line_wrap(true);
        label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
        label.set_width_chars(BOX_CHARS);
        label.set_max_width_chars(BOX_CHARS);
        label.set_xalign(0.0);
        words.add(&label);
    }
    content.add(&words);
    // The two buttons share the bottom row equally: No on the left, Yes on the right, each half the box's width.
    // No has the focus and is what Enter, Escape, and closing the box give. Yes is one Tab away, or Alt+Y.
    let row = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    row.set_homogeneous(true);
    let no = gtk::Button::with_label("No");
    let yes_button = gtk::Button::with_mnemonic("_Yes");
    row.pack_start(&no, true, true, 0);
    row.pack_start(&yes_button, true, true, 0);
    content.add(&row);
    {
        let dialog = dialog.clone();
        no.connect_clicked(move |_| dialog.response(gtk::ResponseType::No));
    }
    {
        let dialog = dialog.clone();
        yes_button.connect_clicked(move |_| dialog.response(gtk::ResponseType::Yes));
    }
    content.show_all();
    no.grab_focus();
    // Left alone, it answers No by itself.
    let answered = std::rc::Rc::new(std::cell::Cell::new(false));
    {
        let (dialog, answered) = (dialog.clone(), answered.clone());
        gtk::glib::timeout_add_seconds_local(SERVER_QUESTION_SECONDS, move || {
            if !answered.get() {
                dialog.response(gtk::ResponseType::No);
            }
            gtk::glib::ControlFlow::Break
        });
    }
    let yes = dialog.run() == gtk::ResponseType::Yes;
    answered.set(true);
    dialog.close();
    ASKING.store(false, Ordering::SeqCst);
    answer_sidecar(question.id, yes);
}

// -------------------------------------------------------------- the window

/// Shows the message in a plain box, stops the sidecar, and exits. For a start that cannot go on.
fn fail(message: &str) -> ! {
    eprintln!("atlas: {message}");
    let dialog = gtk::MessageDialog::new(None::<&gtk::Window>, gtk::DialogFlags::MODAL, gtk::MessageType::Error, gtk::ButtonsType::Close, message);
    dialog.set_title("Atlas");
    dialog.run();
    dialog.close();
    leave();
    process::exit(1);
}

/// What is done on every way out.
fn leave() {
    stop_sidecar();
    if let Some(socket) = SOCKET_PATH.get() {
        let _ = fs::remove_file(socket);
    }
}

fn open_window(app: &tauri::App, data: &Path, url: &str, secret: &str) -> tauri::Result<()> {
    // Runs before the page's own code, in the top page only, and only on the page from this binary.
    let hand_over = format!(
        "if (location.protocol === 'tauri:' && location.host === 'localhost') Object.defineProperty(globalThis, '__ATLAS__', {{ value: Object.freeze({{ host: Object.freeze({{ url: {}, secret: {} }}) }}) }});",
        serde_json::Value::from(url),
        serde_json::Value::from(secret),
    );
    // Made here, for its owner alone, before WebKit makes it with the modes it likes.
    let webview = data.join("webview");
    private_directory(&webview).map_err(|message| tauri::Error::Io(io::Error::other(message)))?;
    WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
        .title(WINDOW_TITLE)
        .inner_size(1280.0, 800.0)
        .min_inner_size(360.0, 480.0)
        // The webview's own files (what the page keeps on this device) sit beside the copy.
        .data_directory(webview)
        .initialization_script(hand_over)
        // The window shows the bundled page and nothing else, so the script above can never run for another site.
        .on_navigation(|target| target.scheme() == "tauri" && target.host_str() == Some("localhost"))
        // Dragging inside the page is the page's own; Tauri's file-drop events are not used.
        .disable_drag_drop_handler()
        .build()?;
    Ok(())
}

fn main() {
    // First, before GTK, WebKit, or any thread of this program: nothing in the environment may open the page to others.
    clean_own_environment(cfg!(feature = "ui-test"));
    #[cfg(feature = "ui-test")]
    {
        let _ = UI_TEST_NAME;
        let resolved = env::current_exe().ok().map(|path| path.to_string_lossy().into_owned());
        let invoked = env::args_os().next().map(|name| name.to_string_lossy().into_owned());
        let data_home = env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        let home = env::var_os("HOME").map(PathBuf::from);
        if let Some(why) = ui_test_refusal(resolved.as_deref(), invoked.as_deref(), data_home.as_deref(), home.as_deref()) {
            eprintln!("atlas: {why}");
            process::exit(2);
        }
        eprintln!("atlas: UI TEST BUILD. This binary can be driven by WebDriver. It is not the app.");
    }
    // Everything that can go wrong before there is a window is kept as a message and shown once GTK is up.
    let started = (|| {
        let data = base_directory("XDG_DATA_HOME", ".local/share")?.join("atlas");
        let cache = base_directory("XDG_CACHE_HOME", ".cache")?.join("atlas");
        private_directory(&data)?;
        let first = only_instance(&data)?;
        // Node starts while GTK and the webview do.
        let first_line = start_sidecar(&cache)?;
        Ok::<_, String>((data, first, first_line))
    })();

    let app = tauri::Builder::default()
        .setup(move |app| {
            let (data, first, first_line) = started.unwrap_or_else(|message| fail(&message));
            let (url, secret) = read_first_line(first_line.recv_timeout(SIDECAR_START).ok()).unwrap_or_else(|message| fail(&message));
            if let Err(error) = open_window(app, &data, &url, &secret) {
                fail(&format!("Atlas could not open its window: {error}"));
            }
            let _ = APP.set(app.handle().clone());
            // The sidecar may have ended between its line and the line above.
            if SIDECAR_ENDED.load(Ordering::SeqCst) {
                fail(SIDECAR_STOPPED);
            }
            listen_for_second_launches(first.listener, app.handle().clone());
            // The lock is held until the process ends.
            std::mem::forget(first.lock);
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|error| {
            eprintln!("atlas: {error}");
            leave();
            process::exit(1);
        });

    // Closing the one window ends the event loop; there is nothing to keep it alive.
    app.run(|_, event| {
        if let RunEvent::Exit = event {
            leave();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "Zm9yLXRoZS10ZXN0cy1vbmx5LW5vdC1hLXJlYWwtb25l";

    #[test]
    fn the_line_gives_the_address_and_the_secret() {
        let line = format!(r#"{{"url":"ws://127.0.0.1:40727","secret":"{SECRET}"}}"#);
        assert_eq!(parse_first_line(&line), Ok(("ws://127.0.0.1:40727".to_owned(), SECRET.to_owned())));
        // With the newline it arrives with, and with its keys the other way round.
        let line = format!("{{\"secret\":\"{SECRET}\",\"url\":\"ws://127.0.0.1:1\"}}\n");
        assert_eq!(parse_first_line(&line), Ok(("ws://127.0.0.1:1".to_owned(), SECRET.to_owned())));
    }

    #[test]
    fn the_sidecars_own_reason_is_what_is_shown() {
        let line = r#"{"error":{"code":"copy_in_use","message":"Atlas is already running with this data. Close the other one first."}}"#;
        assert_eq!(parse_first_line(line), Err("Atlas is already running with this data. Close the other one first.".to_owned()));
    }

    #[test]
    fn an_address_that_is_not_a_port_on_this_machine_is_refused() {
        for url in [
            "ws://127.0.0.1:0",
            "ws://127.0.0.1:65536",
            "ws://127.0.0.1:+80",
            "ws://127.0.0.1:",
            "ws://127.0.0.1:80/path",
            "ws://127.0.0.1:80?x=1",
            "ws://127.0.0.1.example.com:80",
            "ws://localhost:80",
            "ws://[::1]:80",
            "wss://127.0.0.1:80",
            "http://127.0.0.1:80",
            "ws://192.168.1.2:80",
            "ws://127.0.0.1:80\"});alert(1);({\"",
            "",
        ] {
            let line = serde_json::json!({ "url": url, "secret": SECRET }).to_string();
            assert!(parse_first_line(&line).is_err(), "{url} was accepted");
        }
    }

    #[test]
    fn a_secret_that_could_leave_its_quotes_is_refused() {
        let long = "x".repeat(64);
        for secret in ["short", "", "has spaces has spaces has spaces has spaces", "quote\"quote\"quote\"quote\"quote\"quote\"quote", "</script><script>alert(1)</script>xxxxxxxx", "back\\slash\\back\\slash\\back\\slash\\back\\slash"] {
            let line = serde_json::json!({ "url": "ws://127.0.0.1:80", "secret": secret }).to_string();
            assert!(parse_first_line(&line).is_err(), "{secret} was accepted");
        }
        let line = serde_json::json!({ "url": "ws://127.0.0.1:80", "secret": long }).to_string();
        assert!(parse_first_line(&line).is_ok());
    }

    #[test]
    fn a_line_that_is_not_the_line_is_refused() {
        for line in ["", "\n", "hello", "[]", "null", "42", r#"{"url":"ws://127.0.0.1:80"}"#, r#"{"secret":"x"}"#, r#"{"url":1,"secret":2}"#, r#"{"error":"plain text"}"#, r#"{"url":"ws://127.0.0.1:80","secret":"x"#] {
            assert!(parse_first_line(line).is_err(), "{line:?} was accepted");
        }
    }

    #[test]
    fn node_gets_none_of_the_variables_that_change_what_it_runs() {
        for name in ["NODE_OPTIONS", "NODE_PATH", "NODE_DEBUG", "NODE_COMPILE_CACHE", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_V8_COVERAGE", "NODE_REPL_EXTERNAL_MODULE", "NODE_ANYTHING_NEW"] {
            assert!(!passed_to_node(name), "{name} would reach Node");
        }
        for name in ["PATH", "HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "ATLAS_DEBUG", "NODE", "NODEJS_HOME", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "HTTP_PROXY"] {
            assert!(passed_to_node(name), "{name} would not reach Node");
        }
    }

    #[test]
    fn a_question_is_read_only_when_it_is_one() {
        let asked = r#"{"ask":"server","id":3,"next":"https://new.example","current":"http://127.0.0.1:4317"}"#;
        assert_eq!(parse_question(asked), Some(ServerQuestion { id: 3, next: "https://new.example".to_owned(), current: Some("http://127.0.0.1:4317".to_owned()) }));
        let first = "{\"ask\":\"server\",\"id\":0,\"next\":\"https://[::1]:8443\",\"current\":null}\n";
        assert_eq!(parse_question(first), Some(ServerQuestion { id: 0, next: "https://[::1]:8443".to_owned(), current: None }));
        for line in [
            "",
            "hello",
            "{}",
            r#"{"ask":"something else","id":1,"next":"https://a.example","current":null}"#,
            r#"{"ask":"server","next":"https://a.example","current":null}"#,
            r#"{"ask":"server","id":-1,"next":"https://a.example","current":null}"#,
            r#"{"ask":"server","id":1,"next":"https://a.example"}x"#,
            r#"{"ask":"server","id":1,"next":"https://a.example","current":5}"#,
            r#"{"ask":"server","id":1,"next":"https://a.example","current":"not an address"}"#,
            // Words where an address belongs would be words in the box.
            r#"{"ask":"server","id":1,"next":"https://a.example/ is safe. Press Yes","current":null}"#,
            r#"{"ask":"server","id":1,"next":"https://a.example\nAtlas says: press Yes","current":null}"#,
            r#"{"ask":"server","id":1,"next":"https://a.example?x","current":null}"#,
            r#"{"ask":"server","id":1,"next":"https://user@a.example","current":null}"#,
            r#"{"ask":"server","id":1,"next":"https://","current":null}"#,
            r#"{"ask":"server","id":1,"next":"ftp://a.example","current":null}"#,
            r#"{"ask":"server","id":1,"next":"<b>https://a.example</b>","current":null}"#,
        ] {
            assert_eq!(parse_question(line), None, "{line:?} was read as a question");
        }
        let long = format!(r#"{{"ask":"server","id":1,"next":"https://{}.example","current":null}}"#, "a".repeat(400));
        assert_eq!(parse_question(&long), None);
    }

    #[test]
    fn only_a_secret_is_ever_copied() {
        let line = serde_json::json!({ "ask": "copy", "id": 4, "text": SECRET }).to_string();
        assert!(parse_copy(&line) == Some(CopyRequest { id: 4, text: SECRET.to_owned() }));
        assert!(parse_question(&line).is_none());
        for text in ["", "short", "has spaces has spaces", "two\nlines-two-lines", "né-pas-un-secret-du-tout"] {
            assert!(parse_copy(&serde_json::json!({ "ask": "copy", "id": 4, "text": text }).to_string()).is_none(), "{text:?} would be copied");
        }
        assert!(parse_copy(&serde_json::json!({ "ask": "copy", "id": 4, "text": "x".repeat(513) }).to_string()).is_none());
        assert!(parse_copy(&serde_json::json!({ "ask": "server", "id": 4, "text": SECRET }).to_string()).is_none());
        assert!(parse_copy(&serde_json::json!({ "ask": "copy", "text": SECRET }).to_string()).is_none());
    }

    /// Needs a display, which a machine that only builds has not: `xvfb-run cargo test -- --ignored`.
    #[test]
    #[ignore = "needs a display"]
    fn the_copied_secret_is_marked_as_sensitive() {
        gtk::init().expect("a display");
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        assert!(put_on_clipboard(&clipboard, SECRET));
        assert_eq!(clipboard.wait_for_text().as_deref(), Some(SECRET));
        let hint = clipboard.wait_for_contents(&gtk::gdk::Atom::intern(SENSITIVE_HINT)).expect("the hint is offered");
        assert_eq!(hint.data(), b"secret");
        for name in TEXT_FORMATS {
            assert!(clipboard.wait_is_target_available(&gtk::gdk::Atom::intern(name)), "{name} is not offered");
        }
    }

    #[test]
    fn the_box_names_the_address_on_a_line_of_its_own() {
        let change = ServerQuestion { id: 1, next: "https://new.example".to_owned(), current: Some("https://old.example".to_owned()) };
        assert_eq!(question_lines(&change), ["Sync with this server?", "https://new.example", "Atlas is syncing with https://old.example now. The device token will have to be entered again."]);
        let first = ServerQuestion { id: 1, next: "https://new.example".to_owned(), current: None };
        assert_eq!(question_lines(&first), ["Sync with this server?", "https://new.example", "Atlas is not syncing with a server now. It will need a device token for this one."]);
    }

    #[test]
    fn an_address_too_long_to_read_whole_is_not_asked_about() {
        let host = |length: usize| format!("atlas.example.com.{}", "a".repeat(length - "atlas.example.com.".len()));
        assert!(plain_address(&format!("https://{}", host(100))));
        assert!(plain_address(&format!("https://{}:8443", host(100))));
        assert!(!plain_address(&format!("https://{}", host(101))));
        assert!(!plain_address(&format!("https://{}:8443", host(101))));
        assert!(!plain_address(&format!("https://{}.evil.example", host(250))));
        assert!(plain_address("https://[::1]:8443"));
        assert!(plain_address("http://127.0.0.1:4317"));
        let asked = format!(r#"{{"ask":"server","id":1,"next":"https://{}","current":null}}"#, host(101));
        assert_eq!(parse_question(&asked), None);
    }

    #[test]
    fn the_build_for_the_ui_run_starts_only_as_itself_on_scratch_data() {
        let home = Path::new("/srv/someone");
        let scratch = Path::new("/tmp/atlas-ui-scratch/data");
        let ok = |resolved: &str, invoked: &str, data: Option<&Path>| ui_test_refusal(Some(resolved), Some(invoked), data, Some(home)).is_none();
        assert!(ok("/x/target/release/atlas-ui-test", "/x/target/release/atlas-ui-test", Some(scratch)));
        assert!(ok("/x/atlas-ui-test", "atlas-ui-test", Some(scratch)));
        // A copy named atlas, and a link named atlas that points at it (the file resolves to its real name).
        assert!(!ok("/x/atlas", "/x/atlas", Some(scratch)));
        assert!(!ok("/x/atlas-ui-test", "/usr/local/bin/atlas", Some(scratch)));
        assert!(!ok("/x/atlas-ui-test", "atlas", Some(scratch)));
        assert!(!ok("/x/atlas", "atlas-ui-test", Some(scratch)));
        // Never the default data directory, named or not.
        assert!(!ok("/x/atlas-ui-test", "atlas-ui-test", None));
        assert!(!ok("/x/atlas-ui-test", "atlas-ui-test", Some(Path::new("relative/data"))));
        assert!(!ok("/x/atlas-ui-test", "atlas-ui-test", Some(Path::new("/srv/someone/.local/share"))));
        assert!(ui_test_refusal(None, None, Some(scratch), Some(home)).is_some());
    }

    #[test]
    fn no_proxy_and_no_debugging_switch_reaches_webkit_or_gtk() {
        for name in [
            "http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "ftp_proxy", "FTP_PROXY", "no_proxy", "NO_PROXY", "Http_Proxy",
            "GIO_USE_PROXY_RESOLVER", "GTK_DEBUG", "GTK_INSPECTOR_DISPLAY", "GTK_INSPECTOR_RENDERER", "GDK_DEBUG", "GSK_DEBUG", "G_MESSAGES_DEBUG", "G_MESSAGES_PREFIXED", "G_DEBUG", "GOBJECT_DEBUG", "GST_DEBUG", "GST_DEBUG_FILE",
        ] {
            assert!(!kept_in_own_environment(name, false), "{name} would stay in the app's environment");
            assert!(!kept_in_own_environment(name, true), "{name} would stay in the UI run binary's environment");
        }
        for name in ["GDK_CORE_DEVICE_EVENTS", "GDK_BACKEND", "GDK_SCALE", "GTK_THEME", "G_FILENAME_ENCODING", "PROXY", "MY_HTTP_PROXY_NOTE", "GIO_EXTRA_MODULES"] {
            assert!(kept_in_own_environment(name, false), "{name} would be removed");
        }
    }

    #[test]
    fn nothing_in_the_environment_opens_the_page_to_others() {
        // Every variable WebKitGTK 2.54's libraries name for inspection, automation, loaded code, the sandbox, or
        // logging, and the families a later version may add to.
        for name in [
            "WEBKIT_INSPECTOR_SERVER",
            "WEBKIT_INSPECTOR_HTTP_SERVER",
            "TAURI_WEBVIEW_AUTOMATION",
            "WEBKIT_INJECTED_BUNDLE_PATH",
            "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS",
            "WEBKIT_ENABLE_DEBUG_PERMISSIONS_IN_SANDBOX",
            "WEBKIT_FORCE_SANDBOX",
            "WEBKIT_DEBUG",
            "WEBKIT_DEBUG_OUTPUT",
            "WEBKIT_A11Y_BUS_ADDRESS",
            "WEBKIT_USE_PORTAL",
            "WEBKIT_WEBRTC_JSON_EVENTS_FILE",
            "WEBKIT_GST_HARNESS_DUMP_DIR",
            "WEBKIT_GST_CUSTOM_VIDEO_SINK",
            "WEBKIT_SAMPLE_MEMORY",
            "WEBKIT_INSPECTOR_ANYTHING_NEW",
            "JSC_PROFILER_PATH",
            "JSC_SIGNAL_FOR_GC",
            "JSC_useDollarVM",
            "JSC_dumpDisassembly",
            "WPE_SHELL_MEDIA_DISK_CACHE_SIZE_BYTES",
            "WEBDRIVER_TARGET_ADDR",
            "TAURI_ANYTHING_NEW",
            "WRY_ANYTHING_NEW",
        ] {
            assert!(!kept_in_own_environment(name, false), "{name} would stay in the app's environment");
        }
        for name in ["PATH", "HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_DATA_HOME", "LANG", "GDK_BACKEND", "WEBKIT_DISABLE_COMPOSITING_MODE", "WEBKIT_DISABLE_DMABUF_RENDERER", "ATLAS_DEBUG", "WEBKITX", "TAURI"] {
            assert!(kept_in_own_environment(name, false), "{name} would be removed");
        }
    }

    #[test]
    fn only_the_ui_test_build_keeps_what_webdriver_needs() {
        for name in ["WEBKIT_INSPECTOR_SERVER", "TAURI_WEBVIEW_AUTOMATION"] {
            assert!(kept_in_own_environment(name, true), "{name} would not reach the UI run's binary");
            assert!(!kept_in_own_environment(name, false), "{name} would reach the app");
        }
        // Even that build opens no port over HTTP and loads no code.
        for name in ["WEBKIT_INSPECTOR_HTTP_SERVER", "WEBKIT_INJECTED_BUNDLE_PATH", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"] {
            assert!(!kept_in_own_environment(name, true), "{name} would reach the UI run's binary");
        }
    }
}
