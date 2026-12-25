import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Copy, CornerDownLeft, FilePlus, Search, X } from "lucide-react";
import {
  filterHistory,
  historyConnKey,
  parseHistoryQuery,
  splitMatches,
  type HistoryFilter,
  type HistoryKind,
  type HistoryOutcome,
  type HistoryPeriod,
} from "../historySearch";
import type { ConnectionProfile, HistoryEntry } from "../types";

interface HistoryModalProps {
  items: HistoryEntry[];
  profiles: ConnectionProfile[];
  /** 開いたときは、この接続の履歴だけを表示する */
  activeProfileId: string | null;
  onClose: () => void;
  onOpenSql: (sql: string) => void;
  /** いまのエディターのカーソル位置に差し込む */
  onInsertSql: (sql: string) => void;
  onToast: (msg: string) => void;
}

/** 一覧に出す SQL の文字数。全文は右側に出す */
const LIST_SQL_CHARS = 300;
/** 「すべてのDB」の値（DB 名とぶつからないもの） */
const ALL_SCHEMAS = "\u0000all";

function Highlighted({ text, words }: { text: string; words: string[] }) {
  return (
    <>
      {splitMatches(text, words).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text))}
    </>
  );
}

export const HistoryModal: React.FC<HistoryModalProps> = ({
  items,
  profiles,
  activeProfileId,
  onClose,
  onOpenSql,
  onInsertSql,
  onToast,
}) => {
  const [filter, setFilter] = useState<HistoryFilter>({
    query: "",
    conn: activeProfileId ?? "",
    schema: null,
    period: "all",
    kind: "all",
    outcome: "all",
  });
  const patch = (p: Partial<HistoryFilter>) => setFilter((f) => ({ ...f, ...p }));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const applied = useDeferredValue(filter);
  const shown = useMemo(() => filterHistory(items, applied, profiles, new Date()), [items, applied, profiles]);
  const words = useMemo(() => parseHistoryQuery(applied.query).include, [applied.query]);

  const conns = useMemo(() => {
    const m = new Map<string, string>();
    const active = profiles.find((p) => p.id === activeProfileId);
    if (active) m.set(active.id, active.name);
    for (const h of items) {
      const key = historyConnKey(h, profiles);
      // 接続の名前を変えたときは、いまの名前で出す
      if (!m.has(key)) m.set(key, profiles.find((p) => p.id === key)?.name ?? h.profileName);
    }
    return Array.from(m);
  }, [items, profiles, activeProfileId]);

  const schemas = useMemo(() => {
    const inConn = items.filter((h) => !filter.conn || historyConnKey(h, profiles) === filter.conn);
    return Array.from(new Set(inConn.map((h) => h.schema ?? ""))).sort();
  }, [items, profiles, filter.conn]);

  const selIndex = Math.max(0, shown.findIndex((h) => h.id === selectedId));
  const selected = shown[selIndex] ?? null;

  useEffect(() => {
    listRef.current?.querySelector(".history-item.selected")?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  const open = (h: HistoryEntry) => {
    onOpenSql(h.sql);
    onClose();
  };
  const insert = (h: HistoryEntry) => {
    onClose();
    onInsertSql(h.sql);
  };
  const copy = async (h: HistoryEntry) => {
    try {
      await navigator.clipboard.writeText(h.sql);
      onToast("履歴のSQLをコピーしました");
    } catch (e) {
      onToast(`クリップボードへのコピーに失敗しました: ${String(e)}`);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // 日本語の変換中のキーは、変換の操作に任せる
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const tag = (e.target as HTMLElement).tagName;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (filter.query) patch({ query: "" });
      else onClose();
    } else if (tag === "SELECT" || tag === "BUTTON") {
      return;
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = shown[Math.min(shown.length - 1, Math.max(0, selIndex + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) setSelectedId(next.id);
    } else if (e.key === "Enter" && selected) {
      e.preventDefault();
      insert(selected);
    }
  };

  const scopedToActive = !!activeProfileId && filter.conn === activeProfileId;

  return (
    <div className="modal-backdrop">
      <div className="modal-card history-modal" onKeyDown={onKeyDown}>
        <div className="modal-header">
          <h3>
            SQL履歴（{shown.length === items.length ? "" : `${shown.length.toLocaleString()} / `}
            {items.length.toLocaleString()} 件）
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
              value={filter.query}
              placeholder="SQLを検索（空白区切りですべて含む、-語 で除外）"
              onChange={(e) => patch({ query: e.target.value })}
            />
          </label>
          {activeProfileId && (
            <button
              className="btn-secondary"
              onClick={() => patch({ conn: scopedToActive ? "" : activeProfileId, schema: null })}
            >
              {scopedToActive ? "すべての接続を見る" : "今の接続だけ見る"}
            </button>
          )}
        </div>
        <div className="history-filter">
          <select
            aria-label="接続"
            value={filter.conn}
            onChange={(e) => patch({ conn: e.target.value, schema: null })}
          >
            <option value="">すべての接続</option>
            {conns.map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="DB"
            value={filter.schema ?? ALL_SCHEMAS}
            onChange={(e) => patch({ schema: e.target.value === ALL_SCHEMAS ? null : e.target.value })}
          >
            <option value={ALL_SCHEMAS}>すべてのDB</option>
            {schemas.map((s) => (
              <option key={s} value={s}>
                {s || "（DB名の記録なし）"}
              </option>
            ))}
          </select>
          <select
            aria-label="期間"
            value={filter.period}
            onChange={(e) => patch({ period: e.target.value as HistoryPeriod })}
          >
            <option value="all">すべての期間</option>
            <option value="today">今日</option>
            <option value="7d">7日以内</option>
            <option value="30d">30日以内</option>
          </select>
          <select
            aria-label="種類"
            value={filter.kind}
            onChange={(e) => patch({ kind: e.target.value as HistoryKind | "all" })}
          >
            <option value="all">すべての種類</option>
            <option value="read">参照（SELECT など）</option>
            <option value="write">更新（INSERT / UPDATE / DELETE など）</option>
            <option value="ddl">定義変更（CREATE / ALTER など）</option>
            <option value="other">その他</option>
          </select>
          <select
            aria-label="結果"
            value={filter.outcome}
            onChange={(e) => patch({ outcome: e.target.value as HistoryOutcome })}
          >
            <option value="all">成功とエラー</option>
            <option value="ok">成功のみ</option>
            <option value="error">エラーのみ</option>
          </select>
        </div>

        {!selected ? (
          <div className="inspector-empty">
            {items.length === 0 ? "実行履歴はまだありません。" : "条件に合う履歴はありません。"}
          </div>
        ) : (
          <div className="history-body">
            <div className="history-list" ref={listRef}>
              {shown.map((h) => (
                <div
                  key={h.id}
                  className={`history-item ${h.isError ? "err" : ""} ${h === selected ? "selected" : ""}`}
                  title="ダブルクリックで新規タブに開く"
                  onClick={() => setSelectedId(h.id)}
                  onDoubleClick={() => open(h)}
                >
                  <div className="history-meta">
                    <span>{h.timestamp.slice(0, 16)}</span>
                    <span className="history-where">
                      {[!filter.conn && h.profileName, h.schema].filter(Boolean).join(" / ")}
                    </span>
                    {h.runCount > 1 && <span className="history-count">{h.runCount.toLocaleString()}回</span>}
                  </div>
                  <pre className="history-sql">
                    <Highlighted text={h.sql.slice(0, LIST_SQL_CHARS)} words={words} />
                  </pre>
                </div>
              ))}
            </div>
            <div className="history-detail">
              <dl>
                <dt>接続</dt>
                <dd>
                  {selected.profileName}
                  {selected.schema && ` / ${selected.schema}`}
                </dd>
                <dt>最後の実行</dt>
                <dd>
                  {selected.timestamp}（{selected.executionTimeMs.toFixed(1)} ms）
                  {selected.runCount > 1 && ` · 全部で ${selected.runCount.toLocaleString()} 回`}
                </dd>
                <dt>結果</dt>
                <dd className={selected.isError ? "history-error" : ""}>{selected.status}</dd>
              </dl>
              <pre className="history-full-sql">
                <Highlighted text={selected.sql} words={words} />
              </pre>
              <div className="history-actions">
                <button className="btn-primary" onClick={() => insert(selected)}>
                  <CornerDownLeft size={13} /> エディターに差し込む
                </button>
                <button className="btn-secondary" onClick={() => open(selected)}>
                  <FilePlus size={13} /> 新規タブで開く
                </button>
                <button className="btn-secondary" onClick={() => void copy(selected)}>
                  <Copy size={13} /> コピー
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
