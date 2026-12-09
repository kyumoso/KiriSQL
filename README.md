# KiriSQL

macOS / Windows 対応のデスクトップ SQL クライアント（Tauri v2 + Rust + React + TypeScript）。

## ダウンロード

最新版のインストーラはこちらから直接ダウンロードできます。

| OS | ダウンロード |
| --- | --- |
| macOS（Apple Silicon / Intel 両対応） | [**KiriSQL_universal.dmg**](https://github.com/kyumoso/KiriSQL/releases/latest/download/KiriSQL_universal.dmg) |
| Windows（64bit） | [**KiriSQL_x64-setup.exe**](https://github.com/kyumoso/KiriSQL/releases/latest/download/KiriSQL_x64-setup.exe) |

過去のバージョンや更新内容は [Releases](https://github.com/kyumoso/KiriSQL/releases) をご覧ください。

> **macOS で初回起動時に警告が出る場合（未公証ビルド）**
> アプリを右クリックして「開く」を選ぶか、ターミナルで以下を実行してください。
> ```bash
> xattr -cr /Applications/KiriSQL.app
> ```

## 主な機能

- **マルチ DB ＋ SSH トンネル**：MySQL / MariaDB / PostgreSQL / SQLite 対応、環境バッジ（開発 / ステージング / 本番）＆読み取り専用保護ロック
- **1Password 連携**：パスワードの代わりに `op://保管庫/アイテム/フィールド` を指定すると、接続時に 1Password CLI で読み出し（KiriSQL には保存しない）
- **接続設定の共有（`.kiri`）**：選んだ接続設定をファイルに書き出してチームに配布。パスワードは含めず、読み込み時は同名の接続を「別名で追加 / 上書き / スキップ」から選択。ダブルクリック・ドラッグ&ドロップでも読み込み可能
- **SQL エディタ＆結果グリッド**：CodeMirror 6 によるカラム・テーブル補完、バインド変数入力、危険 SQL 実行確認、セル範囲選択の自動集計、Excel コピー＆インライン編集
- **全スキーマ横断テーブル検索（`⌘P` / `Ctrl+P`）**：接続中の全 DB・全スキーマからテーブル名・論理名・カラム名で高速検索
- **テーブルエディタ**：データ閲覧・WHERE 補完・カラム／インデックス／外部キー／トリガー／DDL 表示
- **ER 図ビュー＆エクスポート**：無限パン＆ズーム、左下ミニマップ、参照先／参照元ハイライト、HTML・Excel（`.xlsx`）・SVG 出力
- **スキーマ定義書＆各種ツール**：テーブル定義書（Excel / Markdown / HTML）、データ差分比較＋同期 SQL、移行 DDL、ダミーデータ生成、SQL 比較実行、SQL ダンプ、CSV ⇔ INSERT 変換、フォルダ一括実行
- **OS 外観連動＆自動アップデート**：ライト／ダークモードの OS 自動追従、`tauri-plugin-updater` によるアプリ内アップデート

## 開発・ローカルビルド

必要環境：Node.js 20+、Rust（`cargo`）、Tauri v2 CLI

```bash
npm install
npm run tauri dev
```

macOS 向け本番ビルド（`/Applications/KiriSQL.app` へ自動配置）：

```bash
./build.sh
```

## リリース＆自動アップデート配信手順

1. 初回のみ署名鍵を作成します（秘密鍵はリポジトリにコミットしないでください）。
   ```bash
   npx tauri signer generate -w ~/.tauri/kirisql.key
   ```
2. 生成された公開鍵（`~/.tauri/kirisql.key.pub` の中身）と配信エンドポイントを `src-tauri/tauri.conf.json` の `plugins.updater` に設定します。
3. GitHub リポジトリの **Settings → Secrets and variables → Actions** に以下を登録します。
   - `TAURI_SIGNING_PRIVATE_KEY`：`~/.tauri/kirisql.key` の中身
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：鍵作成時に設定したパスワード（空の場合は未設定でも可）
4. `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` のバージョンを更新した PR を main にマージすると、GitHub Actions がそのバージョンのタグ（例：`v1.0.1`）がまだ無い場合に限り、タグを作成して macOS（`.dmg`）・Windows（`.exe`）・`latest.json` を自動ビルドし Releases に公開します。バージョンを上げていないマージではリリースは走りません（手動でタグを push しても実行できます）。
