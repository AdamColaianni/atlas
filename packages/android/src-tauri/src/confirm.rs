//! Asking the person whether to sync with another server, in a dialog of
//! Android's own (`ConfirmPlugin.kt`). The page cannot answer it, draw over
//! it, or call it: no capability names this plugin.

use serde::Serialize;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Wry,
};

/// What the dialog says, a line each.
#[derive(Debug, PartialEq, Serialize)]
pub struct Question {
    pub title: &'static str,
    pub question: &'static str,
    /// The address, on a line of its own.
    pub address: String,
    pub means: String,
}

/// The Linux app's own words (`question_lines` in `packages/desktop/src-tauri/src/main.rs`).
pub fn question(next: &str, current: Option<&str>) -> Question {
    Question {
        title: "Atlas server address",
        question: "Sync with this server?",
        address: next.to_owned(),
        means: match current {
            Some(current) => format!("Atlas is syncing with {current} now. The device token will have to be entered again."),
            None => "Atlas is not syncing with a server now. It will need a device token for this one.".to_owned(),
        },
    }
}

#[cfg(target_os = "android")]
struct Dialog(tauri::plugin::PluginHandle<Wry>);

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("atlas-confirm")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                _app.manage(Dialog(_api.register_android_plugin("app.atlas.android", "ConfirmPlugin")?));
            }
            Ok(())
        })
        .build()
}

/// True only when the person pressed Yes. No way to ask is a No.
#[cfg(target_os = "android")]
pub async fn ask(app: &AppHandle, question: Question) -> bool {
    use tauri::Manager;
    #[derive(serde::Deserialize)]
    struct Answer {
        yes: bool,
    }
    let dialog = app.state::<Dialog>().0.clone();
    dialog.run_mobile_plugin_async::<Answer>("ask", question).await.is_ok_and(|answer| answer.yes)
}

#[cfg(not(target_os = "android"))]
pub async fn ask(_app: &AppHandle, _question: Question) -> bool {
    false
}
