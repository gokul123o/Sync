//! Windows toast scheduling.
//!
//! Mechanism: WinRT `ScheduledToastNotification` via `ToastNotifier::AddToSchedule`. These are owned
//! and delivered by the OS notification platform at their delivery time, so they appear even if
//! LifeSync is not running (window closed, tray quit, app crashed). Limits (see docs/windows-notifications.md):
//!  * the user must be logged in and the PC awake; nothing wakes a sleeping/hibernating/shut-down PC
//!    (toasts whose time passed while asleep may be shown late or dropped by the OS);
//!  * delivery is "at about that time", not a hard real-time guarantee;
//!  * buttons use PROTOCOL activation (`lifesync://...`): clicking launches/focuses LifeSync, which
//!    performs the action. Windows cannot run our code in the background for a closed app without a
//!    registered COM activator, which this app deliberately does not install.
//!
//! The toast `Tag` is our stable identity ("occ:<occurrence id>"), the `launch` attribute carries the
//! fingerprint used by the TypeScript reconciler to detect changed content.

use serde::{Deserialize, Serialize};

pub const AUMID: &str = "app.lifesync.desktop";
const MAX_TITLE: usize = 200;
const MAX_BODY: usize = 400;
const MAX_URL: usize = 1800;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastAction {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastRequest {
    pub tag: String,
    pub fire_at_ms: i64,
    pub title: String,
    pub body: String,
    pub launch: String,
    pub actions: Vec<ToastAction>,
    pub silent: bool,
    #[serde(default)]
    pub scenario: Option<String>,
    #[serde(default)]
    pub audio_src: Option<String>,
    #[serde(default)]
    pub audio_loop: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledInfo {
    pub tag: String,
    pub fire_at_ms: i64,
    pub launch: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    pub aumid: String,
    /// "enabled", "disabled_for_application", "disabled_for_user", "disabled_by_group_policy", "disabled_by_manifest", "unsupported"
    pub setting: String,
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if (c as u32) < 0x20 && c != '\n' && c != '\t' => {} // control chars are illegal in XML 1.0
            c => out.push(c),
        }
    }
    out
}

pub fn valid_tag(tag: &str) -> bool {
    let ok_chars = |s: &str| s.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if let Some(rest) = tag.strip_prefix("occ:") {
        // "occ:<uuid>" or, for an advance warning, "occ:<uuid>+m15" / "occ:<uuid>+d7".
        if rest.len() < 36 || !rest.is_char_boundary(36) {
            return false;
        }
        let (id, suffix) = rest.split_at(36);
        if !ok_chars(id) {
            return false;
        }
        return match suffix.strip_prefix('+') {
            None => suffix.is_empty(),
            Some(adv) => {
                let mut chars = adv.chars();
                matches!(chars.next(), Some('m') | Some('d'))
                    && (1..=5).contains(&chars.as_str().len())
                    && chars.as_str().chars().all(|c| c.is_ascii_digit())
            }
        };
    }
    if let Some(rest) = tag.strip_prefix("test:") {
        return !rest.is_empty() && rest.len() <= 20 && rest.chars().all(|c| c.is_ascii_digit());
    }
    false
}

fn valid_url(u: &str) -> bool {
    u.starts_with("lifesync://") && u.len() <= MAX_URL && !u.chars().any(|c| c.is_control() || c == ' ')
}

pub fn validate(req: &ToastRequest) -> Result<(), String> {
    if !valid_tag(&req.tag) {
        return Err("invalid notification tag".into());
    }
    if req.title.chars().count() > MAX_TITLE || req.body.chars().count() > MAX_BODY {
        return Err("notification text too long".into());
    }
    if !valid_url(&req.launch) {
        return Err("invalid launch url".into());
    }
    if req.actions.len() > 3 || req.actions.iter().any(|a| !valid_url(&a.url) || a.label.is_empty() || a.label.len() > 32) {
        return Err("invalid actions".into());
    }
    Ok(())
}

/// Toast XML (ToastGeneric). `scenario="reminder"` or `scenario="alarm"` keeps the toast on screen until dismissed.
pub fn toast_xml(req: &ToastRequest) -> String {
    let scenario = req.scenario.as_deref().unwrap_or("reminder");
    let mut xml = String::new();
    xml.push_str(&format!(
        "<toast launch=\"{}\" activationType=\"protocol\" scenario=\"{}\">",
        xml_escape(&req.launch),
        xml_escape(scenario),
    ));
    xml.push_str("<visual><binding template=\"ToastGeneric\">");
    xml.push_str(&format!("<text>{}</text>", xml_escape(&req.title)));
    if !req.body.is_empty() {
        xml.push_str(&format!("<text>{}</text>", xml_escape(&req.body)));
    }
    xml.push_str("</binding></visual>");
    if !req.actions.is_empty() {
        xml.push_str("<actions>");
        for a in &req.actions {
            xml.push_str(&format!(
                "<action content=\"{}\" arguments=\"{}\" activationType=\"protocol\"/>",
                xml_escape(&a.label),
                xml_escape(&a.url)
            ));
        }
        xml.push_str("</actions>");
    }
    if req.silent {
        xml.push_str("<audio silent=\"true\"/>");
    } else if let Some(audio_src) = &req.audio_src {
        let is_loop = req.audio_loop.unwrap_or(false);
        xml.push_str(&format!(
            "<audio src=\"{}\" loop=\"{}\"/>",
            xml_escape(audio_src),
            if is_loop { "true" } else { "false" }
        ));
    }
    xml.push_str("</toast>");
    xml
}

#[cfg(windows)]
mod win {
    use super::*;
    use windows::core::{Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::DateTime;
    use windows::UI::Notifications::{
        NotificationSetting, ScheduledToastNotification, ToastNotificationManager, ToastNotifier,
    };
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        IPersistFile, STGM_READ,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    const EPOCH_DIFF_TICKS: i64 = 116_444_736_000_000_000; // 1601-01-01 -> 1970-01-01 in 100 ns ticks

    // PKEY_AppUserModel_ID: {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, 5
    const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 5,
    };

    fn err<E: std::fmt::Display>(e: E) -> String {
        e.to_string()
    }

    pub(crate) struct ComGuard {
        need_uninit: bool,
    }

    impl ComGuard {
        pub(crate) fn new() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            crate::log_debug(&format!("COM initialization result: {:?}", hr));
            if hr == windows::Win32::Foundation::S_OK || hr == windows::Win32::Foundation::S_FALSE {
                Ok(ComGuard { need_uninit: true })
            } else if hr == windows::Win32::Foundation::RPC_E_CHANGED_MODE {
                Ok(ComGuard { need_uninit: false })
            } else {
                Err(format!("CoInitializeEx failed: {:?}", hr))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.need_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Creates or updates a per-user Start Menu shortcut with PKEY_AppUserModel_ID.
    /// This anchors the unpackaged Win32 executable so Windows Notification platform recognizes it.
    pub fn ensure_shortcut() -> Result<std::path::PathBuf, String> {
        let appdata = std::env::var_os("APPDATA")
            .ok_or_else(|| "APPDATA environment variable is missing".to_string())?;
        let shortcut_path = std::path::PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("LifeSync.lnk");

        let current_exe = std::env::current_exe().map_err(err)?;
        let exe_str = current_exe.to_string_lossy().to_string();

        crate::log_debug(&format!(
            "ensure_shortcut: current_exe='{}', shortcut_path='{}', AUMID='{}'",
            exe_str,
            shortcut_path.display(),
            AUMID
        ));

        let _guard = ComGuard::new()?;

        let mut needs_write = true;

        if shortcut_path.exists() {
            let inspect_link: Result<IShellLinkW, _> = unsafe {
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            };
            if let Ok(inspect_link) = inspect_link {
                if let Ok(persist_file) = inspect_link.cast::<IPersistFile>() {
                    let shortcut_hstring = HSTRING::from(shortcut_path.to_str().unwrap_or_default());
                    if unsafe { persist_file.Load(&shortcut_hstring, STGM_READ).is_ok() } {
                        let mut path_buf = [0u16; 512];
                        let get_path_res = unsafe {
                            inspect_link.GetPath(&mut path_buf, std::ptr::null_mut(), 0)
                        };
                        if get_path_res.is_ok() {
                            let len = path_buf.iter().position(|&c| c == 0).unwrap_or(path_buf.len());
                            let target_path = String::from_utf16_lossy(&path_buf[..len]);

                            crate::log_debug(&format!("Existing shortcut target: '{}'", target_path));

                            if let Ok(prop_store) = inspect_link.cast::<IPropertyStore>() {
                                if let Ok(prop) = unsafe { prop_store.GetValue(&PKEY_APP_USER_MODEL_ID) } {
                                    let aumid_val = prop.to_string();
                                    crate::log_debug(&format!("Existing shortcut AUMID: '{}'", aumid_val));
                                    if target_path.eq_ignore_ascii_case(&exe_str) && aumid_val == AUMID {
                                        needs_write = false;
                                        crate::log_debug("Existing shortcut is already up-to-date and idempotent; no write needed.");
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if needs_write {
            crate::log_debug("Writing/updating shortcut properties...");
            let shell_link: IShellLinkW = unsafe {
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(err)?
            };
            let exe_hstring = HSTRING::from(exe_str.as_str());
            unsafe {
                shell_link.SetPath(&exe_hstring).map_err(err)?;
                if let Some(parent) = current_exe.parent() {
                    shell_link.SetWorkingDirectory(&HSTRING::from(parent.to_string_lossy().as_ref())).map_err(err)?;
                }
                shell_link.SetIconLocation(&exe_hstring, 0).map_err(err)?;
                shell_link.SetDescription(&HSTRING::from("LifeSync")).map_err(err)?;
            }

            let prop_store: IPropertyStore = shell_link.cast().map_err(err)?;
            let propvar = PROPVARIANT::from(AUMID);
            unsafe {
                prop_store.SetValue(&PKEY_APP_USER_MODEL_ID, &propvar).map_err(err)?;
                prop_store.Commit().map_err(err)?;
            }

            if let Some(parent) = shortcut_path.parent() {
                std::fs::create_dir_all(parent).map_err(err)?;
            }

            if shortcut_path.exists() {
                let _ = std::fs::remove_file(&shortcut_path);
            }

            let persist_file: IPersistFile = shell_link.cast().map_err(err)?;
            let shortcut_hstring = HSTRING::from(shortcut_path.to_str().unwrap_or_default());
            unsafe {
                persist_file.Save(&shortcut_hstring, true).map_err(err)?;
            }
            crate::log_debug(&format!("Shortcut successfully saved to '{}'", shortcut_path.display()));
        }

        Ok(shortcut_path)
    }

    /// Unpackaged apps need an AppUserModelID entry and an anchored Start Menu shortcut with PKEY_AppUserModel_ID.
    pub fn ensure_aumid() -> Result<(), String> {
        let shortcut = ensure_shortcut()?;
        let current_exe = std::env::current_exe().map_err(err)?;
        let exe_str = current_exe.to_string_lossy().to_string();

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey(format!("Software\\Classes\\AppUserModelId\\{AUMID}"))
            .map_err(err)?;
        key.set_value("DisplayName", &"LifeSync").map_err(err)?;
        key.set_value("IconUri", &exe_str).map_err(err)?;
        let show_in_settings: u32 = 1;
        key.set_value("ShowInSettings", &show_in_settings).map_err(err)?;

        crate::log_debug(&format!(
            "ensure_aumid: registry configured for AUMID '{}', DisplayName='LifeSync', ShowInSettings=1, IconUri='{}', shortcut='{}'",
            AUMID, exe_str, shortcut.display()
        ));
        Ok(())
    }

    fn notifier() -> Result<ToastNotifier, String> {
        ensure_aumid()?;
        let n = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(AUMID))
            .map_err(|e| {
                let msg = format!("Failed to create ToastNotifier for AUMID {AUMID}: {e}");
                crate::log_debug(&msg);
                msg
            })?;
        match n.Setting() {
            Ok(s) => crate::log_debug(&format!("ToastNotifier.Setting() result for AUMID {}: {:?}", AUMID, s)),
            Err(e) => crate::log_debug(&format!("ToastNotifier.Setting() error for AUMID {}: {:?}", AUMID, e)),
        }
        Ok(n)
    }

    pub fn status() -> Status {
        let setting = match notifier().and_then(|n| n.Setting().map_err(err)) {
            Ok(s) if s == NotificationSetting::Enabled => "enabled",
            Ok(s) if s == NotificationSetting::DisabledForApplication => "disabled_for_application",
            Ok(s) if s == NotificationSetting::DisabledForUser => "disabled_for_user",
            Ok(s) if s == NotificationSetting::DisabledByGroupPolicy => "disabled_by_group_policy",
            Ok(s) if s == NotificationSetting::DisabledByManifest => "disabled_by_manifest",
            _ => "unsupported",
        };
        Status { supported: true, aumid: AUMID.to_string(), setting: setting.to_string() }
    }

    fn ticks_to_ms(t: i64) -> i64 {
        (t - EPOCH_DIFF_TICKS) / 10_000
    }

    pub fn list() -> Result<Vec<ScheduledInfo>, String> {
        let n = notifier()?;
        let mut out = Vec::new();
        for t in n.GetScheduledToastNotifications().map_err(err)? {
            let tag = t.Tag().map_err(err)?.to_string();
            let when = ticks_to_ms(t.DeliveryTime().map_err(err)?.UniversalTime);
            let launch = t
                .Content()
                .and_then(|d| d.DocumentElement())
                .and_then(|e| e.GetAttribute(&HSTRING::from("launch")))
                .map(|s| s.to_string())
                .unwrap_or_default();
            out.push(ScheduledInfo { tag, fire_at_ms: when, launch });
        }
        Ok(out)
    }

    fn remove_tag(n: &ToastNotifier, tag: &str) -> Result<usize, String> {
        let mut removed = 0;
        for t in n.GetScheduledToastNotifications().map_err(err)? {
            if t.Tag().map_err(err)?.to_string() == tag {
                n.RemoveFromSchedule(&t).map_err(err)?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn cancel(tag: &str) -> Result<usize, String> {
        remove_tag(&notifier()?, tag)
    }

    /// Replace semantics: any existing toast with the same tag is removed first, so re-scheduling
    /// the same identity can never leave two copies.
    pub fn schedule(req: &ToastRequest) -> Result<(), String> {
        let n = notifier()?;
        remove_tag(&n, &req.tag)?;
        let doc = XmlDocument::new().map_err(err)?;
        doc.LoadXml(&HSTRING::from(toast_xml(req))).map_err(err)?;
        let when = DateTime { UniversalTime: req.fire_at_ms * 10_000 + EPOCH_DIFF_TICKS };
        let toast = ScheduledToastNotification::CreateScheduledToastNotification(&doc, when).map_err(err)?;
        toast.SetTag(&HSTRING::from(req.tag.as_str())).map_err(err)?;
        toast.SetGroup(&HSTRING::from("lifesync")).map_err(err)?;
        n.AddToSchedule(&toast).map_err(err)
    }

    /// Number of delivered toasts for this app currently in the Action Center with this tag prefix.
    pub fn history_count(prefix: &str) -> Result<usize, String> {
        ensure_aumid()?;
        let hist = ToastNotificationManager::History().map_err(err)?;
        let items = hist.GetHistoryWithId(&HSTRING::from(AUMID)).map_err(err)?;
        let mut n = 0;
        for t in items {
            if t.Tag().map_err(err)?.to_string().starts_with(prefix) {
                n += 1;
            }
        }
        Ok(n)
    }

    /// Diagnostics only: show a toast immediately and report the notifier setting.
    #[allow(dead_code)]
    pub fn show_now_for_diagnostics(req: &ToastRequest) -> Result<String, String> {
        use windows::UI::Notifications::ToastNotification;
        let n = notifier()?;
        let doc = XmlDocument::new().map_err(err)?;
        doc.LoadXml(&HSTRING::from(toast_xml(req))).map_err(err)?;
        let toast = ToastNotification::CreateToastNotification(&doc).map_err(err)?;
        toast.SetTag(&HSTRING::from(req.tag.as_str())).map_err(err)?;
        n.Show(&toast).map_err(err)?;
        Ok(format!("{:?}", n.Setting().map_err(err)?))
    }

    pub fn clear_history() -> Result<(), String> {
        ensure_aumid()?;
        ToastNotificationManager::History()
            .map_err(err)?
            .ClearWithId(&HSTRING::from(AUMID))
            .map_err(err)
    }
}

#[cfg(not(windows))]
mod win {
    use super::*;
    const NO: &str = "Windows toast scheduling is only available on Windows";
    pub fn status() -> Status {
        Status { supported: false, aumid: AUMID.to_string(), setting: "unsupported".to_string() }
    }
    pub fn list() -> Result<Vec<ScheduledInfo>, String> {
        Err(NO.into())
    }
    pub fn cancel(_: &str) -> Result<usize, String> {
        Err(NO.into())
    }
    pub fn schedule(_: &ToastRequest) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn history_count(_: &str) -> Result<usize, String> {
        Err(NO.into())
    }
    #[allow(dead_code)]
    pub fn clear_history() -> Result<(), String> {
        Err(NO.into())
    }
}

#[tauri::command]
pub fn notif_status() -> Status {
    win::status()
}

#[tauri::command]
pub fn notif_list() -> Result<Vec<ScheduledInfo>, String> {
    win::list()
}

#[tauri::command]
pub fn notif_schedule(req: ToastRequest) -> Result<(), String> {
    validate(&req)?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if req.fire_at_ms <= now_ms {
        return Err("delivery time is in the past".into());
    }
    win::schedule(&req)
}

#[tauri::command]
pub fn notif_cancel(tag: String) -> Result<usize, String> {
    if !valid_tag(&tag) {
        return Err("invalid notification tag".into());
    }
    win::cancel(&tag)
}

#[tauri::command]
pub fn notif_history_count(prefix: String) -> Result<usize, String> {
    if prefix.len() > 8 || !prefix.chars().all(|c| c.is_ascii_alphanumeric() || c == ':') {
        return Err("invalid prefix".into());
    }
    win::history_count(&prefix)
}

#[cfg(test)]
mod tests {
    use super::*;

    const UUID: &str = "0b2a1c1e-5a0e-4c6e-9f55-2f4c3a8d9b11";

    fn req() -> ToastRequest {
        ToastRequest {
            tag: format!("occ:{UUID}"),
            fire_at_ms: 4_000_000_000_000,
            title: "Pay <rent> & \"bills\"".into(),
            body: "Due 9:00".into(),
            launch: format!("lifesync://open?o={UUID}&r={UUID}"),
            actions: vec![
                ToastAction { label: "Snooze".into(), url: format!("lifesync://action?a=snooze&o={UUID}") },
                ToastAction { label: "Complete".into(), url: format!("lifesync://action?a=complete&o={UUID}") },
            ],
            silent: false,
            scenario: None,
            audio_src: None,
            audio_loop: None,
        }
    }

    #[test]
    fn tags_are_strictly_validated() {
        assert!(valid_tag(&format!("occ:{UUID}")));
        assert!(valid_tag("test:1760000000000"));
        assert!(valid_tag(&format!("occ:{UUID}+m15")));
        assert!(valid_tag(&format!("occ:{UUID}+d7")));
        for bad in [
            "",
            "occ:",
            "occ:short",
            "occ:../../x",
            &format!("evil:{UUID}"),
            &format!("occ:{UUID}x"),
            &format!("occ:{UUID}+"),
            &format!("occ:{UUID}+x15"),
            &format!("occ:{UUID}+m"),
            &format!("occ:{UUID}+m123456"),
            &format!("occ:{UUID}+m1a"),
            &format!("occ:{UUID}+m1+m2"),
        ] {
            assert!(!valid_tag(bad), "{bad}");
        }
    }

    #[test]
    fn xml_is_escaped_and_well_formed_shape() {
        let xml = toast_xml(&req());
        assert!(xml.contains("Pay &lt;rent&gt; &amp; &quot;bills&quot;"));
        assert!(!xml.contains("<rent>"));
        assert!(xml.starts_with("<toast launch=\"lifesync://open?o="));
        assert!(xml.contains("activationType=\"protocol\""));
        assert_eq!(xml.matches("<action ").count(), 2);
        assert!(!xml.contains("<audio"));
        let mut silent = req();
        silent.silent = true;
        assert!(toast_xml(&silent).contains("<audio silent=\"true\"/>"));

        let mut alarm = req();
        alarm.scenario = Some("alarm".into());
        alarm.audio_src = Some("ms-winsoundevent:Notification.Looping.Alarm".into());
        alarm.audio_loop = Some(true);
        let alarm_xml = toast_xml(&alarm);
        assert!(alarm_xml.contains("scenario=\"alarm\""));
        assert!(alarm_xml.contains("<audio src=\"ms-winsoundevent:Notification.Looping.Alarm\" loop=\"true\"/>"));
    }

    #[test]
    fn launch_ampersands_are_escaped_inside_attributes() {
        let xml = toast_xml(&req());
        assert!(xml.contains("o=0b2a1c1e-5a0e-4c6e-9f55-2f4c3a8d9b11&amp;r="));
    }

    #[test]
    fn control_characters_never_reach_the_xml() {
        let mut r = req();
        r.title = "a\u{0}b\u{1b}c".into();
        assert!(toast_xml(&r).contains("<text>abc</text>"));
    }

    #[test]
    fn validation_rejects_foreign_urls_and_oversize_text() {
        assert!(validate(&req()).is_ok());
        let mut r = req();
        r.launch = "https://evil.example".into();
        assert!(validate(&r).is_err());
        let mut r = req();
        r.actions[0].url = "file:///c:/windows/system32/cmd.exe".into();
        assert!(validate(&r).is_err());
        let mut r = req();
        r.title = "x".repeat(MAX_TITLE + 1);
        assert!(validate(&r).is_err());
        let mut r = req();
        r.launch = "lifesync://open?x=a b".into();
        assert!(validate(&r).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn test_ensure_shortcut_idempotent() {
        let p1 = win::ensure_shortcut().expect("first shortcut creation");
        assert!(p1.exists(), "shortcut file should exist");
        let p2 = win::ensure_shortcut().expect("second shortcut creation (idempotent)");
        assert_eq!(p1, p2);
    }

    #[cfg(windows)]
    #[test]
    fn test_ensure_shortcut_updates_outdated_target() {
        use windows::core::Interface;
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, IPersistFile, STGM_READ};
        use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

        let p = win::ensure_shortcut().expect("create initial shortcut");
        assert!(p.exists());

        // Modify the shortcut to point to a dummy target
        {
            let _guard = win::ComGuard::new().unwrap();
            let shell_link: IShellLinkW = unsafe {
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap()
            };
            let dummy_target = "C:\\Windows\\notepad.exe";
            unsafe {
                shell_link.SetPath(&windows::core::HSTRING::from(dummy_target)).unwrap();
            }
            let persist_file: IPersistFile = shell_link.cast().unwrap();
            let shortcut_hstring = windows::core::HSTRING::from(p.to_str().unwrap());
            unsafe {
                persist_file.Save(&shortcut_hstring, true).unwrap();
            }
        }

        // ensure_shortcut() should detect the outdated target and rewrite it back to current_exe
        let p2 = win::ensure_shortcut().expect("update shortcut");
        assert_eq!(p, p2);

        // Verify that the shortcut target is current_exe again
        let current_exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
        {
            let _guard = win::ComGuard::new().unwrap();
            let shell_link: IShellLinkW = unsafe {
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap()
            };
            let persist_file: IPersistFile = shell_link.cast().unwrap();
            let shortcut_hstring = windows::core::HSTRING::from(p.to_str().unwrap());
            unsafe {
                persist_file.Load(&shortcut_hstring, STGM_READ).unwrap();
            }
            let mut buf = [0u16; 512];
            unsafe {
                shell_link.GetPath(&mut buf, std::ptr::null_mut(), 0).unwrap();
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let target = String::from_utf16_lossy(&buf[..len]);
            assert!(target.eq_ignore_ascii_case(&current_exe), "target should be restored to current_exe");
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_win_status() {
        let st = win::status();
        println!("status: supported={}, aumid={}, setting={}", st.supported, st.aumid, st.setting);
        assert_eq!(st.aumid, AUMID);
    }

    /// Real OS test: schedules a toast ~4 s ahead via WinRT, checks it is registered with the OS,
    /// waits for delivery, and checks the Action Center history. Run explicitly:
    ///   cargo test -- --ignored --nocapture os_schedules_and_delivers
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn os_schedules_and_delivers() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let tag = format!("test:{now}");
        let mut r = req();
        r.tag = tag.clone();
        r.fire_at_ms = now + 4_000;
        win::schedule(&r).expect("schedule");
        let listed = win::list().unwrap();
        assert!(listed.iter().any(|s| s.tag == tag), "toast not registered with the OS");
        let entry = listed.iter().find(|s| s.tag == tag).unwrap();
        assert!((entry.fire_at_ms - r.fire_at_ms).abs() < 1000, "delivery time mismatch");
        assert!(entry.launch.starts_with("lifesync://open"));
        // replace semantics: scheduling again keeps exactly one copy
        win::schedule(&r).unwrap();
        assert_eq!(win::list().unwrap().iter().filter(|s| s.tag == tag).count(), 1);
        std::thread::sleep(std::time::Duration::from_secs(9));
        assert!(!win::list().unwrap().iter().any(|s| s.tag == tag), "still scheduled after delivery time");
        let delivered = win::history_count("test:").unwrap();
        println!("delivered test toasts in Action Center: {delivered}");
        assert!(delivered >= 1, "toast was not delivered to the Action Center");
        win::clear_history().unwrap();
    }

    /// Diagnostic: does an IMMEDIATE toast reach the Action Center history for this AUMID?
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn os_immediate_toast_diagnostic() {
        let mut r = req();
        r.tag = "test:777".into();
        let setting = win::show_now_for_diagnostics(&r).expect("show");
        std::thread::sleep(std::time::Duration::from_secs(2));
        println!("notifier setting: {setting}; immediate toasts in history: {}", win::history_count("test:").unwrap());
        win::clear_history().unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn os_cancel_removes_the_scheduled_toast() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let tag = format!("test:{}", now + 1);
        let mut r = req();
        r.tag = tag.clone();
        r.fire_at_ms = now + 600_000;
        win::schedule(&r).unwrap();
        assert!(win::list().unwrap().iter().any(|s| s.tag == tag));
        assert_eq!(win::cancel(&tag).unwrap(), 1);
        assert!(!win::list().unwrap().iter().any(|s| s.tag == tag));
    }
}
