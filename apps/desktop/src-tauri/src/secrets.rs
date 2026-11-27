//! Credential storage in the Windows Credential Manager (via the `keyring` crate).
//! Only a fixed allow-list of entry names can be read or written, so a compromised webview cannot
//! use this as a general-purpose secret vault. Nothing is ever logged.

const SERVICE: &str = "app.lifesync.desktop";
const ALLOWED: [&str; 4] = ["access", "refresh", "user", "device"];
const MAX_LEN: usize = 2400; // Credential Manager blob limit is 2560 bytes

fn entry(name: &str) -> Result<keyring::Entry, String> {
    if !ALLOWED.contains(&name) {
        return Err("unknown secret name".into());
    }
    keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())
}

pub fn get(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn set(name: &str, value: &str) -> Result<(), String> {
    if value.len() > MAX_LEN {
        return Err("secret too long".into());
    }
    entry(name)?.set_password(value).map_err(|e| e.to_string())
}

pub fn delete(name: &str) -> Result<(), String> {
    match entry(name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn secret_get(name: String) -> Result<Option<String>, String> {
    get(&name)
}

#[tauri::command]
pub fn secret_set(name: String, value: String) -> Result<(), String> {
    set(&name, &value)
}

#[tauri::command]
pub fn secret_delete(name: String) -> Result<(), String> {
    delete(&name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_names_outside_the_allow_list() {
        assert!(get("password").is_err());
        assert!(set("../../x", "v").is_err());
        assert!(delete("anything-else").is_err());
    }

    #[test]
    fn rejects_oversized_values_before_touching_the_store() {
        assert!(set("access", &"x".repeat(MAX_LEN + 1)).is_err());
    }
}
