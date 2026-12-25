import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SqlTabDoc, TableMeta } from "../types";

/**
 * 右側のドキュメントタブ（SQL / テーブルエディタ / ER図）の状態管理。
 * - SQLタブは localStorage に自動保存し、次回起動時に復元する
 * - タブをどの接続に紐づけるかは呼び出し側が決める（このフックは接続情報を知らない）
 */

const SESSION_KEY = "kirisql.workspace.tabs.v1";

const makeTab = (seq: number, boundProfileId: string | null): SqlTabDoc => ({
  id: crypto.randomUUID(),
  kind: "sql",
  title: `Query-${seq}`,
  sql: "",
  tableMeta: null,
  boundProfileId,
  isDirty: false,
  lastBatch: [],
  lastTotalMs: 0,
  errorLocation: null,
});

function loadInitialTabs(): SqlTabDoc[] {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { title: string; sql: string; boundProfileId: string | null }[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((p) => ({
          id: crypto.randomUUID(),
          kind: "sql",
          title: p.title || "Query-1",
          sql: p.sql || "",
          tableMeta: null,
          boundProfileId: p.boundProfileId ?? null,
          isDirty: false,
          lastBatch: [],
          lastTotalMs: 0,
          errorLocation: null,
        }));
      }
    }
  } catch {}
  return [makeTab(1, null)];
}

export interface AddSqlTabOptions {
  sql?: string;
  title?: string;
  boundProfileId: string | null;
  filePath?: string | null;
}

export function useWorkspaceTabs() {
  const [tabs, setTabs] = useState<SqlTabDoc[]>(() => loadInitialTabs());
  const [activeTabId, setActiveTabId] = useState<string>("");
  const tabSeqRef = useRef<number>(tabs.length);
  /** 同じ条件をもう一度開いたときも読み直せるよう、開くたびに増やす番号 */
  const filterSeqRef = useRef<number>(0);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  useEffect(() => {
    if (!activeTabId && tabs[0]) setActiveTabId(tabs[0].id);
  }, [tabs, activeTabId]);

  // Persist SQL tabs automatically (debounced + size-capped + QuotaExceededError-safe)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const sqlTabs = tabs
          .filter((t) => t.kind === "sql")
          .map((t) => ({
            title: t.title,
            sql: t.sql.length <= 120_000 ? t.sql : t.sql.slice(0, 120_000),
            boundProfileId: t.boundProfileId,
          }));
        if (sqlTabs.length > 0) {
          const serialized = JSON.stringify(sqlTabs);
          if (serialized.length <= 1_500_000) {
            localStorage.setItem(SESSION_KEY, serialized);
          }
        }
      } catch {
        // Ignore storage quota errors so pasting large SQL files never crashes the UI
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [tabs]);

  /** 指定タブの一部を書き換える */
  const patchTab = useCallback((tabId: string, patch: Partial<SqlTabDoc>) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...patch } : t)));
  }, []);

  /** アクティブタブの一部を書き換える */
  const updateActiveTab = useCallback(
    (patch: Partial<SqlTabDoc>) => patchTab(activeTab.id, patch),
    [activeTab?.id, patchTab]
  );

  const addSqlTab = useCallback((opts: AddSqlTabOptions) => {
    tabSeqRef.current += 1;
    const t = makeTab(tabSeqRef.current, opts.boundProfileId);
    if (opts.sql) t.sql = opts.sql;
    if (opts.title) t.title = opts.title;
    if (opts.filePath) t.filePath = opts.filePath;
    setTabs((prev) => [...prev, t]);
    setActiveTabId(t.id);
  }, []);

  /**
   * テーブルエディタのタブを開く（同じテーブルが開いていればそれを選ぶ）。
   * where を渡すと、その条件で絞り込んだ状態にする
   */
  const openTableTab = (profileId: string, tbl: TableMeta, where?: string) => {
    filterSeqRef.current += 1;
    const tableFilter = where ? { where, seq: filterSeqRef.current } : undefined;
    const existing = tabs.find(
      (t) =>
        t.kind === "table" &&
        t.boundProfileId === profileId &&
        t.tableMeta?.name === tbl.name &&
        t.tableMeta?.schema === tbl.schema
    );
    if (existing) {
      // 条件なしで開き直したら、前に付けた絞り込みは外す
      if (tableFilter || existing.tableFilter) patchTab(existing.id, { tableFilter });
      setActiveTabId(existing.id);
      return;
    }
    const newTab: SqlTabDoc = {
      id: crypto.randomUUID(),
      kind: "table",
      tableFilter,
      title: tbl.schema && tbl.schema !== "main" ? `${tbl.schema}.${tbl.name}` : tbl.name,
      sql: "",
      tableMeta: tbl,
      boundProfileId: profileId,
      isDirty: false,
      lastBatch: [],
      lastTotalMs: 0,
      errorLocation: null,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  };

  /** ER図のタブを開く（同じ接続のER図が開いていればそれを選ぶ） */
  const openErTab = (profileId: string, title: string) => {
    const existing = tabs.find((t) => t.kind === "er" && t.boundProfileId === profileId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const newTab: SqlTabDoc = {
      id: crypto.randomUUID(),
      kind: "er",
      title,
      sql: "",
      tableMeta: null,
      boundProfileId: profileId,
      isDirty: false,
      lastBatch: [],
      lastTotalMs: 0,
      errorLocation: null,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  };

  /**
   * タブを閉じる。未保存のSQLがあれば確認ダイアログを出す。
   * @returns 閉じた場合 true（確認でキャンセルされたら false）
   */
  const closeTab = (id: string): boolean => {
    const closing = tabs.find((t) => t.id === id);
    if (closing?.kind === "sql" && closing.isDirty && closing.sql.trim().length > 0) {
      const ok = window.confirm(
        `「${closing.title}」には未保存の変更があります。保存せずに閉じてもよろしいですか？`
      );
      if (!ok) return false;
    }
    if (tabs.length <= 1) {
      // 最後の1枚は閉じずに空の SQL タブへ戻す
      updateActiveTab({
        kind: "sql",
        title: "Query-1",
        sql: "",
        filePath: null,
        isDirty: false,
        tableMeta: null,
        lastBatch: [],
        lastTotalMs: 0,
        errorLocation: null,
      });
      return true;
    }
    const idx = tabs.findIndex((t) => t.id === id);
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      setActiveTabId(next[Math.max(0, idx - 1)].id);
    }
    return true;
  };

  return {
    tabs,
    activeTab,
    setActiveTabId,
    patchTab,
    updateActiveTab,
    addSqlTab,
    openTableTab,
    openErTab,
    closeTab,
  };
}
