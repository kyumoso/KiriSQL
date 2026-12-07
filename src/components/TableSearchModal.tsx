import React, { useEffect, useMemo, useRef, useState } from "react";
import { Eye, Search, Table2, X } from "lucide-react";
import { ENV_META, type ConnectionProfile, type SchemaSnapshot, type TableMeta } from "../types";

type Hit = {
  profile: ConnectionProfile;
  schema: string;
  table: TableMeta;
  score: number;
  matchedCols: string[];
};

interface TableSearchModalProps {
  open: boolean;
  connectedProfiles: ConnectionProfile[];
  sessions: Record<string, SchemaSnapshot>;
  activeProfileId: string | undefined;
  onClose: () => void;
  onOpenTable: (profileId: string, table: TableMeta) => void;
  onOpenSelect: (profileId: string, table: TableMeta) => void;
  onOpenConnectionSettings: () => void;
}

/**
 * 全スキーマ横断テーブル検索（⌘P / Ctrl+P）。
 * 閉じても検索条件を保持するため、常にマウントしたまま open で表示を切り替える。
 */
export const TableSearchModal: React.FC<TableSearchModalProps> = ({
  open,
  connectedProfiles,
  sessions,
  activeProfileId,
  onClose,
  onOpenTable,
  onOpenSelect,
  onOpenConnectionSettings,
}) => {
  const [query, setQuery] = useState<string>("");
  const [profileFilter, setProfileFilter] = useState<string>("__all__");
  const [schemaFilter, setSchemaFilter] = useState<string>("__all__");
  const [typeFilter, setTypeFilter] = useState<"all" | "TABLE" | "VIEW">("all");
  const [index, setIndex] = useState<number>(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // 開いた瞬間に選択位置をリセットし、検索欄へフォーカス
  useEffect(() => {
    if (!open) return;
    setIndex(0);
    const t = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  const schemaOptions = useMemo(() => {
    const set = new Set<string>();
    for (const prof of connectedProfiles) {
      if (profileFilter !== "__all__" && prof.id !== profileFilter) continue;
      const snap = sessions[prof.id];
      if (!snap) continue;
      for (const sc of snap.availableSchemas) set.add(sc);
      for (const t of snap.tables) {
        const sc = t.schema || snap.activeSchema;
        if (sc) set.add(sc);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [connectedProfiles, sessions, profileFilter]);

  const result = useMemo(() => {
    if (!open) return { total: 0, items: [] as Hit[] };
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const hits: Hit[] = [];
    for (const prof of connectedProfiles) {
      if (profileFilter !== "__all__" && prof.id !== profileFilter) continue;
      const snap = sessions[prof.id];
      if (!snap) continue;
      const profLow = prof.name.toLowerCase();
      const isActiveProf = prof.id === activeProfileId;
      for (const tbl of snap.tables) {
        const isView = tbl.tableType === "VIEW";
        if (typeFilter === "TABLE" && isView) continue;
        if (typeFilter === "VIEW" && !isView) continue;
        const sc = tbl.schema || snap.activeSchema || "";
        if (schemaFilter !== "__all__" && sc !== schemaFilter) continue;

        const nameLow = tbl.name.toLowerCase();
        const fullLow = sc ? `${sc.toLowerCase()}.${nameLow}` : nameLow;
        const logicLow = (tbl.logicalComment ?? "").toLowerCase();

        if (tokens.length === 0) {
          const baseScore = (isActiveProf ? 20 : 0) + (sc === snap.activeSchema ? 10 : 0);
          hits.push({ profile: prof, schema: sc, table: tbl, score: baseScore, matchedCols: [] });
          continue;
        }

        let score = 0;
        let allMatched = true;
        const colHitSet = new Set<string>();
        for (const tok of tokens) {
          if (nameLow === tok || fullLow === tok) {
            score += 100;
          } else if (nameLow.startsWith(tok)) {
            score += 80;
          } else if (nameLow.includes(tok)) {
            score += 60;
          } else if (fullLow.includes(tok)) {
            score += 50;
          } else if (logicLow.includes(tok)) {
            score += 45;
          } else if (profLow.includes(tok)) {
            score += 25;
          } else {
            let colMatched = false;
            for (const c of tbl.columns) {
              const cnLow = c.name.toLowerCase();
              const clLow = (c.logicalComment ?? "").toLowerCase();
              if (cnLow.includes(tok) || clLow.includes(tok)) {
                colMatched = true;
                if (colHitSet.size < 3) {
                  colHitSet.add(c.logicalComment ? `${c.name}(${c.logicalComment})` : c.name);
                }
              }
            }
            if (colMatched) {
              score += 20;
            } else {
              allMatched = false;
              break;
            }
          }
        }
        if (!allMatched) continue;
        if (isActiveProf) score += 5;
        if (sc === snap.activeSchema) score += 3;
        hits.push({
          profile: prof,
          schema: sc,
          table: tbl,
          score,
          matchedCols: Array.from(colHitSet),
        });
      }
    }
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        a.schema.localeCompare(b.schema) ||
        a.table.name.localeCompare(b.table.name)
    );
    return { total: hits.length, items: hits.slice(0, 300) };
  }, [
    open,
    activeProfileId,
    connectedProfiles,
    sessions,
    profileFilter,
    query,
    schemaFilter,
    typeFilter,
  ]);

  useEffect(() => {
    if (schemaFilter !== "__all__" && !schemaOptions.includes(schemaFilter)) {
      setSchemaFilter("__all__");
    }
  }, [schemaFilter, schemaOptions]);

  useEffect(() => {
    setIndex((idx) =>
      result.items.length === 0
        ? 0
        : Math.min(idx, result.items.length - 1)
    );
  }, [result.items.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(".ts-row.active");
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [open, index]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={() => onClose()}
    >
      <div
        className="modal-card table-search-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setIndex((i) =>
              result.items.length === 0
                ? 0
                : Math.min(result.items.length - 1, i + 1)
            );
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setIndex((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter") {
            const hit = result.items[index];
            if (!hit) return;
            e.preventDefault();
            if (e.shiftKey) {
              onOpenSelect(hit.profile.id, hit.table);
            } else {
              onOpenTable(hit.profile.id, hit.table);
            }
            onClose();
          }
        }}
      >
        <div className="modal-header">
          <h3>全スキーマからテーブルを検索</h3>
          <button
            className="icon-mini-btn"
            onClick={() => onClose()}
          >
            <X size={16} />
          </button>
        </div>
        <div className="ts-input-bar">
          <Search size={15} className="ico-blue" />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            placeholder="テーブル名・スキーマ.テーブル・論理名・カラム名で検索 (スペース区切りAND対応)"
          />
          {query && (
            <button
              className="icon-mini-btn"
              title="クリア"
              onClick={() => {
                setQuery("");
                setIndex(0);
                inputRef.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <div className="ts-filter-bar">
          <select
            value={profileFilter}
            onChange={(e) => {
              setProfileFilter(e.target.value);
              setSchemaFilter("__all__");
              setIndex(0);
            }}
            title="接続DBで絞り込み"
          >
            <option value="__all__">
              すべての接続中DB ({connectedProfiles.length})
            </option>
            {connectedProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            value={schemaFilter}
            onChange={(e) => {
              setSchemaFilter(e.target.value);
              setIndex(0);
            }}
            title="スキーマで絞り込み"
          >
            <option value="__all__">
              すべてのスキーマ ({schemaOptions.length})
            </option>
            {schemaOptions.map((sc) => (
              <option key={sc} value={sc}>
                {sc}
              </option>
            ))}
          </select>
          <div className="seg-group">
            {([
              ["all", "すべて"],
              ["TABLE", "テーブル"],
              ["VIEW", "ビュー"],
            ] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                className={typeFilter === val ? "active" : ""}
                onClick={() => {
                  setTypeFilter(val);
                  setIndex(0);
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
          <span className="ts-count">
            {result.total > result.items.length
              ? `${result.items.length} / ${result.total} 件表示`
              : `${result.total} 件`}
          </span>
        </div>
        <div className="ts-list" ref={listRef}>
          {connectedProfiles.length === 0 ? (
            <div className="inspector-empty">
              <p>接続中のデータベースがありません。</p>
              <button
                className="btn-primary"
                onClick={() => {
                  onClose();
                  onOpenConnectionSettings();
                }}
              >
                データベース接続設定を開く
              </button>
            </div>
          ) : result.items.length === 0 ? (
            <div className="inspector-empty">
              条件に一致するテーブルが見つかりませんでした。
            </div>
          ) : (
            result.items.map((hit, idx) => {
              const isActive = idx === index;
              return (
                <div
                  key={`${hit.profile.id}:${hit.schema}.${hit.table.name}`}
                  className={`ts-row ${isActive ? "active" : ""}`}
                  onMouseEnter={() => setIndex(idx)}
                  onClick={() => {
                    onOpenTable(hit.profile.id, hit.table);
                    onClose();
                  }}
                >
                  <div className="ts-row-main">
                    <div className="ts-row-top">
                      {hit.table.tableType === "VIEW" ? (
                        <Eye size={13} className="ico-blue" />
                      ) : (
                        <Table2 size={13} className="ico-crimson" />
                      )}
                      {hit.schema && (
                        <span className="ts-schema-pill">{hit.schema}</span>
                      )}
                      <span className="ts-table-name">{hit.table.name}</span>
                      {hit.table.logicalComment && (
                        <span className="ts-table-logic">
                          {hit.table.logicalComment}
                        </span>
                      )}
                    </div>
                    <div className="ts-row-sub">
                      <span className="ts-conn-tag">
                        <span
                          className={`env-badge env-${hit.profile.environment}`}
                        >
                          {ENV_META[hit.profile.environment].label}
                        </span>
                        <span>{hit.profile.name}</span>
                      </span>
                      <span>カラム {hit.table.columns.length} 件</span>
                      {hit.matchedCols.length > 0 && (
                        <span className="ts-col-match">
                          カラム一致: {hit.matchedCols.join(", ")}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="ts-row-actions">
                    <button
                      type="button"
                      className="mini-pill"
                      title="テーブルエディタで開く (Enter)"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTable(hit.profile.id, hit.table);
                        onClose();
                      }}
                    >
                      開く
                    </button>
                    <button
                      type="button"
                      className="mini-pill"
                      title="新規SQLタブで SELECT を開く (Shift+Enter)"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenSelect(hit.profile.id, hit.table);
                        onClose();
                      }}
                    >
                      SELECT
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div className="modal-footer space-between">
          <div className="ts-footer-hint">
            <span>↑↓: 移動</span>
            <span>Enter: テーブルを開く</span>
            <span>Shift+Enter: SELECTタブを開く</span>
            <span>Esc: 閉じる</span>
          </div>
          <button
            className="btn-secondary"
            onClick={() => onClose()}
          >
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
