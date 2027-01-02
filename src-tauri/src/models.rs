use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DbEngine {
    Mysql,
    Postgresql,
    Sqlite,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EnvTag {
    Dev,
    Staging,
    Prod,
}

impl Default for EnvTag {
    fn default() -> Self {
        EnvTag::Dev
    }
}

/// MySQL / PostgreSQL 接続の TLS（暗号化）の扱い
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TlsMode {
    /// TLS で暗号化するが証明書は検証しない（自己署名の開発 DB でもつながる）。
    /// サーバーが TLS に対応していないときは allow_tls_fallback と本番ガードに従う。
    #[default]
    NoVerify,
    /// サーバー証明書が信頼できる認証局 (CA) の発行で、ホスト名が接続先と一致するか検証する。
    /// （ホスト名を見ない「CA のみ検証」は、sqlx 0.8 と新しい rustls の組み合わせでは
    /// ホスト名不一致を許容できず機能しないため用意していない）
    Verify,
}

impl TlsMode {
    pub fn verifies(self) -> bool {
        !matches!(self, TlsMode::NoVerify)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub engine: DbEngine,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub save_password: bool,
    #[serde(default)]
    pub sqlite_path: String,
    #[serde(default)]
    pub is_read_only: bool,
    #[serde(default)]
    pub environment: EnvTag,
    #[serde(default)]
    pub color_tag: String,
    #[serde(default)]
    pub use_ssh_tunnel: bool,
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default)]
    pub ssh_port: u16,
    #[serde(default)]
    pub ssh_user: String,
    #[serde(default)]
    pub ssh_identity_file: String,
    /// TLS ハンドシェイクに失敗したとき、暗号化なしで再接続してよいか。
    /// 既存の接続設定（項目なし）は従来どおり許可。本番 (prod) タグでは常に再接続しない。
    #[serde(default = "default_true")]
    pub allow_tls_fallback: bool,
    /// 証明書の検証方法。既存の接続設定（項目なし）は「検証しない」。
    #[serde(default)]
    pub tls_mode: TlsMode,
    /// 証明書の検証に使う CA 証明書ファイル (PEM)。空なら OS が信頼する認証局を使う。
    #[serde(default)]
    pub tls_ca_file: String,
    /// 1Password のシークレット参照 (op://保管庫/アイテム/フィールド)。
    /// 空でなければ接続のたびに 1Password CLI でパスワードを読み出し、パスワード欄は使わない。
    #[serde(default)]
    pub one_password_ref: String,
    /// 接続一覧で入れるフォルダ名。空ならフォルダに入れない（一覧の直下）。
    #[serde(default)]
    pub folder: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub default_value: Option<String>,
    pub is_primary_key: bool,
    pub logical_comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyMeta {
    pub constraint_name: String,
    pub source_column: String,
    pub target_table: String,
    pub target_column: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMeta {
    pub schema: String,
    pub name: String,
    pub table_type: String, // "TABLE" or "VIEW"
    pub logical_comment: Option<String>,
    pub columns: Vec<ColumnMeta>,
    pub foreign_keys: Vec<ForeignKeyMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexMeta {
    pub schema: String,
    pub table_name: String,
    pub name: String,
    pub columns: Vec<String>,
    pub is_unique: bool,
    pub ddl: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerMeta {
    pub schema: String,
    pub table_name: String,
    pub name: String,
    pub timing: String,
    pub event: String,
    pub ddl: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaSnapshot {
    pub profile_id: String,
    pub active_schema: String,
    pub available_schemas: Vec<String>,
    pub tables: Vec<TableMeta>,
    #[serde(default)]
    pub indexes: Vec<IndexMeta>,
    #[serde(default)]
    pub triggers: Vec<TriggerMeta>,
    pub is_read_only: bool,
    /// TLS に失敗し暗号化なしで接続している場合 true（UI で警告表示する）
    #[serde(default)]
    pub tls_disabled: bool,
}

/// 結果の行。画面へ送るのと同じ行を、コピー・ファイル出力のために Rust 側でも持ち続ける（result_store.rs）。
/// 行をコピーせずに共有できるよう Arc で包む。JSON では今までどおりただの配列になる。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SharedRows(pub std::sync::Arc<Vec<Vec<Option<String>>>>);

impl From<Vec<Vec<Option<String>>>> for SharedRows {
    fn from(v: Vec<Vec<Option<String>>>) -> Self {
        SharedRows(std::sync::Arc::new(v))
    }
}

impl std::ops::Deref for SharedRows {
    type Target = Vec<Vec<Option<String>>>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for SharedRows {
    fn deref_mut(&mut self) -> &mut Self::Target {
        std::sync::Arc::make_mut(&mut self.0)
    }
}

impl Serialize for SharedRows {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.0.as_ref().serialize(s)
    }
}

impl<'de> Deserialize<'de> for SharedRows {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Vec::<Vec<Option<String>>>::deserialize(d)?.into())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: SharedRows,
    pub affected_rows: Option<u64>,
    pub status_message: String,
    pub execution_time_ms: f64,
    pub is_error: bool,
    #[serde(default)]
    pub truncated: bool,
    /// 列ごとの DB 上の型名（"VARCHAR" "INT4" など。分からない列は空文字）。
    /// 結果表の右寄せや、コピー時に値を数値として扱うかの判定に使う
    #[serde(default)]
    pub column_types: Vec<String>,
}

/// EXPLAIN の結果。従来の表形式に加えて、MySQL / PostgreSQL では JSON 形式の実行計画も返す
/// （フロントエンドでツリー表示に使う）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainResult {
    #[serde(flatten)]
    pub result: QueryResult,
    /// "mysql" | "postgresql"。JSON 計画が取れなかった場合は None
    #[serde(default)]
    pub plan_format: Option<String>,
    #[serde(default)]
    pub plan_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlErrorLocation {
    pub line_number: usize,
    pub line_start: usize,
    pub line_end: usize,
    pub token_start: Option<usize>,
    pub token_end: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchStatementItem {
    pub sql: String,
    pub preview: String,
    pub result: QueryResult,
    /// 行を Rust 側にも保管しているときの ID（result_store.rs。コピー・ファイル出力で行を送り返さずに済む）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_id: Option<String>,
    /// 実行したときの DB / スキーマ（結果を編集するとき、どのテーブルの行かを決めるのに使う）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchExecutionResponse {
    pub items: Vec<BatchStatementItem>,
    pub total_ms: f64,
    pub first_error: Option<SqlErrorLocation>,
    #[serde(default)]
    pub total_statements: usize,
    #[serde(default)]
    pub stopped_at_index: Option<usize>,
    #[serde(default)]
    pub in_transaction: bool,
    /// Authoritative transaction state: `"open"`, `"closed"`, or `"unknown"`.
    #[serde(default)]
    pub transaction_state: String,
    #[serde(default)]
    pub auto_rolled_back: bool,
    #[serde(default)]
    pub aborted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileEntry {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchItemSummary {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    /// `"ok"` | `"error"` | `"pending"` | `"aborted"`
    pub status: String,
    pub statements_total: usize,
    pub statements_executed: usize,
    pub affected_rows: u64,
    pub elapsed_ms: f64,
    pub stopped_at_statement: Option<usize>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchProgressEvent {
    pub job_id: String,
    pub current_file_index: usize,
    pub total_files: usize,
    pub current_file_name: String,
    pub current_stmt_index: usize,
    pub total_stmts_in_file: usize,
    pub preview: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchExecutionResponse {
    pub files: Vec<FileBatchItemSummary>,
    pub total_ms: f64,
    pub total_affected_rows: u64,
    pub stopped_at_file_index: Option<usize>,
    pub stopped_at_statement: Option<usize>,
    pub in_transaction: bool,
    /// `"open"` | `"closed"` | `"unknown"`
    pub transaction_state: String,
    pub auto_rolled_back: bool,
    pub aborted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlProgressEvent {
    pub tab_id: String,
    pub current_index: usize,
    pub total_count: usize,
    pub preview: String,
    pub completed_logs: Vec<String>,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DumpProgressEvent {
    pub current_index: usize,
    pub total_tables: usize,
    pub current_table: String,
    pub exported_rows: usize,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmlProgressEvent {
    pub job_id: String,
    pub current_index: usize,
    pub total_count: usize,
    pub preview: String,
    pub done: bool,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    /// 最後に実行した時刻
    pub timestamp: String,
    pub profile_name: String,
    /// 接続の ID（v1.3.6 までの履歴には無い）
    #[serde(default)]
    pub profile_id: Option<String>,
    /// 実行したときの DB（PostgreSQL はスキーマ）。v1.3.6 までの履歴には無い
    #[serde(default)]
    pub schema: Option<String>,
    /// 同じ接続・同じ DB で、同じ SQL を実行した回数
    #[serde(default = "one")]
    pub run_count: u32,
    pub engine: DbEngine,
    pub sql: String,
    pub status: String,
    pub is_error: bool,
    pub execution_time_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetInput {
    pub sheet_title: String,
    pub columns: Vec<String>,
    /// 列の型名（分からなければ空）。文字列型の列は数字だけの値でも文字列で書く
    #[serde(default)]
    pub column_types: Vec<String>,
    pub logical_headers: Vec<String>,
    pub rows: SharedRows,
}

/// サーバー上の接続（MySQL: PROCESSLIST の1行 / PostgreSQL: pg_stat_activity の1行）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProcess {
    /// MySQL: 接続ID / PostgreSQL: PID
    pub id: i64,
    pub user: String,
    pub host: String,
    pub database: Option<String>,
    /// MySQL: Command 列 (Query / Sleep ...) / PostgreSQL: state (active / idle ...)
    pub command: String,
    /// MySQL: State 列 / PostgreSQL: 待機イベント
    pub state: Option<String>,
    /// 今の状態になってからの秒数
    pub time_sec: Option<i64>,
    pub query: Option<String>,
    /// PostgreSQL: application_name
    pub application: Option<String>,
    /// 何もしていない接続（MySQL: Sleep / PostgreSQL: idle）
    pub is_idle: bool,
    /// 一覧の取得に使った接続そのもの
    pub is_self: bool,
    /// このアプリのタブ接続なら、そのタブID
    pub tab_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProcessList {
    pub processes: Vec<ServerProcess>,
    /// 取得時点の保護ロック状態（ON なら停止ボタンを出さない）
    pub is_read_only: bool,
}

/// ストアドプロシージャ・関数・シーケンス（サイドバーの一覧用）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineMeta {
    pub schema: String,
    pub name: String,
    /// "PROCEDURE" / "FUNCTION" / "SEQUENCE"
    pub kind: String,
    /// PostgreSQL の引数（同名の関数を見分けるのにも使う）。MySQL は None
    pub arguments: Option<String>,
    /// 関数の戻り値の型
    pub returns: Option<String>,
    pub comment: Option<String>,
}

/// ユーザー（PostgreSQL はロール）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbUser {
    pub name: String,
    /// MySQL の接続元ホスト（PostgreSQL・MariaDB のロールは None）
    pub host: Option<String>,
    /// SUPERUSER / ログイン不可 / ロック中 など
    pub attributes: Vec<String>,
    /// 所属するロール（PostgreSQL）
    pub member_of: Vec<String>,
}

/// 1 つの対象に対する、あるユーザーの権限
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbGrant {
    /// ユーザー表示名（MySQL は user@host）
    pub grantee: String,
    /// GLOBAL / DATABASE / SCHEMA / TABLE / VIEW / SEQUENCE / COLUMN
    pub level: String,
    /// 対象（schema.table など。GLOBAL は空）
    pub object: String,
    pub privileges: Vec<String>,
    /// WITH GRANT OPTION 付きか
    pub grantable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbPrivilegeList {
    pub users: Vec<DbUser>,
    pub grants: Vec<DbGrant>,
    /// 権限不足で一部しか見えないときなどの注記
    pub notes: Vec<String>,
    pub truncated: bool,
}
