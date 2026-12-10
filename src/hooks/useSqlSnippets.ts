import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { sortSnippets } from "../sqlSnippets";
import type { SqlSnippet } from "../types";

/** よく使うSQL（config_dir/snippets.json）を読み込み、保存する */
export function useSqlSnippets() {
  const [snippets, setSnippets] = useState<SqlSnippet[]>([]);
  const latest = useRef<SqlSnippet[]>([]);

  useEffect(() => {
    api
      .loadSnippets()
      .then((list) => {
        const sorted = sortSnippets(list ?? []);
        latest.current = sorted;
        setSnippets(sorted);
      })
      .catch(() => {});
  }, []);

  const persist = useCallback(async (next: SqlSnippet[]) => {
    const sorted = sortSnippets(next);
    await api.saveSnippets(sorted);
    latest.current = sorted;
    setSnippets(sorted);
  }, []);

  /** 追加または更新（同じ id があれば置き換える） */
  const upsertSnippet = useCallback(
    (s: SqlSnippet) => {
      const rest = latest.current.filter((x) => x.id !== s.id);
      return persist([...rest, { ...s, updatedAt: Date.now() }]);
    },
    [persist]
  );

  const deleteSnippet = useCallback(
    (id: string) => persist(latest.current.filter((x) => x.id !== id)),
    [persist]
  );

  return { snippets, upsertSnippet, deleteSnippet };
}
