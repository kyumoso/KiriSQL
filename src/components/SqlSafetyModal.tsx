import React from "react";
import { X } from "lucide-react";
import { ENV_META, type ConnectionProfile } from "../types";

interface SqlSafetyModalProps {
  profile: ConnectionProfile;
  reasons: string[];
  sql: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 危険 SQL / 本番更新の実行確認ダイアログ */
export const SqlSafetyModal: React.FC<SqlSafetyModalProps> = ({
  profile,
  reasons,
  sql,
  onCancel,
  onConfirm,
}) => (
  <div className="modal-backdrop" onClick={onCancel}>
    <div className="modal-card safety-modal" onClick={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <h3>実行確認 — {profile.name}</h3>
        <button className="icon-mini-btn" onClick={onCancel}>
          <X size={16} />
        </button>
      </div>
      <div className="safety-body">
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span className={`env-badge env-${profile.environment}`}>
            {ENV_META[profile.environment].label}
          </span>
          <strong>{profile.name}</strong>
        </div>
        <div className="safety-banner">
          {reasons.map((r, i) => (
            <div key={i}>・{r}</div>
          ))}
        </div>
        <pre className="safety-sql-preview">{sql}</pre>
      </div>
      <div className="modal-footer">
        <button className="btn-secondary" onClick={onCancel}>
          キャンセル
        </button>
        <button className="btn-danger" onClick={onConfirm}>
          確認して実行する
        </button>
      </div>
    </div>
  </div>
);
