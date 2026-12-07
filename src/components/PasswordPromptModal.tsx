import React, { useState } from "react";
import { X } from "lucide-react";
import { ENV_META, type ConnectionProfile } from "../types";

interface PasswordPromptModalProps {
  profile: ConnectionProfile;
  /** save: このパスワードを保存して次回から尋ねないようにする */
  onSubmit: (password: string, save: boolean) => void;
  onCancel: () => void;
}

/** パスワード未保存の接続で、接続時にパスワードを尋ねるダイアログ */
export const PasswordPromptModal: React.FC<PasswordPromptModalProps> = ({
  profile,
  onSubmit,
  onCancel,
}) => {
  const [draft, setDraft] = useState<string>("");
  const [save, setSave] = useState(false);

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-card pwd-prompt-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>パスワード入力</h3>
          <button className="icon-mini-btn" onClick={onCancel}>
            <X size={16} />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit(draft, save);
          }}
        >
          <div className="pwd-prompt-body">
            <div className="pwd-prompt-meta">
              <span className={`env-badge env-${profile.environment}`}>
                {ENV_META[profile.environment].label}
              </span>
              <strong>{profile.name}</strong>
            </div>
            <div className="pwd-prompt-sub">
              {profile.username}@{profile.host}:{profile.port}
            </div>
            <div className="form-row">
              <label>
                {save
                  ? "パスワード（OS のキーチェーン / 資格情報マネージャーに保存します）"
                  : "パスワード（この接続中のみメモリに保持し、保存しません）"}
              </label>
              <input
                type="password"
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
            </div>
            <label className="pwd-prompt-save">
              <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
              このパスワードを保存して次回から入力しない
            </label>
          </div>
          <div className="modal-footer">
            <button type="button" className="btn-secondary" onClick={onCancel}>
              キャンセル
            </button>
            <button type="submit" className="btn-primary">
              接続
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
