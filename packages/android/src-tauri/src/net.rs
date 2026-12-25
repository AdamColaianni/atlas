//! The three requests to the server, each with the device token in its
//! `Authorization` header: the socket at `GET /sync`, `GET /me`, and
//! `GET /sync/snapshot`. The token is added here and nowhere else, only
//! towards the address it was entered for. No redirect is followed and no
//! proxy is used, so it cannot be carried on to another server. No message
//! from here names the token.

use std::{io::Read, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_tungstenite::{
    connect_async_tls_with_config,
    tungstenite::{
        client::IntoClientRequest,
        http::{header::AUTHORIZATION, HeaderValue},
        protocol::{frame::coding::CloseCode, CloseFrame},
        Error as SocketError, Message,
    },
    Connector,
};

use crate::connection::Access;

/// How long a socket may take to open, and how long one that was told to close has to do it.
const OPENS_WITHIN: Duration = Duration::from_secs(30);
const CLOSES_WITHIN: Duration = Duration::from_secs(5);
const ACCESS_WITHIN: Duration = Duration::from_secs(15);
const SNAPSHOT_WITHIN: Duration = Duration::from_secs(120);
/// A snapshot goes to the page in pieces of about this size.
const CHUNK_BYTES: usize = 256 * 1024;

/// What the page asks of an open socket.
pub enum Asked {
    Send(String),
    Close(u16, String),
}

/// What a socket tells the page (`ShellSocketEvent` in `worker/shell.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SocketEvent {
    Open,
    Message { text: String },
    Error { message: String },
    Close { code: Option<u16>, reason: String },
}

/// TLS with the certificate authorities Mozilla trusts, which are inside the app: one added to the phone is not believed.
// `ring` is called deprecated for lacking post-quantum key exchange; it is the provider that builds for Android with the NDK alone.
#[allow(deprecated)]
fn tls() -> Result<Connector, String> {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|_| "TLS could not be set up.".to_owned())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Connector::Rustls(Arc::new(config)))
}

/// Holds one socket from opening to close. It ends when either side closes it, or when `asked` is dropped.
pub async fn hold_socket(access: Access, mut asked: UnboundedReceiver<Asked>, tell: impl Fn(SocketEvent)) {
    let end = |message: String| {
        tell(SocketEvent::Error { message });
        tell(SocketEvent::Close { code: None, reason: String::new() });
    };
    let request = format!("{}/sync", access.server.replacen("http", "ws", 1)).into_client_request().map_err(|_| ()).and_then(|mut request| {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {}", access.token)).map_err(|_| ())?;
        bearer.set_sensitive(true);
        request.headers_mut().insert(AUTHORIZATION, bearer);
        Ok(request)
    });
    let (request, tls) = match (request, tls()) {
        (Ok(request), Ok(tls)) => (request, tls),
        _ => return end("The connection could not be prepared.".to_owned()),
    };
    let opened = tokio::select! {
        opened = tokio::time::timeout(OPENS_WITHIN, connect_async_tls_with_config(request, None, true, Some(tls))) => opened,
        // Nothing can be sent yet: the page gave this socket up, or the settings changed.
        _ = asked.recv() => return,
    };
    let mut socket = match opened {
        Ok(Ok((socket, _))) => socket,
        Ok(Err(SocketError::Http(answer))) => return end(format!("The server answered {} and opened no connection.", answer.status().as_u16())),
        Ok(Err(error)) => return end(format!("The server could not be reached: {error}")),
        Err(_) => return end("The server did not answer in time.".to_owned()),
    };
    tell(SocketEvent::Open);
    loop {
        tokio::select! {
            heard = socket.next() => match heard {
                Some(Ok(Message::Text(text))) => tell(SocketEvent::Message { text: text.to_string() }),
                Some(Ok(Message::Close(frame))) => {
                    let (code, reason) = frame.map_or((None, String::new()), |frame| (Some(u16::from(frame.code)), frame.reason.to_string()));
                    // Sends the closing answer the library has ready.
                    let _ = tokio::time::timeout(CLOSES_WITHIN, socket.next()).await;
                    return tell(SocketEvent::Close { code, reason });
                }
                // The protocol has text messages only; pings are answered by the library.
                Some(Ok(_)) => {}
                Some(Err(error)) => return end(format!("The connection was lost: {error}")),
                None => return tell(SocketEvent::Close { code: None, reason: String::new() }),
            },
            wanted = asked.recv() => match wanted {
                Some(Asked::Send(text)) => {
                    if let Err(error) = socket.send(Message::text(text)).await {
                        return end(format!("The connection was lost: {error}"));
                    }
                }
                other => {
                    let (code, reason) = match other {
                        Some(Asked::Close(code, reason)) => (CloseCode::from(code), reason),
                        _ => (CloseCode::Normal, String::new()),
                    };
                    let _ = tokio::time::timeout(CLOSES_WITHIN, socket.close(Some(CloseFrame { code, reason: reason.into() }))).await;
                    return;
                }
            },
        }
    }
}

fn agent(within: Duration) -> ureq::Agent {
    ureq::Agent::config_builder().max_redirects(0).proxy(None).http_status_as_error(false).timeout_global(Some(within)).build().into()
}

fn get(access: &Access, path: &str, within: Duration) -> Result<ureq::http::Response<ureq::Body>, String> {
    agent(within)
        .get(format!("{}{path}", access.server))
        .header("Authorization", format!("Bearer {}", access.token))
        .call()
        .map_err(|error| format!("The server could not be reached: {error}"))
}

/// What the server says of this device's token (`AccessAnswer` in `packages/sync`).
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessAnswer {
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u32>,
}

pub fn ask_access(access: &Access) -> Result<AccessAnswer, String> {
    let mut answer = get(access, "/me", ACCESS_WITHIN)?;
    let retry_after_seconds = answer.headers().get("retry-after").and_then(|value| value.to_str().ok()?.parse().ok()).filter(|seconds| *seconds > 0);
    // The code is Atlas's own. An answer from anything else (a proxy's page) has none, and is not believed about the token.
    let body = answer.body_mut().with_config().limit(64 * 1024).read_to_string().unwrap_or_default();
    let code = serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|body| body["error"]["code"].as_str().map(str::to_owned));
    Ok(AccessAnswer { status: answer.status().as_u16(), code, retry_after_seconds })
}

/// Reads the snapshot and hands it on in pieces of text, until it ends or `wanted` says no.
pub fn read_snapshot(access: &Access, wanted: impl Fn() -> bool, mut hand_on: impl FnMut(String)) -> Result<(), String> {
    let answer = get(access, "/sync/snapshot", SNAPSHOT_WITHIN)?;
    if answer.status().as_u16() != 200 {
        return Err(format!("The server answered the snapshot request with {}.", answer.status().as_u16()));
    }
    let mut body = answer.into_body().into_reader();
    let mut held: Vec<u8> = Vec::with_capacity(CHUNK_BYTES);
    loop {
        if !wanted() {
            return Err("The snapshot is no longer wanted.".to_owned());
        }
        let read = (&mut body).take((CHUNK_BYTES - held.len()) as u64).read_to_end(&mut held).map_err(|error| format!("The snapshot was cut short: {error}"))?;
        // A piece may end inside a character: what is whole goes, the rest waits for the next piece.
        let whole = match std::str::from_utf8(&held) {
            Ok(text) => text.len(),
            Err(error) if error.error_len().is_none() && read > 0 => error.valid_up_to(),
            Err(_) => return Err("The snapshot is not text.".to_owned()),
        };
        let rest = held.split_off(whole);
        if !held.is_empty() {
            // Checked just above.
            hand_on(String::from_utf8(std::mem::replace(&mut held, rest)).unwrap_or_default());
        }
        if read == 0 {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const TOKEN: &str = "atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx";

    /// A listener on this machine, with the address the shell would be given for it.
    fn listener() -> (std::net::TcpListener, Access) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        (listener, Access { server, token: TOKEN.to_owned() })
    }

    /// A restored server is given the device's record in messages of up to 8 MiB, and a commit may be as large.
    #[test]
    fn the_socket_carries_the_largest_message_both_ways() {
        let (listener, access) = listener();
        let large = "é".repeat(4 * 1024 * 1024);
        let server = std::thread::spawn(move || {
            let mut socket = tokio_tungstenite::tungstenite::accept(listener.accept().unwrap().0).unwrap();
            let heard = socket.read().unwrap();
            socket.send(heard).unwrap();
            while socket.read().is_ok() {}
        });
        let heard = Mutex::new(Vec::new());
        let (ask, asked) = tokio::sync::mpsc::unbounded_channel();
        let ask = Mutex::new(Some(ask));
        tauri::async_runtime::block_on(hold_socket(access, asked, |event| {
            match &event {
                SocketEvent::Open => ask.lock().unwrap().as_ref().unwrap().send(Asked::Send(large.clone())).map_err(|_| ()).unwrap(),
                // Dropping the sender ends the socket.
                _ => drop(ask.lock().unwrap().take()),
            }
            heard.lock().unwrap().push(event);
        }));
        server.join().unwrap();
        let heard = heard.into_inner().unwrap();
        assert!(matches!(&heard[..], [SocketEvent::Open, SocketEvent::Message { text }] if *text == large), "{} events", heard.len());
    }

    /// The token goes to the address it was entered for. A server that sends the app elsewhere is not followed.
    #[test]
    fn a_redirect_is_not_followed_by_any_request() {
        use std::io::Write;
        let (elsewhere, other) = listener();
        elsewhere.set_nonblocking(true).unwrap();
        let (listener, access) = listener();
        let to = other.server.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                assert!(String::from_utf8(request).unwrap().contains(TOKEN));
                write!(stream, "HTTP/1.1 307 Temporary Redirect\r\nLocation: {to}/me\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            }
        });
        assert!(ask_access(&access).map_or(true, |answer| answer.status == 307));
        assert!(read_snapshot(&access, || true, |_| panic!("a snapshot from a redirect")).is_err());
        let heard = Mutex::new(Vec::new());
        let (_ask, asked) = tokio::sync::mpsc::unbounded_channel();
        tauri::async_runtime::block_on(hold_socket(access, asked, |event| heard.lock().unwrap().push(event)));
        assert!(matches!(&heard.into_inner().unwrap()[..], [SocketEvent::Error { message }, SocketEvent::Close { .. }] if !message.contains(TOKEN)));
        assert_eq!(elsewhere.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock, "the redirect was followed");
    }

    /// Against a real Atlas server, which `scripts/net-check.sh` starts: the header is taken, a wrong token is told
    /// from a right one, messages pass both ways, and a snapshot arrives whole. Plain http is possible only here:
    /// the app takes its address from `checked_address`, which refuses it.
    #[test]
    #[ignore = "needs a server: scripts/net-check.sh"]
    fn talks_to_a_real_server() {
        let access = Access { server: std::env::var("ATLAS_CHECK_URL").unwrap(), token: std::env::var("ATLAS_CHECK_TOKEN").unwrap() };
        let wrong = Access { token: "atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx".to_owned(), ..access.clone() };
        assert_eq!(ask_access(&access).unwrap().status, 200);
        assert_eq!(ask_access(&wrong).unwrap(), AccessAnswer { status: 401, code: Some("unauthorized".to_owned()), retry_after_seconds: None });

        let mut text = String::new();
        read_snapshot(&access, || true, |piece| text.push_str(&piece)).unwrap();
        assert!(text.ends_with('\n') && text.lines().all(|line| serde_json::from_str::<serde_json::Value>(line).is_ok()), "the snapshot is not whole lines");
        assert!(read_snapshot(&access, || false, |_| panic!("an unwanted snapshot was handed on")).is_err());

        let talk = |access: Access, hello: Option<&str>| {
            let heard = Mutex::new(Vec::new());
            tauri::async_runtime::block_on(async {
                let (ask, asked) = tokio::sync::mpsc::unbounded_channel();
                if let Some(hello) = hello {
                    let (ask, hello) = (ask.clone(), hello.to_owned());
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        let _ = ask.send(Asked::Send(hello));
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        let _ = ask.send(Asked::Close(1000, String::new()));
                    });
                }
                hold_socket(access, asked, |event| heard.lock().unwrap().push(event)).await;
            });
            heard.into_inner().unwrap()
        };
        let refused = talk(wrong, None);
        assert!(matches!(&refused[0], SocketEvent::Error { message } if message.contains("401")), "{refused:?}");
        assert_eq!(refused[1], SocketEvent::Close { code: None, reason: String::new() });
        let hello = std::env::var("ATLAS_CHECK_HELLO").unwrap();
        let heard = talk(access, Some(&hello));
        assert_eq!(heard[0], SocketEvent::Open);
        assert!(heard.iter().any(|event| matches!(event, SocketEvent::Message { text } if text.contains("\"welcome\""))), "{heard:?}");

        // A certificate no authority signed is refused before the token goes out.
        if let Ok(server) = std::env::var("ATLAS_CHECK_UNTRUSTED") {
            let untrusted = Access { server, token: "atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx".to_owned() };
            let said = ask_access(&untrusted).unwrap_err();
            assert!(said.to_lowercase().contains("certificate"), "{said}");
            let refused = talk(untrusted, None);
            assert!(matches!(&refused[0], SocketEvent::Error { message } if message.to_lowercase().contains("certificate")), "{refused:?}");
        }
    }
}
