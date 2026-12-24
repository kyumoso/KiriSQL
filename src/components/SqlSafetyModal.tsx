import React from "react";
import { X } from "lucide-react";
import type { ConnectionProfile } from "../types";
import { ProfileBadge } from "./ProfileBadge";

interface SqlSafetyModalProps {
  profile: ConnectionProfile;
  reasons: string[];
  /** 実際に実行される文（エディタの全文ではない） */
  statements: string[];
  onCancel: () => void;
  onConfirm: () => void;
}

/** 危険 SQL / 本番更新の実行確認ダイアログ */
export const SqlSafetyModal: React.FC<SqlSafetyModalProps> = ({
  profile,
  reasons,
  statements,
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
          <ProfileBadge profile={profile} />
          <strong>{profile.name}</strong>
        </div>
        <div className="safety-banner">
          {reasons.map((r, i) => (
            <div key={i}>・{r}</div>
          ))}
        </div>
        <div className="safety-sql-label">実行されるSQL（{statements.length.toLocaleString()} 文）</div>
        <pre className="safety-sql-preview">
          {statements.map((s) => (s.endsWith(";") ? s : `${s};`)).join("\n\n")}
        </pre>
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
