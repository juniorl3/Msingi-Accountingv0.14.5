mod backup;
mod printer;

use rusqlite::{params_from_iter, types::{Value as SqlValue, ValueRef}, Connection, OptionalExtension};
use serde_json::{json, Map, Number, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU64, Ordering}, Mutex},
    time::Duration,
};
use tauri::{Manager, State};

fn backups_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let docs = app.path().document_dir().map_err(|e| e.to_string())?;
    Ok(docs.join("Msingi Backups"))
}

/// The sole SQLite connection for this process. The mutex serializes individual
/// commands; active_tx prevents unrelated commands from accidentally running
/// inside an open transaction between transaction-scoped invocations.
struct SqliteStore {
    inner: Mutex<StoreInner>,
}
struct StoreInner {
    conn: Connection,
    active_tx: Option<u64>,
}
static NEXT_TX: AtomicU64 = AtomicU64::new(1);

impl SqliteStore {
    fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Could not create database folder: {e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("Could not open database {}: {e}", path.display()))?;
        conn.busy_timeout(Duration::from_secs(8)).map_err(|e| e.to_string())?;
        conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
        conn.pragma_update(None, "synchronous", "NORMAL").map_err(|e| e.to_string())?;
        conn.pragma_update(None, "foreign_keys", "ON").map_err(|e| e.to_string())?;
        Ok(Self { inner: Mutex::new(StoreInner { conn, active_tx: None }) })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, StoreInner>, String> {
        self.inner.lock().map_err(|_| "The database connection is unavailable after an internal error.".to_string())
    }
}

fn database_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // Older releases used the SQL plugin's relative sqlite:msingi.db URL. Its
    // resolved location has varied across platforms/plugin versions, so retain
    // an existing database found in any Tauri app-data directory rather than
    // silently creating an empty replacement. Prefer local-data for a new file.
    let candidates = [
        app.path().app_local_data_dir(),
        app.path().app_config_dir(),
        app.path().app_data_dir(),
    ];
    let mut existing = Vec::new();
    let mut unique = Vec::new();
    for result in candidates {
        let dir = result.map_err(|e| e.to_string())?;
        if unique.contains(&dir) { continue; }
        unique.push(dir.clone());
        let file = dir.join("msingi.db");
        if file.is_file() { existing.push(file); }
    }
    if existing.len() > 1 {
        return Err(format!("More than one Msingi database was found ({}). Please contact support so the correct data file can be selected safely.", existing.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ")));
    }
    if let Some(file) = existing.pop() { return Ok(file); }
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("msingi.db"))
}

fn sql_value(value: &Value) -> Result<SqlValue, String> {
    match value {
        Value::Null => Ok(SqlValue::Null),
        Value::Bool(v) => Ok(SqlValue::Integer(i64::from(*v))),
        Value::Number(v) => {
            if let Some(i) = v.as_i64() { Ok(SqlValue::Integer(i)) }
            else if let Some(u) = v.as_u64() { i64::try_from(u).map(SqlValue::Integer).map_err(|_| "SQL integer parameter is too large.".to_string()) }
            else { v.as_f64().map(SqlValue::Real).ok_or_else(|| "Invalid SQL number parameter.".to_string()) }
        }
        Value::String(v) => Ok(SqlValue::Text(v.clone())),
        Value::Array(values) => values.iter().map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()).ok_or_else(|| "SQL byte-array parameters must contain integers from 0 to 255.".to_string())).collect::<Result<Vec<_>, _>>().map(SqlValue::Blob),
        Value::Object(_) => Err("Unsupported SQL parameter type.".to_string()),
    }
}
fn sql_params(params: Vec<Value>) -> Result<Vec<SqlValue>, String> { params.iter().map(sql_value).collect() }

fn json_value(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(v) => Value::Number(Number::from(v)),
        ValueRef::Real(v) => Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null),
        ValueRef::Text(v) => Value::String(String::from_utf8_lossy(v).into_owned()),
        ValueRef::Blob(v) => Value::Array(v.iter().map(|b| Value::Number(Number::from(*b))).collect()),
    }
}

fn select_rows(conn: &Connection, sql: &str, params: Vec<Value>) -> Result<Vec<Value>, String> {
    let params = sql_params(params)?;
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let names = stmt.column_names().iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let rows = stmt.query_map(params_from_iter(params), |row| {
        let mut object = Map::new();
        for (i, name) in names.iter().enumerate() {
            object.insert(name.clone(), json_value(row.get_ref(i)?));
        }
        Ok(Value::Object(object))
    }).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn execute_sql(conn: &Connection, sql: &str, params: Vec<Value>) -> Result<Value, String> {
    let params = sql_params(params)?;
    let rows_affected = conn.execute(sql, params_from_iter(params)).map_err(|e| e.to_string())?;
    Ok(json!({ "rowsAffected": rows_affected, "lastInsertId": conn.last_insert_rowid() }))
}

fn ensure_no_transaction(inner: &StoreInner) -> Result<(), String> {
    if inner.active_tx.is_some() { Err("A database transaction is already in progress.".to_string()) } else { Ok(()) }
}
fn ensure_transaction(inner: &StoreInner, tx_id: u64) -> Result<(), String> {
    if inner.active_tx == Some(tx_id) { Ok(()) } else { Err("This database transaction is no longer active.".to_string()) }
}

#[tauri::command]
fn database_execute(state: State<'_, SqliteStore>, sql: String, params: Vec<Value>) -> Result<Value, String> {
    let inner = state.lock()?; ensure_no_transaction(&inner)?; execute_sql(&inner.conn, &sql, params)
}
#[tauri::command]
fn database_select(state: State<'_, SqliteStore>, sql: String, params: Vec<Value>) -> Result<Vec<Value>, String> {
    let inner = state.lock()?; ensure_no_transaction(&inner)?; select_rows(&inner.conn, &sql, params)
}
#[tauri::command]
fn database_tx_begin(state: State<'_, SqliteStore>) -> Result<u64, String> {
    let mut inner = state.lock()?; ensure_no_transaction(&inner)?;
    inner.conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let id = NEXT_TX.fetch_add(1, Ordering::Relaxed);
    inner.active_tx = Some(id);
    Ok(id)
}
#[tauri::command]
fn database_tx_execute(state: State<'_, SqliteStore>, tx_id: u64, sql: String, params: Vec<Value>) -> Result<Value, String> {
    let inner = state.lock()?; ensure_transaction(&inner, tx_id)?; execute_sql(&inner.conn, &sql, params)
}
#[tauri::command]
fn database_tx_select(state: State<'_, SqliteStore>, tx_id: u64, sql: String, params: Vec<Value>) -> Result<Vec<Value>, String> {
    let inner = state.lock()?; ensure_transaction(&inner, tx_id)?; select_rows(&inner.conn, &sql, params)
}
#[tauri::command]
fn database_tx_commit(state: State<'_, SqliteStore>, tx_id: u64) -> Result<(), String> {
    let mut inner = state.lock()?; ensure_transaction(&inner, tx_id)?;
    match inner.conn.execute_batch("COMMIT") {
        Ok(()) => { inner.active_tx = None; Ok(()) }
        Err(e) => { let message = e.to_string(); let _ = inner.conn.execute_batch("ROLLBACK"); inner.active_tx = None; Err(message) }
    }
}
#[tauri::command]
fn database_tx_rollback(state: State<'_, SqliteStore>, tx_id: u64) -> Result<(), String> {
    let mut inner = state.lock()?; ensure_transaction(&inner, tx_id)?;
    let result = inner.conn.execute_batch("ROLLBACK").map_err(|e| e.to_string());
    inner.active_tx = None;
    result
}
#[tauri::command]
fn database_status(state: State<'_, SqliteStore>) -> Result<Value, String> {
    let inner = state.lock()?; ensure_no_transaction(&inner)?;
    let journal_mode: String = inner.conn.query_row("PRAGMA journal_mode", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    let quick_check: Vec<String> = {
        let mut stmt = inner.conn.prepare("PRAGMA quick_check").map_err(|e| e.to_string())?;
        stmt.query_map([], |row| row.get(0)).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    Ok(json!({
        "single": true,
        "journalMode": journal_mode,
        "quickCheckOk": quick_check.len() == 1 && quick_check[0] == "ok",
        "quickCheck": quick_check.iter().take(3).cloned().collect::<Vec<_>>().join("; "),
        "poolResets": 0,
        "rollbackFailures": 0,
        "problems": []
    }))
}

#[tauri::command]
fn prepare_backup_dir(app: tauri::AppHandle) -> Result<String, String> {
    backup::ensure_dir(&backups_dir(&app)?)
}
#[tauri::command]
fn list_backups(app: tauri::AppHandle) -> Result<Vec<(String, u64, u64)>, String> {
    backup::list_backups(&backups_dir(&app)?)
}
#[tauri::command]
fn stage_restore(app: tauri::AppHandle, name: String, db_dir: String) -> Result<(), String> {
    backup::stage_restore(&backups_dir(&app)?, &name, &PathBuf::from(db_dir))
}

/// Sends raw ESC/POS bytes (receipt, slip or cash-drawer pulse) to a printer.
#[tauri::command]
async fn print_raw(mode: String, target: String, port: u16, data: Vec<u8>) -> Result<(), String> {
    match mode.as_str() {
        "network" => printer::send_network(&target, port, &data, 4000),
        "queue" => printer::send_queue(&target, &data),
        _ => Err("Choose how to reach the printer in the printer settings.".to_string()),
    }
}
#[tauri::command]
async fn check_printer(mode: String, target: String, port: u16) -> Result<(), String> {
    match mode.as_str() {
        "network" => printer::check_network(&target, port, 2500),
        "queue" => printer::check_queue(&target),
        _ => Err("Choose how to reach the printer in the printer settings.".to_string()),
    }
}
#[tauri::command]
async fn list_print_queues() -> Result<Vec<String>, String> { printer::list_queues() }
#[tauri::command]
fn prune_auto_backups(app: tauri::AppHandle, keep: usize) -> Result<usize, String> {
    backup::prune_auto(&backups_dir(&app)?, keep.clamp(3, 365))
}
#[tauri::command]
fn open_backup_folder(app: tauri::AppHandle) -> Result<(), String> {
    let dir = backups_dir(&app)?;
    backup::ensure_dir(&dir)?;
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(target_os = "windows")]
    let opener = "explorer";
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let opener = "xdg-open";
    std::process::Command::new(opener).arg(&dir).spawn().map(|_| ()).map_err(|e| format!("Could not open the folder: {e}"))
}
#[tauri::command]
fn quit_app(app: tauri::AppHandle) { app.exit(0); }

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize(); let _ = window.show(); let _ = window.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let mut dirs: Vec<PathBuf> = Vec::new();
            for found in [app.path().app_config_dir(), app.path().app_data_dir(), app.path().app_local_data_dir()] {
                if let Ok(dir) = found { if !dirs.contains(&dir) { dirs.push(dir); } }
            }
            for dir in dirs {
                match backup::apply_pending_restore(&dir) {
                    Ok(Some(message)) => eprintln!("{message}"),
                    Ok(None) => {},
                    Err(error) => eprintln!("Restore problem: {error}"),
                }
            }
            let path = database_path(app.handle()).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let store = SqliteStore::open(&path).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            app.manage(store);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            database_execute, database_select, database_tx_begin, database_tx_execute,
            database_tx_select, database_tx_commit, database_tx_rollback, database_status,
            prepare_backup_dir, list_backups, stage_restore, open_backup_folder, quit_app,
            prune_auto_backups, print_raw, list_print_queues, check_printer
        ])
        .run(tauri::generate_context!())
        .expect("error while running Msingi Accounting");
}
