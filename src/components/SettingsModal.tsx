import React, { useState } from "react";
import {
  CheckCircle2,
  Code2,
  Loader2,
  Palette,
  Tags,
  RefreshCw,
  SquarePen,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../api";
import { formatBasicSql } from "../excelClipboard";
import type { ThemeMode } from "../hooks/useThemeMode";
import { OnePasswordIcon } from "./OnePasswordIcon";
import {
  COLOR_KEYS,
  COLOR_NAMES,
  ENV_META,
  colorHex,
  type AppSettings,
  type KeywordCase,
  type OnePasswordCheck,
} from "../types";

export type SettingsCategory = "appearance" | "connections" | "editor" | "sql" | "updates" | "onePassword";
type Category = SettingsCategory;

const CATEGORIES: { id: Category; label: string; icon: React.ReactNode }[] = [
  { id: "appearance", label: "外観", icon: <Palette size={14} /> },
  { id: "connections", label: "識別カラー", icon: <Tags size={14} /> },
  { id: "editor", label: "エディタ", icon: <SquarePen size={14} /> },
  { id: "sql", label: "SQL", icon: <Code2 size={14} /> },
  { id: "updates", label: "アップデート", icon: <RefreshCw size={14} /> },
  { id: "onePassword", label: "1Password", icon: <OnePasswordIcon size={14} /> },
];

const THEME_OPTIONS: [ThemeMode, string][] = [
  ["system", "OS の設定に合わせる"],
  ["light", "ライト"],
  ["dark", "ダーク"],
];

const FONT_SIZES = [11, 12, 12.5, 13, 14, 15, 16, 18, 20];
const TAB_SIZES = [2, 4, 8];
const TIMEOUT_PRESETS = [0, 10, 30, 60, 300, 600];

const FORMAT_SAMPLE = "select id, name from users u where u.status = 'active' and u.age > 20 order by id";

/** 数値入力を整数に直す（空・不正なら fallback） */
function toInt(v: string, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

interface SettingsModalProps {
  settings: AppSettings;
  themeMode: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  /** 「今すぐ確認」（設定画面を閉じてから確認ダイアログを出す） */
  onCheckUpdates: () => void;
  /** 1Password の参照を使っている接続の数（連携をオフにするときの注意表示用） */
  onePasswordProfileCount: number;
  onSave: (next: AppSettings) => Promise<void>;
  onClose: () => void;
  /** 最初に開く分類 */
  initialCategory?: SettingsCategory;
}

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; result: OnePasswordCheck }
  | { kind: "error"; message: string };

/** 設定ダイアログ（メニュー「設定...」⌘,）。左で分類を選び、右で設定する */
export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  themeMode,
  onChangeTheme,
  onCheckUpdates,
  onePasswordProfileCount,
  onSave,
  onClose,
  initialCategory,
}) => {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [themeDraft, setThemeDraft] = useState<ThemeMode>(themeMode);
  const [category, setCategory] = useState<Category>(initialCategory ?? "appearance");
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const op = draft.onePassword;

  const patch = <K extends Exclude<keyof AppSettings, "onePassword">>(
    key: K,
    value: Partial<AppSettings[K]>
  ) => setDraft((d) => ({ ...d, [key]: { ...d[key], ...value } }));

  const updateOp = (patch: Partial<AppSettings["onePassword"]>) => {
    setDraft((d) => ({ ...d, onePassword: { ...d.onePassword, ...patch } }));
    if ("cliPath" in patch) setCheck({ kind: "idle" });
  };

  const runCheck = async () => {
    setCheck({ kind: "checking" });
    try {
      const result = await api.checkOnePassword(op.cliPath);
      setCheck({ kind: "ok", result });
    } catch (e) {
      setCheck({ kind: "error", message: String(e) });
    }
  };

  const browseCli = async () => {
    const picked = await api.openFileDialog([]);
    if (typeof picked === "string") updateOp({ cliPath: picked });
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(draft);
      if (themeDraft !== themeMode) onChangeTheme(themeDraft);
      onClose();
    } catch (e) {
      setSaveError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>設定</h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="settings-layout">
          <nav className="settings-nav">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                className={`settings-nav-item ${category === c.id ? "active" : ""}`}
                onClick={() => setCategory(c.id)}
              >
                {c.icon}
                {c.label}
              </button>
            ))}
          </nav>
          <div className="settings-body">
            {category === "appearance" && (
              <section className="settings-section">
                <div className="settings-section-title">
                  <Palette size={14} /> 外観
                </div>
                <div className="settings-radio-group">
                  {THEME_OPTIONS.map(([mode, label]) => (
                    <label key={mode} className="settings-check">
                      <input
                        type="radio"
                        name="settings-theme"
                        checked={themeDraft === mode}
                        onChange={() => setThemeDraft(mode)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <div className="form-hint">メニューの「表示」からも切り替えられます。</div>
              </section>
            )}

            {category === "connections" && (
              <section className="settings-section">
                <div className="settings-section-title">
                  <Tags size={14} /> 識別カラー
                </div>
                <div className="form-hint">
                  接続設定で識別カラーを「自動」にした接続は、環境区分ごとにここで決めた色になります。
                  接続一覧などの環境区分ラベルもこの色で表示されます。
                </div>
                <div className="color-label-table">
                  {(["dev", "staging", "prod"] as const).map((env) => (
                    <div key={env} className="color-label-row">
                      <span
                        className="env-badge color-label-env"
                        style={{ background: colorHex(draft.envColors[env]) }}
                      >
                        {ENV_META[env].label}
                      </span>
                      <div className="color-swatch-row">
                        {COLOR_KEYS.map((key) => (
                          <button
                            key={key}
                            type="button"
                            className={`color-swatch-btn ${draft.envColors[env] === key ? "selected" : ""}`}
                            title={COLOR_NAMES[key]}
                            onClick={() =>
                              setDraft((d) => ({ ...d, envColors: { ...d.envColors, [env]: key } }))
                            }
                          >
                            <span className="swatch-dot" style={{ backgroundColor: colorHex(key) }} />
                            <span>{COLOR_NAMES[key]}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {category === "editor" && (
              <section className="settings-section">
                <div className="settings-section-title">
                  <SquarePen size={14} /> SQLエディタ
                </div>
                <div className="form-row two-col">
                  <div>
                    <label>文字サイズ</label>
                    <select
                      value={draft.editor.fontSize}
                      onChange={(e) => patch("editor", { fontSize: Number(e.target.value) })}
                    >
                      {FONT_SIZES.map((n) => (
                        <option key={n} value={n}>
                          {n} px{n === 12.5 ? "（標準）" : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label>タブ幅（インデントの空白数）</label>
                    <select
                      value={draft.editor.tabSize}
                      onChange={(e) => patch("editor", { tabSize: Number(e.target.value) })}
                    >
                      {TAB_SIZES.map((n) => (
                        <option key={n} value={n}>
                          {n}
                          {n === 2 ? "（標準）" : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={draft.editor.lineWrapping}
                    onChange={(e) => patch("editor", { lineWrapping: e.target.checked })}
                  />
                  長い行を右端で折り返す
                </label>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={draft.editor.showRuler !== false}
                    onChange={(e) => patch("editor", { showRuler: e.target.checked })}
                  />
                  桁数ルーラーを表示する（....+....10 の目盛り）
                </label>
                <div
                  className="settings-editor-preview"
                  style={{ fontSize: `${draft.editor.fontSize}px`, tabSize: draft.editor.tabSize }}
                >
                  SELECT * FROM users WHERE id = 1;
                </div>
              </section>
            )}

            {category === "sql" && (
              <>
                <section className="settings-section">
                  <div className="settings-section-title">
                    <Code2 size={14} /> SQL整形 (F9)
                  </div>
                  <div className="form-row two-col">
                    <div>
                      <label>キーワード</label>
                      <select
                        value={draft.format.keywordCase}
                        onChange={(e) => patch("format", { keywordCase: e.target.value as KeywordCase })}
                      >
                        <option value="upper">大文字にする（SELECT）</option>
                        <option value="lower">小文字にする（select）</option>
                        <option value="keep">そのまま</option>
                      </select>
                    </div>
                    <div>
                      <label>AND / OR のインデント</label>
                      <select
                        value={draft.format.indentWidth}
                        onChange={(e) => patch("format", { indentWidth: Number(e.target.value) })}
                      >
                        {[2, 4].map((n) => (
                          <option key={n} value={n}>
                            空白 {n} 個
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <pre className="settings-format-preview">{formatBasicSql(FORMAT_SAMPLE, draft.format)}</pre>
                </section>

                <section className="settings-section">
                  <div className="settings-section-title">SQL実行</div>
                  <div className="form-row">
                    <label>タイムアウト（1 文あたり）</label>
                    <div className="settings-inline">
                      <select
                        value={TIMEOUT_PRESETS.includes(draft.execution.timeoutSecs) ? draft.execution.timeoutSecs : -1}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          patch("execution", { timeoutSecs: v < 0 ? 120 : v });
                        }}
                      >
                        <option value={0}>なし（終わるまで待つ）</option>
                        <option value={10}>10 秒</option>
                        <option value={30}>30 秒</option>
                        <option value={60}>1 分</option>
                        <option value={300}>5 分</option>
                        <option value={600}>10 分</option>
                        <option value={-1}>秒数を指定...</option>
                      </select>
                      {!TIMEOUT_PRESETS.includes(draft.execution.timeoutSecs) && (
                        <>
                          <input
                            type="number"
                            min={1}
                            max={86400}
                            className="settings-num"
                            value={draft.execution.timeoutSecs}
                            onChange={(e) =>
                              patch("execution", { timeoutSecs: toInt(e.target.value, draft.execution.timeoutSecs) })
                            }
                          />
                          秒
                        </>
                      )}
                    </div>
                  </div>
                  <div className="form-hint">
                    エディタからの実行（MySQL / PostgreSQL）で、指定の秒数を過ぎても終わらない文は待つのをやめ、
                    タブの接続をつなぎ直します。トランザクション中なら取り消されます。
                    サーバー側では処理が最後まで続く場合があるので、更新系の SQL は結果を確認してください。
                  </div>
                  <label className="settings-check">
                    <input
                      type="checkbox"
                      checked={draft.execution.confirmDmlEverywhere}
                      onChange={(e) => patch("execution", { confirmDmlEverywhere: e.target.checked })}
                    />
                    本番以外でも、UPDATE / DELETE の前に対象の行を確認する
                  </label>
                  <div className="form-hint">
                    本番の接続と、WHERE の無い UPDATE / DELETE では、この設定に関係なく確認します。
                  </div>
                </section>
              </>
            )}

            {category === "updates" && (
              <section className="settings-section">
                <div className="settings-section-title">
                  <RefreshCw size={14} /> アップデート
                </div>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={draft.updates.checkOnStartup}
                    onChange={(e) => patch("updates", { checkOnStartup: e.target.checked })}
                  />
                  起動時に新しいバージョンを確認する
                </label>
                <div className="form-hint">
                  新しいバージョンがあるときだけお知らせします。オフにしても、下のボタンやメニューからいつでも確認できます。
                </div>
                <div className="settings-check-row">
                  <button
                    className="btn-secondary"
                    onClick={() => {
                      onClose();
                      onCheckUpdates();
                    }}
                  >
                    今すぐ確認
                  </button>
                </div>
              </section>
            )}

            {category === "onePassword" && (
              <section className="settings-section">
                <div className="settings-section-title">
                  <OnePasswordIcon size={15} /> 1Password
                </div>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={op.enabled}
                    onChange={(e) => updateOp({ enabled: e.target.checked })}
                  />
                  1Password と連携する
                </label>
                <div className="form-hint">
                  オンにすると、接続設定のパスワード欄で「1Password」を選び、
                  <code>op://保管庫/アイテム/password</code> 形式の参照を指定できます。
                  パスワードは接続のたびに 1Password CLI で読み出し、KiriSQL には保存しません。
                </div>
                {!op.enabled && onePasswordProfileCount > 0 && (
                  <div className="settings-note">
                    1Password の参照を使っている接続が {onePasswordProfileCount} 件あります。
                    オフにしてもそれらの接続は引き続き 1Password から読み出します。
                  </div>
                )}

                {op.enabled && (
                  <>
                    <div className="form-row">
                      <label>1Password CLI (op) の場所</label>
                      <div className="inline-input-btn">
                        <input
                          value={op.cliPath}
                          spellCheck={false}
                          placeholder="空欄なら自動で探します（/opt/homebrew/bin/op など）"
                          onChange={(e) => updateOp({ cliPath: e.target.value })}
                        />
                        <button className="mini-pill" onClick={browseCli}>
                          参照...
                        </button>
                      </div>
                    </div>

                    <div className="settings-check-row">
                      <button
                        className="btn-secondary"
                        disabled={check.kind === "checking"}
                        onClick={runCheck}
                      >
                        連携を確認
                      </button>
                      {check.kind === "checking" && (
                        <span className="settings-check-status">
                          <Loader2 size={14} className="settings-spin" /> 確認中...（1Password アプリで承認してください）
                        </span>
                      )}
                      {check.kind === "ok" && (
                        <span className="settings-check-status ok">
                          <CheckCircle2 size={14} /> 連携できています（op {check.result.version}・保管庫{" "}
                          {check.result.vaults.length} 件）
                        </span>
                      )}
                    </div>
                    {check.kind === "ok" && (
                      <div className="form-hint">
                        使用中: <code>{check.result.cliPath}</code>
                        {check.result.vaults.length > 0 && <> ／ 保管庫: {check.result.vaults.join("、")}</>}
                      </div>
                    )}
                    {check.kind === "error" && (
                      <div className="settings-check-status error">
                        <XCircle size={14} /> <span className="settings-error-text">{check.message}</span>
                      </div>
                    )}

                    <div className="settings-steps">
                      <div className="settings-steps-title">はじめて使うとき</div>
                      <ol>
                        <li>1Password CLI をインストール（macOS: <code>brew install --cask 1password-cli</code>）</li>
                        <li>1Password アプリの「設定 → 開発者」で「1Password CLI と連携」をオン</li>
                        <li>上の「連携を確認」で、保管庫が表示されることを確認</li>
                        <li>
                          接続設定でパスワードを「1Password」にし、アイテムのフィールドを右クリック →
                          「シークレット参照をコピー」した値を貼り付け
                        </li>
                      </ol>
                    </div>
                  </>
                )}
              </section>
            )}
          </div>
        </div>
        {saveError && <div className="settings-check-status error settings-save-error">{saveError}</div>}
        <div className="modal-footer">
          <button className="btn-secondary" onClick={onClose}>
            キャンセル
          </button>
          <button className="btn-primary" disabled={saving} onClick={handleSave}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
};
