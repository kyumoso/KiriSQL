import React, { useState } from "react";
import { CheckCircle2, KeyRound, Loader2, X, XCircle } from "lucide-react";
import { api } from "../api";
import type { AppSettings, OnePasswordCheck } from "../types";

interface SettingsModalProps {
  settings: AppSettings;
  /** 1Password の参照を使っている接続の数（連携をオフにするときの注意表示用） */
  onePasswordProfileCount: number;
  onSave: (next: AppSettings) => Promise<void>;
  onClose: () => void;
}

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; result: OnePasswordCheck }
  | { kind: "error"; message: string };

/** 環境設定ダイアログ（いまは 1Password 連携のみ） */
export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  onePasswordProfileCount,
  onSave,
  onClose,
}) => {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const op = draft.onePassword;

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
        <div className="settings-body">
          <section className="settings-section">
            <div className="settings-section-title">
              <KeyRound size={14} /> 1Password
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
