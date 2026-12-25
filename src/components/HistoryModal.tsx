import React, { useMemo, useState } from "react";
import { Copy, FilePlus, Search, X } from "lucide-react";
import type { HistoryEntry } from "../types";

interface HistoryModalProps {
  items: HistoryEntry[];
  onClose: () => void;
  /** 履歴の SQL を新規タブで開く */
  onOpenSql: (sql: string) => void;
  onToast: (msg: string) => void;
}

/** 空白で区切った語をすべて含む履歴だけを残す（大文字・小文字は区別しない） */
function filterHistory(items: HistoryEntry[], query: string, profileName: string, errorsOnly: boolean): HistoryEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((h) => {
    if (profileName && h.profileName !== profileName) return false;
    if (errorsOnly && !h.isError) return false;
    if (words.length === 0) return true;
    const text = `${h.sql}\n${h.status}\n${h.profileName}\n${h.timestamp}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export const HistoryModal: React.FC<HistoryModalProps> = ({ items, onClose, onOpenSql, onToast }) => {
  const [query, setQuery] = useState("");
  const [profileName, setProfileName] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);

  const profileNames = useMemo(() => Array.from(new Set(items.map((h) => h.profileName))), [items]);
  const shown = useMemo(
    () => filterHistory(items, query, profileName, errorsOnly),
    [items, query, profileName, errorsOnly]
  );

  const open = (h: HistoryEntry) => {
    onOpenSql(h.sql);
    onClose();
  };
  const copy = async (h: HistoryEntry) => {
    try {
      await navigator.clipboard.writeText(h.sql);
      onToast("履歴の SQL をコピーしました");
    } catch (e) {
      onToast(`クリップボードへのコピーに失敗しました: ${String(e)}`);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card history-modal">
        <div className="modal-header">
          <h3>
            SQL 実行履歴 ({shown.length === items.length ? "" : `${shown.length} / `}
            {items.length} 件)
          </h3>
          <button className="icon-mini-btn" title="閉じる" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="history-filter">
          <label className="history-search">
            <Search size={13} />
            <input
              type="text"
              autoFocus
              value={query}
              placeholder="SQL を検索（空白で区切るとすべてを含むもの）"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
                if (query) setQuery("");
                else onClose();
              }}
            />
          </label>
          <select value={profileName} title="接続で絞り込み" onChange={(e) => setProfileName(e.target.value)}>
            <option value="">すべての接続</option>
            {profileNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <label className="history-errors">
            <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} />
            エラーのみ
          </label>
        </div>
        <div className="history-list">
          {shown.length === 0 ? (
            <div className="inspector-empty">
              {items.length === 0 ? "実行履歴はまだありません。" : "条件に合う履歴はありません。"}
            </div>
          ) : (
            shown.map((h) => (
              <div
                key={h.id}
                className={`history-item ${h.isError ? "err" : ""}`}
                title="ダブルクリックで新規タブに開く"
                onDoubleClick={() => open(h)}
              >
                <div className="history-meta">
                  <span>{h.timestamp}</span>
                  <span>{h.profileName}</span>
                  <span className="history-status">{h.status}</span>
                  <span className="history-actions">
                    <button className="icon-mini-btn" title="SQL をコピー" onClick={() => void copy(h)}>
                      <Copy size={13} />
                    </button>
                    <button className="icon-mini-btn" title="新規タブで開く" onClick={() => open(h)}>
                      <FilePlus size={13} />
                    </button>
                  </span>
                </div>
                <pre className="history-sql">{h.sql}</pre>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
