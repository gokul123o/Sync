//! SQLite access for the webview.
//!
//! One connection behind a mutex. The TypeScript side serialises its own use (it runs
//! BEGIN/COMMIT as ordinary statements on this same connection while holding an async lock), so a
//! transaction can never interleave with another caller. The schema and all SQL live in the shared
//! TypeScript core (repo/migrations); Rust only executes statements against THE app database file
//! inside the app data directory. The webview loads only bundled local code under a strict CSP.

use rusqlite::{params_from_iter, types::ValueRef, Connection};
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Mutex;

pub struct Db(pub Mutex<Connection>);

pub fn open(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create data dir: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    configure(&conn)?;
    Ok(conn)
}

pub fn open_in_memory() -> Result<Connection, String> {
    let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    configure(&conn)?;
    Ok(conn)
}

fn configure(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")
        .map_err(|e| e.to_string())
}

const MAX_SQL_LEN: usize = 256 * 1024;
const MAX_PARAMS: usize = 64;

/// Only plain SQL values cross the boundary (null / integer / real / text).
fn to_sql(v: &Value) -> Result<rusqlite::types::Value, String> {
    use rusqlite::types::Value as S;
    match v {
        Value::Null => Ok(S::Null),
        Value::Bool(b) => Ok(S::Integer(*b as i64)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(S::Integer(i))
            } else if let Some(f) = n.as_f64() {
                Ok(S::Real(f))
            } else {
                Err("number out of range".into())
            }
        }
        Value::String(s) => Ok(S::Text(s.clone())),
        _ => Err("unsupported parameter type (only null, number, string)".into()),
    }
}

fn check(sql: &str, params: &[Value]) -> Result<(), String> {
    if sql.trim().is_empty() {
        return Err("empty SQL".into());
    }
    if sql.len() > MAX_SQL_LEN {
        return Err("SQL too long".into());
    }
    if params.len() > MAX_PARAMS {
        return Err("too many parameters".into());
    }
    // ATTACH would let SQL reach other files on disk; the app never needs it.
    let upper = sql.trim_start().to_ascii_uppercase();
    if upper.starts_with("ATTACH") || upper.starts_with("DETACH") || upper.contains("LOAD_EXTENSION") {
        return Err("statement not allowed".into());
    }
    Ok(())
}

pub fn exec(conn: &Connection, sql: &str) -> Result<(), String> {
    check(sql, &[])?;
    conn.execute_batch(sql).map_err(|e| e.to_string())
}

pub fn run(conn: &Connection, sql: &str, params: &[Value]) -> Result<Value, String> {
    check(sql, params)?;
    let bound = params.iter().map(to_sql).collect::<Result<Vec<_>, _>>()?;
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let changes = stmt.execute(params_from_iter(bound)).map_err(|e| e.to_string())?;
    Ok(json!({ "changes": changes }))
}

pub fn all(conn: &Connection, sql: &str, params: &[Value]) -> Result<Vec<Value>, String> {
    check(sql, params)?;
    let bound = params.iter().map(to_sql).collect::<Result<Vec<_>, _>>()?;
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
    let mut rows = stmt.query(params_from_iter(bound)).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let mut obj = Map::new();
        for (i, name) in names.iter().enumerate() {
            let v = match row.get_ref(i).map_err(|e| e.to_string())? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(f) => json!(f),
                ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(_) => return Err("blob columns are not supported".into()),
            };
            obj.insert(name.clone(), v);
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

#[tauri::command]
pub fn db_exec(state: tauri::State<'_, Db>, sql: String) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    exec(&conn, &sql)
}

#[tauri::command]
pub fn db_run(state: tauri::State<'_, Db>, sql: String, params: Vec<Value>) -> Result<Value, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    run(&conn, &sql, &params)
}

#[tauri::command]
pub fn db_all(state: tauri::State<'_, Db>, sql: String, params: Vec<Value>) -> Result<Vec<Value>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    all(&conn, &sql, &params)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = open_in_memory().unwrap();
        exec(&c, "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, note TEXT)").unwrap();
        c
    }

    #[test]
    fn run_and_all_roundtrip_types() {
        let c = conn();
        let r = run(&c, "INSERT INTO t (name, score, note) VALUES (?, ?, ?)", &[json!("a"), json!(1.5), Value::Null]).unwrap();
        assert_eq!(r["changes"], 1);
        let rows = all(&c, "SELECT id, name, score, note FROM t", &[]).unwrap();
        assert_eq!(rows, vec![json!({"id": 1, "name": "a", "score": 1.5, "note": null})]);
    }

    #[test]
    fn transaction_rolls_back_as_plain_statements() {
        let c = conn();
        exec(&c, "BEGIN IMMEDIATE").unwrap();
        run(&c, "INSERT INTO t (name) VALUES (?)", &[json!("x")]).unwrap();
        exec(&c, "ROLLBACK").unwrap();
        assert!(all(&c, "SELECT * FROM t", &[]).unwrap().is_empty());
        exec(&c, "BEGIN IMMEDIATE").unwrap();
        run(&c, "INSERT INTO t (name) VALUES (?)", &[json!("y")]).unwrap();
        exec(&c, "COMMIT").unwrap();
        assert_eq!(all(&c, "SELECT * FROM t", &[]).unwrap().len(), 1);
    }

    #[test]
    fn constraint_errors_are_reported_not_panicked() {
        let c = conn();
        let err = run(&c, "INSERT INTO t (name) VALUES (NULL)", &[]).unwrap_err();
        assert!(err.contains("NOT NULL"), "{err}");
    }

    #[test]
    fn rejects_unsafe_input() {
        let c = conn();
        assert!(exec(&c, "ATTACH DATABASE 'x.db' AS other").is_err());
        assert!(exec(&c, "   ").is_err());
        assert!(run(&c, "SELECT ?", &[json!([1, 2])]).is_err());
        assert!(run(&c, "SELECT ?", &vec![json!(1); MAX_PARAMS + 1]).is_err());
        assert!(all(&c, &"x".repeat(MAX_SQL_LEN + 1), &[]).is_err());
    }

    #[test]
    fn bool_params_become_integers_and_pragma_reads_work() {
        let c = conn();
        let rows = all(&c, "SELECT ? AS b", &[json!(true)]).unwrap();
        assert_eq!(rows[0]["b"], 1);
        let v = all(&c, "PRAGMA user_version", &[]).unwrap();
        assert_eq!(v[0]["user_version"], 0);
    }

    #[test]
    fn data_survives_reopen_of_the_file() {
        let dir = std::env::temp_dir().join(format!("lifesync-db-test-{}", std::process::id()));
        let path = dir.join("app.db");
        {
            let c = open(&path).unwrap();
            exec(&c, "CREATE TABLE k (v TEXT)").unwrap();
            run(&c, "INSERT INTO k VALUES (?)", &[json!("kept")]).unwrap();
        }
        let c = open(&path).unwrap();
        assert_eq!(all(&c, "SELECT v FROM k", &[]).unwrap()[0]["v"], "kept");
        let _ = std::fs::remove_dir_all(dir);
    }
}
