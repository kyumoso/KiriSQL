mod column_types;
mod data_diff;
mod db;
mod dml_preview;
mod export;
mod main_geometry;
mod models;
mod onepassword;
mod privileges;
mod processes;
mod result_edit;
mod result_store;
mod routines;
mod settings;
mod share;
mod snippets;
mod sql_utils;
mod table_design;
mod ssh;
mod storage;
mod table_import;
mod window_place;

use db::AppState;
use models::{
    BatchExecutionResponse, ConnectionProfile, FileBatchExecutionResponse, HistoryEntry,
    SchemaSnapshot, SqlFileEntry, XlsxSheetInput,
};
use std::fs;
use std::path::Path;
use std::sync::atomic::Ordering;
use tauri::{AppHandle, State};

/// HTML とプレーンテキストを OS のクリップボードへ同時に書く。
/// WebView の navigator.clipboard.write は HTML を書き換える (macOS WebKit が <style> を落とす) ため、
/// Excel に罫線やヘッダ色を渡すときはこちらを使う。
/// OS のクリップボードに書く。Linux (X11/Wayland) では Clipboard を破棄すると内容も消えるので、アプリ終了まで持ち続ける
fn write_clipboard(payload: result_store::ClipboardPayload) -> Result<(), String> {
    with_clipboard(|cb| {
        match payload {
            result_store::ClipboardPayload::Html { html, text } => cb.set_html(html, Some(text)),
            result_store::ClipboardPayload::Text(text) => cb.set_text(text),
        }
        .map_err(|e| format!("クリップボードへの書き込みに失敗しました: {e}"))
    })
}

fn with_clipboard<T>(f: impl FnOnce(&mut arboard::Clipboard) -> Result<T, String>) -> Result<T, String> {
    static CLIPBOARD: std::sync::Mutex<Option<arboard::Clipboard>> = std::sync::Mutex::new(None);
    let mut guard = CLIPBOARD.lock().map_err(|_| "クリップボードのロックに失敗しました".to_string())?;
    if guard.is_none() {
        *guard = Some(arboard::Clipboard::new().map_err(|e| format!("クリップボードを開けません: {e}"))?);
    }
    f(guard.as_mut().expect("clipboard initialized above"))
}

/// 結果の表への貼り付け用に、クリップボードの文字を読む（無ければ空文字）。
/// WebView の navigator.clipboard.readText は macOS で確認の吹き出しが出るため、こちらを使う。
#[tauri::command]
async fn read_clipboard_text() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        with_clipboard(|cb| match cb.get_text() {
            Ok(t) => Ok(t),
            Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
            Err(e) => Err(format!("クリップボードを読めませんでした: {e}")),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn write_clipboard_html(html: String, text: String) -> Result<(), String> {
    write_clipboard(result_store::ClipboardPayload::Html { html, text })
}

/// Rust 側に保管している実行結果から、画面で見えている順・選んだ範囲をコピー形式に組み立てて書く
#[tauri::command]
async fn copy_result(request: result_store::CopyResultRequest) -> Result<result_store::CopyResultResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (payload, resp) = result_store::build_copy(&request)?;
        write_clipboard(payload)?;
        Ok(resp)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn load_app_settings() -> settings::AppSettings {
    settings::load_settings()
}

#[tauri::command]
fn save_app_settings(settings: settings::AppSettings) -> Result<(), String> {
    settings::save_settings(&settings)
}

#[tauri::command]
async fn check_onepassword(cli_path: String) -> Result<onepassword::OnePasswordCheck, String> {
    onepassword::check(&cli_path).await
}

#[tauri::command]
fn load_profiles() -> Vec<ConnectionProfile> {
    storage::load_profiles()
}

#[tauri::command]
fn import_legacy_profiles() -> Result<Vec<ConnectionProfile>, String> {
    storage::force_import_legacy_profiles()
}

#[tauri::command]
fn save_profiles(profiles: Vec<ConnectionProfile>) -> Result<Vec<String>, String> {
    storage::save_profiles(&profiles)
}

#[tauri::command]
fn export_connection_file(path: String, profiles: Vec<ConnectionProfile>) -> Result<usize, String> {
    share::export_connections(&path, &profiles)
}

#[tauri::command]
fn read_connection_file(path: String) -> Result<Vec<ConnectionProfile>, String> {
    share::read_connections(&path)
}

/// OS から開くよう渡された .kiri ファイル（ダブルクリック等）を受け取る。受け取った分は消える
#[tauri::command]
fn take_pending_open_files(pending: State<'_, share::PendingOpenFiles>) -> Vec<String> {
    pending.take()
}

#[tauri::command]
fn load_snippets() -> Vec<snippets::SqlSnippet> {
    snippets::load_snippets()
}

#[tauri::command]
fn save_snippets(snippets: Vec<snippets::SqlSnippet>) -> Result<(), String> {
    snippets::save_snippets(&snippets)
}

#[tauri::command]
fn load_history() -> Vec<HistoryEntry> {
    storage::load_history()
}

#[tauri::command]
async fn connect_database(
    state: State<'_, AppState>,
    profile: ConnectionProfile,
) -> Result<SchemaSnapshot, String> {
    let profile = onepassword::resolve_profile_password(profile).await?;
    db::connect_profile(&state, profile).await
}

#[tauri::command]
async fn test_connection(profile: ConnectionProfile) -> Result<String, String> {
    let profile = onepassword::resolve_profile_password(profile).await?;
    db::test_connection(profile).await
}

#[tauri::command]
async fn cancel_sql_batch(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    db::cancel_sql_batch(&state, &tab_id).await;
    Ok(())
}

#[tauri::command]
async fn disconnect_database(state: State<'_, AppState>, profile_id: String) -> Result<(), String> {
    db::disconnect_profile(&state, &profile_id).await;
    Ok(())
}

#[tauri::command]
async fn close_tab_connection(
    state: State<'_, AppState>,
    profile_id: String,
    tab_id: String,
) -> Result<(), String> {
    db::close_tab_connection(&state, &profile_id, &tab_id).await;
    Ok(())
}

#[tauri::command]
async fn refresh_schema(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<SchemaSnapshot, String> {
    db::refresh_schema(&state, &profile_id).await
}

#[tauri::command]
async fn switch_schema(
    state: State<'_, AppState>,
    profile_id: String,
    schema_name: String,
) -> Result<String, String> {
    db::switch_schema(&state, &profile_id, &schema_name).await
}

#[tauri::command]
async fn set_read_only(
    state: State<'_, AppState>,
    profile_id: String,
    is_read_only: bool,
) -> Result<bool, String> {
    db::set_session_read_only(&state, &profile_id, is_read_only).await
}

#[tauri::command]
async fn fetch_table_ddl(
    state: State<'_, AppState>,
    profile_id: String,
    schema: String,
    table_name: String,
) -> Result<String, String> {
    db::fetch_table_ddl(&state, &profile_id, &schema, &table_name).await
}

#[tauri::command]
async fn execute_sql_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    tab_id: String,
    full_text: String,
    selected_start: Option<usize>,
    selected_end: Option<usize>,
    mode: String,
    stop_on_error: bool,
    rollback_on_error: Option<bool>,
    max_rows: Option<u64>,
) -> Result<BatchExecutionResponse, String> {
    db::execute_sql_batch(
        &app,
        &state,
        &profile_id,
        &tab_id,
        &full_text,
        selected_start,
        selected_end,
        &mode,
        stop_on_error,
        rollback_on_error.unwrap_or(false),
        db::resolve_max_rows(max_rows),
        settings::load_settings().statement_timeout(),
    )
    .await
}

/// 実行前の確認ダイアログ用に、UPDATE / DELETE の対象になる行の件数と先頭の数行を調べる
#[tauri::command]
async fn preview_dml(
    state: State<'_, AppState>,
    profile_id: String,
    tab_id: String,
    statements: Vec<String>,
) -> Result<dml_preview::DmlPreviewResponse, String> {
    dml_preview::preview_dml(&state, &profile_id, &tab_id, &statements).await
}

/// 実行前の確認ダイアログ用に、これから実行される文だけを返す（実行はしない）
#[tauri::command]
fn resolve_sql_targets(
    engine: models::DbEngine,
    full_text: String,
    selected_start: Option<usize>,
    selected_end: Option<usize>,
    mode: String,
) -> Vec<String> {
    db::resolve_target_spans(&full_text, selected_start, selected_end, &mode, &engine)
        .into_iter()
        .map(|s| s.statement)
        .collect()
}

#[tauri::command]
fn list_sql_files_in_dir(dir_path: String) -> Result<Vec<SqlFileEntry>, String> {
    let read_dir = fs::read_dir(&dir_path)
        .map_err(|e| format!("フォルダを読み込めませんでした: {e}"))?;
    let mut out = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext_ok = path
            .extension()
            .map(|e| e.to_string_lossy().eq_ignore_ascii_case("sql"))
            .unwrap_or(false);
        if !ext_ok {
            continue;
        }
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        out.push(SqlFileEntry {
            path: path.to_string_lossy().to_string(),
            name,
            size_bytes,
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[tauri::command]
fn stat_sql_files(paths: Vec<String>) -> Result<Vec<SqlFileEntry>, String> {
    let mut out = Vec::new();
    for p in paths {
        let path = Path::new(&p);
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| p.clone());
        let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        out.push(SqlFileEntry {
            path: p,
            name,
            size_bytes,
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[tauri::command]
async fn execute_sql_files_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    tab_id: String,
    file_paths: Vec<String>,
    stop_on_error: bool,
    rollback_on_error: Option<bool>,
    job_id: String,
) -> Result<FileBatchExecutionResponse, String> {
    db::execute_sql_files_batch(
        &app,
        &state,
        &profile_id,
        &tab_id,
        file_paths,
        stop_on_error,
        rollback_on_error.unwrap_or(false),
        job_id,
    )
    .await
}

#[tauri::command]
fn cancel_file_batch(state: State<'_, AppState>) {
    state.file_batch_cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
async fn execute_dml_batch(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    statements: Vec<String>,
    job_id: Option<String>,
) -> Result<usize, String> {
    db::execute_dml_batch(&app, &state, &profile_id, statements, job_id).await
}

/// 結果グリッドの編集を、その結果を取り出したタブの接続で反映する
#[tauri::command]
async fn apply_result_edits(
    state: State<'_, AppState>,
    profile_id: String,
    tab_id: String,
    statements: Vec<result_edit::ResultEditStatement>,
) -> Result<result_edit::ResultEditResponse, String> {
    result_edit::apply_result_edits(&state, &profile_id, &tab_id, statements).await
}

#[tauri::command]
async fn run_data_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    request: data_diff::DataDiffRequest,
) -> Result<data_diff::DataDiffResponse, String> {
    data_diff::run_data_diff(&app, &state, request).await
}

#[tauri::command]
async fn cancel_data_diff(state: State<'_, AppState>, job_id: String) -> Result<(), String> {
    data_diff::cancel_data_diff(&state, &job_id).await;
    Ok(())
}

/// 同期 SQL の全文（コピー用）
#[tauri::command]
fn data_diff_sql_text(diff_id: String) -> Result<String, String> {
    Ok(data_diff::stored_stmts(&diff_id)?.join("\n"))
}

/// 同期 SQL の全文を比較先へ反映する（文は Rust 側に残してあるものを使う）
#[tauri::command]
async fn apply_data_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    diff_id: String,
    job_id: Option<String>,
) -> Result<usize, String> {
    let stmts = data_diff::stored_stmts(&diff_id)?;
    db::execute_dml_batch(&app, &state, &profile_id, (*stmts).clone(), job_id).await
}

#[tauri::command]
fn release_data_diff() {
    data_diff::release_data_diff();
}

#[tauri::command]
async fn execute_explain(
    state: State<'_, AppState>,
    profile_id: String,
    sql: String,
) -> Result<models::ExplainResult, String> {
    db::execute_explain(&state, &profile_id, &sql).await
}

#[tauri::command]
async fn fetch_table_design(
    state: State<'_, AppState>,
    profile_id: String,
    schema: String,
    table: String,
) -> Result<table_design::TableDesign, String> {
    table_design::fetch_table_design(&state, &profile_id, &schema, &table).await
}

#[tauri::command]
async fn list_db_privileges(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<models::DbPrivilegeList, String> {
    privileges::list_db_privileges(&state, &profile_id).await
}

#[tauri::command]
async fn list_routines(
    state: State<'_, AppState>,
    profile_id: String,
    schema: String,
) -> Result<Vec<models::RoutineMeta>, String> {
    routines::list_routines(&state, &profile_id, &schema).await
}

#[tauri::command]
async fn fetch_routine_ddl(
    state: State<'_, AppState>,
    profile_id: String,
    schema: String,
    name: String,
    kind: String,
    arguments: Option<String>,
) -> Result<String, String> {
    routines::fetch_routine_ddl(&state, &profile_id, &schema, &name, &kind, arguments).await
}

#[tauri::command]
async fn list_server_processes(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<models::ServerProcessList, String> {
    processes::list_server_processes(&state, &profile_id).await
}

/// terminate = false: 実行中のクエリだけ止める / true: 接続ごと切断する
#[tauri::command]
async fn kill_server_process(
    state: State<'_, AppState>,
    profile_id: String,
    process_id: i64,
    terminate: bool,
) -> Result<String, String> {
    processes::kill_server_process(&state, &profile_id, process_id, terminate).await
}

#[tauri::command]
async fn generate_sql_dump(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    tables: Vec<(String, String)>,
    include_structure: bool,
    include_data: bool,
    include_drop: bool,
    disable_fk: bool,
    wrap_transaction: bool,
    bulk_insert: bool,
    output_path: String,
) -> Result<String, String> {
    db::generate_sql_dump(
        &app,
        &state,
        &profile_id,
        tables,
        include_structure,
        include_data,
        include_drop,
        disable_fk,
        wrap_transaction,
        bulk_insert,
        output_path,
    )
    .await
}

#[tauri::command]
fn export_xlsx(
    path: String,
    sheets: Vec<XlsxSheetInput>,
    include_logical_headers: bool,
) -> Result<(), String> {
    export::export_xlsx(&path, &sheets, include_logical_headers)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSheetInput {
    sheet_title: String,
    result_id: String,
    logical_headers: Vec<String>,
}

/// Rust 側に保管している実行結果を Excel に保存する（画面から行を送らない）
#[tauri::command]
async fn export_xlsx_stored(
    path: String,
    sheets: Vec<StoredSheetInput>,
    include_logical_headers: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inputs = sheets
            .into_iter()
            .map(|s| {
                let (columns, column_types, rows) = result_store::columns_and_rows(&s.result_id)?;
                Ok(XlsxSheetInput {
                    sheet_title: s.sheet_title,
                    columns,
                    column_types,
                    logical_headers: s.logical_headers,
                    rows,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        export::export_xlsx(&path, &inputs, include_logical_headers)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rust 側に保管している実行結果を CSV / TSV に保存する（画面から行を送らない）
#[tauri::command]
async fn export_delimited_stored(path: String, result_id: String, is_tsv: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (columns, _, rows) = result_store::columns_and_rows(&result_id)?;
        export::export_delimited(&path, &columns, &rows, is_tsv)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn export_schema_doc_xlsx(
    path: String,
    db_name: String,
    tables: Vec<models::TableMeta>,
) -> Result<(), String> {
    export::export_schema_doc_xlsx(&path, &db_name, &tables)
}

#[tauri::command]
fn export_er_xlsx(
    path: String,
    db_name: String,
    tables: Vec<models::TableMeta>,
) -> Result<(), String> {
    export::export_er_xlsx(&path, &db_name, &tables)
}

#[tauri::command]
fn export_delimited(
    path: String,
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    is_tsv: bool,
) -> Result<(), String> {
    export::export_delimited(&path, &columns, &rows, is_tsv)
}

#[tauri::command]
fn get_file_size(path: String) -> Result<u64, String> {
    fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| format!("ファイル情報取得失敗: {e}"))
}

/// CSV / Excel 取り込み用にファイルを読む (CSV は文字コード判別、Excel は全シート)
#[tauri::command]
async fn load_import_file(path: String) -> Result<table_import::ImportSource, String> {
    tauri::async_runtime::spawn_blocking(move || table_import::load_import_file(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// 既存テーブルへ行をまとめて INSERT する (保護ロック中は拒否)
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn import_table_rows(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    job_id: String,
    schema: String,
    table: String,
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    skip_errors: bool,
) -> Result<table_import::ImportReport, String> {
    table_import::import_table_rows(
        &app, &state, &profile_id, &job_id, &schema, &table, columns, rows, skip_errors,
    )
    .await
}

#[tauri::command]
fn cancel_table_import(job_id: String) {
    table_import::cancel_import(&job_id);
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("ファイル読込失敗: {e}"))?;
    let slice = if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        &bytes[3..]
    } else {
        &bytes[..]
    };
    Ok(String::from_utf8_lossy(slice).to_string())
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    fs::write(&path, content).map_err(|e| format!("ファイル保存失敗: {e}"))
}

fn open_help_window(app: &AppHandle) -> Result<(), String> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    if let Some(win) = app.get_webview_window("help") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(app, "help", WebviewUrl::App("help.html".into()))
        .title("KiriSQL 操作ガイド")
        .inner_size(1080.0, 760.0)
        .min_inner_size(720.0, 520.0)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("ヘルプウィンドウを開けませんでした: {e}"))?;
    Ok(())
}

/// 起動スプラッシュ（小さな枠なしウィンドウ）を表示する。
/// メインウィンドウは tauri.conf.json で非表示のまま作られ、フロントの初回描画後に
/// `app_ready` で表示に切り替える。フロントが応答しない場合に備えて一定時間後にも必ず表示する。
fn open_splash_window(app: &AppHandle) {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    let version = app.package_info().version.to_string();
    let built = WebviewWindowBuilder::new(app, "splash", WebviewUrl::App("splash.html".into()))
        .title("KiriSQL")
        .initialization_script(&format!("window.__KIRISQL_VERSION__ = {:?};", version))
        .inner_size(480.0, 300.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        // 白いまま一瞬出るのを避けるため、ページの読み込みが済んでから表示する
        .visible(false)
        .on_page_load(|win, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = win.show();
            }
        })
        .build();
    match built {
        // Windows / Linux ではアプリメニューが全ウィンドウに付くので、スプラッシュからは外す
        Ok(win) => {
            let _ = win.remove_menu();
            place_splash_on_main_monitor(app, &win);
        }
        Err(_) => {
            reveal_main_window(app);
            return;
        }
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(10));
        reveal_main_window(&handle);
    });
}

/// メインウィンドウ（前回終了時の位置に復元済み）が出るモニターの中央へスプラッシュを移す。
/// `.center()` だけだと常にプライマリ（ノート PC 本体側）の画面に出てしまうため。
fn place_splash_on_main_monitor(app: &AppHandle, splash: &tauri::WebviewWindow) {
    use tauri::Manager;
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let (Ok(pos), Ok(size), Ok(scale)) = (
        main.outer_position(),
        main.outer_size(),
        main.scale_factor(),
    ) else {
        return;
    };
    let Ok(monitors) = main.available_monitors() else {
        return;
    };
    // モニター座標は OS ごとに単位が違う（macOS は論理座標が全画面共通、Windows / Linux は物理座標）
    let main_center = window_place::Point {
        x: pos.x as f64 + size.width as f64 / 2.0,
        y: pos.y as f64 + size.height as f64 / 2.0,
    };
    let screens: Vec<window_place::Screen> = monitors
        .iter()
        .map(|m| window_place::Screen {
            x: m.position().x as f64,
            y: m.position().y as f64,
            width: m.size().width as f64,
            height: m.size().height as f64,
            scale: m.scale_factor(),
        })
        .collect();
    let splash_size = window_place::Size {
        width: 480.0,
        height: 300.0,
    };
    if let Some(p) = window_place::centered_on_window_screen(
        &screens,
        main_center,
        scale,
        splash_size,
        cfg!(target_os = "macos"),
    ) {
        if cfg!(target_os = "macos") {
            let _ = splash.set_position(tauri::LogicalPosition::new(p.x, p.y));
        } else {
            let _ = splash.set_position(tauri::PhysicalPosition::new(
                p.x.round() as i32,
                p.y.round() as i32,
            ));
        }
    }
}

static MAIN_REVEALED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn reveal_main_window(app: &AppHandle) {
    use tauri::Manager;
    if MAIN_REVEALED.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

/// アップデートのインストール直前に呼ぶ。Windows はインストーラーがアプリを終了させ、
/// macOS は再起動が通常の終了処理を通らないため、ここでウィンドウ位置を保存しておく。
#[tauri::command]
fn save_window_state_now(app: AppHandle) {
    use tauri::Manager;
    if cfg!(target_os = "macos") {
        if let Some(win) = app.get_webview_window("main") {
            main_geometry::save(&win);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_window_state::AppHandleExt;
        let _ = app.save_window_state(
            tauri_plugin_window_state::StateFlags::all()
                - tauri_plugin_window_state::StateFlags::VISIBLE,
        );
    }
}

/// アップデート後の再起動。tauri の標準の再起動は macOS で `open -n -g`（裏で起動）を使うため、
/// 新しいウィンドウが最前面に来ない。macOS では `open -n` で前面に起動し直す。
#[tauri::command]
fn relaunch_app(app: AppHandle) {
    save_window_state_now(app.clone());
    #[cfg(target_os = "macos")]
    {
        let bundle = std::env::current_exe().ok().and_then(|exe| {
            let macos_dir = exe.parent()?;
            let contents = macos_dir.parent()?;
            let bundle = contents.parent()?;
            (macos_dir.ends_with("MacOS") && contents.ends_with("Contents"))
                .then(|| bundle.to_path_buf())
        });
        if let Some(bundle) = bundle {
            let launched = std::process::Command::new("/usr/bin/open")
                .arg("-n")
                .arg(&bundle)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if launched {
                app.exit(0);
                return;
            }
        }
    }
    app.request_restart();
}

/// フロントの初回描画が終わったら呼ばれ、スプラッシュを閉じてメインウィンドウを出す。
#[tauri::command]
fn app_ready(app: AppHandle) {
    reveal_main_window(&app);
}

#[tauri::command]
fn open_help_html(app: AppHandle) -> Result<(), String> {
    open_help_window(&app)
}

fn build_japanese_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let app_menu = SubmenuBuilder::new(app, "KiriSQL")
        .item(&PredefinedMenuItem::about(app, Some("KiriSQL について"), None)?)
        .item(&MenuItemBuilder::with_id("check_updates", "アップデートを確認...").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("open_settings", "設定...").accelerator("CmdOrCtrl+,").build(app)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some("KiriSQL を隠す"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("ほかを隠す"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("すべてを表示"))?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("KiriSQL を終了"))?)
        .build()?;

    let file_menu = SubmenuBuilder::new(app, "ファイル")
        .item(&MenuItemBuilder::with_id("new_sql", "新規SQLシート").accelerator("CmdOrCtrl+T").build(app)?)
        .item(&MenuItemBuilder::with_id("open_sql", "SQLファイルを開く...").accelerator("CmdOrCtrl+O").build(app)?)
        .item(&MenuItemBuilder::with_id("batch_run_files", "フォルダ / 大容量SQLを一括実行...").accelerator("CmdOrCtrl+Shift+O").build(app)?)
        .item(&MenuItemBuilder::with_id("save_sql", "SQLを保存...").accelerator("CmdOrCtrl+S").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("import_table_data", "CSV / Excel をテーブルに取り込み...").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("open_conn", "データベース接続設定...").accelerator("CmdOrCtrl+K").build(app)?)
        .item(&MenuItemBuilder::with_id("import_conn", "接続設定を読み込む (.kiri)...").build(app)?)
        .item(&MenuItemBuilder::with_id("export_conn", "接続設定を書き出す (.kiri)...").build(app)?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("ウィンドウを閉じる"))?)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "編集")
        .item(&PredefinedMenuItem::undo(app, Some("元に戻す"))?)
        .item(&PredefinedMenuItem::redo(app, Some("やり直す"))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("切り取り"))?)
        .item(&PredefinedMenuItem::copy(app, Some("コピー"))?)
        .item(&PredefinedMenuItem::paste(app, Some("ペースト"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("すべてを選択"))?)
        .separator()
        .item(&MenuItemBuilder::with_id("open_snippets", "よく使うSQL (スニペット)...").accelerator("CmdOrCtrl+J").build(app)?)
        .item(&MenuItemBuilder::with_id("save_snippet", "エディタのSQLをスニペットに保存...").accelerator("CmdOrCtrl+Shift+J").build(app)?)
        .build()?;

    let view_menu = SubmenuBuilder::new(app, "表示")
        .item(&MenuItemBuilder::with_id("search_tables", "全スキーマからテーブルを検索...").accelerator("CmdOrCtrl+P").build(app)?)
        .item(&MenuItemBuilder::with_id("toggle_tree", "データベースツリーの表示切替").accelerator("F12").build(app)?)
        .item(&MenuItemBuilder::with_id("open_er", "ER図タブを開く").accelerator("CmdOrCtrl+G").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("theme_system", "外観: OS設定に合わせる").build(app)?)
        .item(&MenuItemBuilder::with_id("theme_light", "外観: ライトモード").build(app)?)
        .item(&MenuItemBuilder::with_id("theme_dark", "外観: ダークモード").build(app)?)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, Some("フルスクリーン切替"))?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "ウィンドウ")
        .item(&PredefinedMenuItem::minimize(app, Some("しまう"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("拡大/縮小"))?)
        .build()?;

    let help_menu = SubmenuBuilder::new(app, "ヘルプ")
        .item(&MenuItemBuilder::with_id("help_guide", "KiriSQL 操作ガイド...").accelerator("F1").build(app)?)
        .build()?;

    MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri::Emitter;
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    // メインウィンドウの位置・サイズを覚えておき、次回も同じモニターに出す。
    // macOS は倍率の違うモニターをまたぐと plugin の復元がずれるので独自に論理座標で保存する（main_geometry）。
    // 表示状態は復元しない（スプラッシュの後で app_ready が出すため）。
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::new()
            .with_state_flags(
                tauri_plugin_window_state::StateFlags::all()
                    - tauri_plugin_window_state::StateFlags::VISIBLE,
            )
            .with_denylist(&["splash"])
            .build(),
    );
    builder
        .manage(AppState::new())
        .manage(share::PendingOpenFiles::default())
        .setup(|app| {
            use tauri::Manager;
            let menu = build_japanese_menu(app.handle())?;
            app.set_menu(menu)?;
            // Windows / Linux ではファイルをダブルクリックするとパスが起動引数で渡される
            app.state::<share::PendingOpenFiles>()
                .push_all(std::env::args().skip(1));
            if cfg!(target_os = "macos") {
                main_geometry::restore_and_track(app.handle());
            }
            open_splash_window(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "help_guide" {
                let _ = open_help_window(app);
            } else {
                let _ = app.emit("app-menu", id);
            }
        })
        .invoke_handler(tauri::generate_handler![
            write_clipboard_html,
            read_clipboard_text,
            copy_result,
            export_xlsx_stored,
            export_delimited_stored,
            load_profiles,
            import_legacy_profiles,
            save_profiles,
            load_history,
            load_snippets,
            save_snippets,
            connect_database,
            test_connection,
            load_app_settings,
            save_app_settings,
            check_onepassword,
            cancel_sql_batch,
            disconnect_database,
            close_tab_connection,
            refresh_schema,
            switch_schema,
            set_read_only,
            fetch_table_ddl,
            execute_sql_batch,
            resolve_sql_targets,
            preview_dml,
            list_sql_files_in_dir,
            stat_sql_files,
            execute_sql_files_batch,
            cancel_file_batch,
            execute_dml_batch,
            apply_result_edits,
            run_data_diff,
            cancel_data_diff,
            data_diff_sql_text,
            apply_data_diff,
            release_data_diff,
            execute_explain,
            list_server_processes,
            fetch_table_design,
            list_routines,
            list_db_privileges,
            fetch_routine_ddl,
            kill_server_process,
            generate_sql_dump,
            export_xlsx,
            export_schema_doc_xlsx,
            export_er_xlsx,
            export_delimited,
            get_file_size,
            read_text_file,
            load_import_file,
            import_table_rows,
            cancel_table_import,
            write_text_file,
            export_connection_file,
            read_connection_file,
            take_pending_open_files,
            open_help_html,
            app_ready,
            save_window_state_now,
            relaunch_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building KiriSQL Tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::Exit => {
                use tauri::Manager;
                let state = app_handle.state::<AppState>();
                tauri::async_runtime::block_on(db::disconnect_all(&state));
            }
            // macOS では Finder でダブルクリックしたファイルがこのイベントで届く（起動中・未起動とも）
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                use tauri::{Emitter, Manager};
                let paths = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().to_string());
                if app_handle.state::<share::PendingOpenFiles>().push_all(paths) {
                    let _ = app_handle.emit("open-kiri-files", ());
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.set_focus();
                    }
                }
            }
            _ => {}
        });
}
