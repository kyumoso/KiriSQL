import React from "react";
import { LoaderCircle, X } from "lucide-react";
import type { DmlPreviewState } from "../hooks/useSqlExecution";
import type { ConnectionProfile, DmlPreviewItem } from "../types";
import { ProfileBadge } from "./ProfileBadge";

interface SqlSafetyModalProps {
  profile: ConnectionProfile;
  reasons: string[];
  /** 実際に実行される文（エディタの全文ではない） */
  statements: string[];
  /** UPDATE / DELETE の対象になる行（無ければ null） */
  preview: DmlPreviewState | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 危険 SQL / 本番更新の実行確認ダイアログ */
export const SqlSafetyModal: React.FC<SqlSafetyModalProps> = ({
  profile,
  reasons,
  statements,
  preview,
  onCancel,
  onConfirm,
}) => (
  <div className="modal-backdrop" onClick={onCancel}>
    <div
      className={`modal-card safety-modal ${preview ? "with-preview" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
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
        {preview && <AffectedRows preview={preview} multiple={statements.length > 1} />}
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

/** UPDATE / DELETE の対象になる行の件数と、先頭の数行 */
function AffectedRows({ preview, multiple }: { preview: DmlPreviewState; multiple: boolean }) {
  if (preview.status === "loading") {
    return (
      <div className="affected-loading">
        <LoaderCircle size={14} className="spin" /> 対象になる行を数えています...
      </div>
    );
  }
  if (preview.status === "error") {
    return <div className="affected-na">対象になる行を確認できませんでした: {preview.message}</div>;
  }
  const { items, skipped } = preview.result;
  return (
    <div className="affected-list">
      {items.map((it) => (
        <AffectedItem key={it.statementIndex} item={it} showNumber={multiple} />
      ))}
      {skipped > 0 && (
        <div className="affected-na">ほかに {skipped.toLocaleString()} 件の UPDATE / DELETE があります（未確認）</div>
      )}
    </div>
  );
}

function AffectedItem({ item, showNumber }: { item: DmlPreviewItem; showNumber: boolean }) {
  const verb = item.kind === "delete" ? "削除" : "更新";
  const changed = new Set(item.changedColumns.map((c) => c.toLowerCase()));
  const notes = [
    item.joined && "結合したあとの行数です。同じ行が重なると、実際の件数はこれより少なくなります",
    item.limited && "LIMIT 付きの文です。並び順の指定によっては、実際の対象が下の行と違うことがあります",
    item.afterWrites && "前にある文を実行する前の状態で数えています",
  ].filter(Boolean);
  return (
    <div className={`affected-item ${item.kind}`}>
      <div className="affected-head">
        {showNumber && <span className="affected-no">{item.statementIndex + 1} 文目</span>}
        {item.count !== null ? (
          <span>
            {verb}の対象 <strong>{item.count.toLocaleString()}</strong> 行
          </span>
        ) : (
          <span>{verb}の対象は確認できませんでした</span>
        )}
        {item.count !== null && item.rows.length > 0 && item.rows.length < item.count && (
          <span className="affected-sub">先頭の {item.rows.length} 行を表示</span>
        )}
      </div>
      {item.unavailable && <div className="affected-na">{item.unavailable}</div>}
      {item.rows.length > 0 && (
        <div className="affected-rows">
          <table className="kiri-grid">
            <thead>
              <tr>
                {item.columns.map((c, i) => (
                  <th key={i} className={changed.has(c.toLowerCase()) ? "affected-changed" : ""}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {item.rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((v, ci) => (
                    <td
                      key={ci}
                      className={`${v === null ? "cell-null" : ""} ${
                        changed.has(item.columns[ci].toLowerCase()) ? "affected-changed" : ""
                      }`}
                      title={v ?? undefined}
                    >
                      {v ?? "(NULL)"}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {item.rows.length > 0 && item.kind === "update" && changed.size > 0 && (
        <div className="affected-sub">値は更新前のものです。色の付いた列が書き換わります</div>
      )}
      {notes.map((n, i) => (
        <div key={i} className="affected-sub">
          {n}
        </div>
      ))}
    </div>
  );
}
