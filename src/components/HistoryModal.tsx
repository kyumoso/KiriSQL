import React from "react";
import { X } from "lucide-react";
import type { HistoryEntry } from "../types";

interface HistoryModalProps {
  items: HistoryEntry[];
  onClose: () => void;
  /** 履歴行のダブルクリックで、その SQL を新規タブで開く */
  onOpenSql: (sql: string) => void;
}

export const HistoryModal: React.FC<HistoryModalProps> = ({ items, onClose, onOpenSql }) => (
  <div className="modal-backdrop">
    <div className="modal-card history-modal">
      <div className="modal-header">
        <h3>SQL 実行履歴 ({items.length} 件)</h3>
        <button className="icon-mini-btn" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="history-list">
        {items.length === 0 ? (
          <div className="inspector-empty">実行履歴はまだありません。</div>
        ) : (
          items.map((h) => (
            <div
              key={h.id}
              className={`history-item ${h.isError ? "err" : ""}`}
              onDoubleClick={() => {
                onOpenSql(h.sql);
                onClose();
              }}
            >
              <div className="history-meta">
                <span>{h.timestamp}</span>
                <span>{h.profileName}</span>
                <span>{h.status}</span>
              </div>
              <pre className="history-sql">{h.sql}</pre>
            </div>
          ))
        )}
      </div>
    </div>
  </div>
);
