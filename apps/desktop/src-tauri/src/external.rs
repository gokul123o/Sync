//! Opening a meeting link in the user's default browser.
//!
//! Links are untrusted (they come from other people). The webview has NO opener/shell permission;
//! it can only ask this one command, which re-validates the URL and hands an https URL to the OS
//! (ShellExecute "open"). Nothing is ever evaluated inside the app's own webview.

const MAX_URL: usize = 2000;

/// https only, a host, no credentials, no whitespace/control characters, bounded length.
pub fn validate_https_url(url: &str) -> Result<(), String> {
    if url.len() > MAX_URL {
        return Err("link too long".into());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("link contains invalid characters".into());
    }
    let rest = match url.get(..8) {
        Some(p) if p.eq_ignore_ascii_case("https://") => &url[8..],
        _ => return Err("only https links are allowed".into()),
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("link has no host".into());
    }
    if authority.contains('@') || authority.contains('\\') {
        return Err("links with credentials are not allowed".into());
    }
    let host = match authority.rsplit_once(':') {
        Some((h, port)) if !h.ends_with(']') || h.starts_with('[') => {
            if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) || port.parse::<u32>().map_or(true, |p| p == 0 || p > 65535) {
                return Err("invalid port".into());
            }
            h
        }
        _ => authority,
    };
    if host.is_empty() {
        return Err("link has no host".into());
    }
    Ok(())
}

#[cfg(windows)]
fn shell_open(url: &str) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated and outlives the call; no other pointer arguments are used.
    let result = unsafe { ShellExecuteW(None, w!("open"), PCWSTR(wide.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    // Values > 32 mean success (documented ShellExecute contract).
    if (result.0 as isize) > 32 {
        Ok(())
    } else {
        Err("Windows could not open the link".into())
    }
}

#[cfg(not(windows))]
fn shell_open(_url: &str) -> Result<(), String> {
    Err("opening links is only supported on Windows".into())
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    validate_https_url(&url)?;
    shell_open(&url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_plain_https_links() {
        for ok in [
            "https://meet.example.com/abc-def",
            "https://example.com",
            "https://example.com:8443/x?y=1#z",
            "HTTPS://Example.com/x",
            "https://[2001:db8::1]:443/x",
        ] {
            assert!(validate_https_url(ok).is_ok(), "{ok}");
        }
    }

    #[test]
    fn rejects_everything_else() {
        for bad in [
            "",
            "http://example.com",
            "javascript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "ftp://example.com",
            "data:text/html;base64,AAAA",
            "ms-msdt:/id PCWDiagnostic",
            "calc.exe",
            "//example.com",
            "https://",
            "https:///path",
            "https://user:pw@example.com/",
            "https://example.com@evil.test/",
            "https://exa mple.com",
            "https://example.com/\nx",
            "https://example.com:0/",
            "https://example.com:99999/",
            "https://example.com:abc/",
            "https://example.com\\@evil.test/",
        ] {
            assert!(validate_https_url(bad).is_err(), "{bad:?}");
        }
        assert!(validate_https_url(&format!("https://example.com/{}", "a".repeat(2100))).is_err());
    }
}
