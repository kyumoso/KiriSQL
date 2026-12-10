import React, { useEffect, useMemo, useRef, useState } from "react";
import { BookmarkPlus, ExternalLink, Plus, Search, Trash2, X } from "lucide-react";
import type { SqlSnippet } from "../types";
import { filterSnippets, hasSnippetPlaceholders, newSnippetId, snippetPreviewLine } from "../sqlSnippets";

interface Draft {
  /** 既存スニペットの id。新規なら null */
  id: string | null;
  name: string;
  description: string;
  sql: string;
}

interface Props {
  snippets: SqlSnippet[];
  /** エディタの SQL を保存するために開いたとき、その SQL（新規の下書きで開く） */
  initialSql?: string | null;
  onSave: (s: SqlSnippet) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** エディタのカーソル位置に挿入 */
  onInsert: (sql: string) => void;
  /** 新規 SQL タブで開く */
  onOpenInNewTab: (sql: string, name: string) => void;
  onToast: (msg: string) => void;
  onClose: () => void;
}

const toDraft = (s: SqlSnippet): Draft => ({
  id: s.id,
  name: s.name,
  description: s.description,
  sql: s.sql,
});

const sameDraft = (d: Draft, s: SqlSnippet | undefined) =>
  !!s && d.name === s.name && d.description === s.description && d.sql === s.sql;

/**
 * よく使うSQL（スニペット）の一覧・検索・編集。
 * 一覧のダブルクリック / Enter でエディタに挿入する。
 * 既存スニペットの編集は別の行に移るとき・閉じるときに自動で保存し、新規の下書きは「保存」を押したときだけ保存する。
 */
export const SnippetsModal: React.FC<Props> = ({
  snippets,
  initialSql,
  onSave,
  onDelete,
  onInsert,
  onOpenInNewTab,
  onToast,
  onClose,
}) => {
  const saveMode = initialSql != null;
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(() =>
    saveMode
      ? { id: null, name: "", description: "", sql: initialSql ?? "" }
      : snippets[0]
        ? toDraft(snippets[0])
        : null
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(() => filterSnippets(snippets, query), [snippets, query]);
  const original = draft?.id ? snippets.find((s) => s.id === draft.id) : undefined;
  const dirty = !!draft && (draft.id ? !sameDraft(draft, original) : true);
  const canSave = !!draft && draft.name.trim() !== "" && draft.sql.trim() !== "";

  useEffect(() => {
    if (saveMode) nameRef.current?.focus();
    else searchRef.current?.focus();
  }, [saveMode]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [draft?.id]);

  // 選択行が見えるようにスクロール
  useEffect(() => {
    listRef.current?.querySelector(".snip-item.selected")?.scrollIntoView({ block: "nearest" });
  }, [draft?.id]);

  const save = async (d: Draft): Promise<SqlSnippet | null> => {
    if (!d.name.trim() || !d.sql.trim()) return null;
    const next: SqlSnippet = {
      id: d.id ?? newSnippetId(),
      name: d.name.trim(),
      description: d.description.trim(),
      sql: d.sql,
      updatedAt: Date.now(),
    };
    setBusy(true);
    try {
      await onSave(next);
      return next;
    } catch (err) {
      onToast(`スニペットの保存に失敗しました: ${String(err)}`);
      return null;
    } finally {
      setBusy(false);
    }
  };

  /** 既存スニペットの編集中なら保存しておく（新規の下書きは捨てる） */
  const flushExisting = async () => {
    if (draft?.id && dirty && canSave) await save(draft);
  };

  const select = async (s: SqlSnippet) => {
    if (draft?.id === s.id) return;
    await flushExisting();
    setDraft(toDraft(s));
  };

  const close = async () => {
    await flushExisting();
    onClose();
  };

  const insert = async (sqlText: string) => {
    await flushExisting();
    onInsert(sqlText);
    onClose();
  };

  const handleSaveClick = async () => {
    if (!draft) return;
    const saved = await save(draft);
    if (!saved) return;
    onToast(`スニペット「${saved.name}」を保存しました。補完 (Ctrl+Space) や ⌘J から呼び出せます。`);
    if (saveMode && draft.id === null) {
      onClose();
      return;
    }
    setDraft(toDraft(saved));
  };

  const handleDelete = async () => {
    if (!draft?.id) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const idx = filtered.findIndex((s) => s.id === draft.id);
    const name = draft.name;
    try {
      await onDelete(draft.id);
    } catch (err) {
      onToast(`スニペットの削除に失敗しました: ${String(err)}`);
      return;
    }
    const rest = filtered.filter((s) => s.id !== draft.id);
    const next = rest[Math.min(idx, rest.length - 1)];
    setDraft(next ? toDraft(next) : null);
    onToast(`スニペット「${name}」を削除しました。`);
  };

  const moveSelection = (delta: number) => {
    if (filtered.length === 0) return;
    const idx = filtered.findIndex((s) => s.id === draft?.id);
    const nextIdx = idx < 0 ? 0 : Math.min(filtered.length - 1, Math.max(0, idx + delta));
    void select(filtered[nextIdx]);
  };

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const target = filtered.find((s) => s.id === draft?.id) ?? filtered[0];
      if (target) void insert(draft?.id === target.id && draft ? draft.sql : target.sql);
    }
  };

  const updateDraft = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <div
      className="modal-backdrop"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          void close();
        }
      }}
    >
      <div className="modal-card snippets-modal" role="dialog" aria-label="よく使うSQL">
        <div className="modal-header">
          <h3>よく使うSQL ({snippets.length} 件)</h3>
          <button className="icon-mini-btn" onClick={() => void close()} title="閉じる (Esc)">
            <X size={16} />
          </button>
        </div>
        <div className="snip-body">
          <div className="snip-side">
            <div className="snip-search">
              <Search size={13} className="ico-slate" />
              <input
                ref={searchRef}
                value={query}
                placeholder="名前・メモ・SQL で検索"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={onSearchKey}
              />
            </div>
            <div className="snip-list" ref={listRef}>
              {filtered.length === 0 ? (
                <div className="snip-empty">
                  {snippets.length === 0
                    ? "まだスニペットがありません。エディタで SQL を選んで ⇧⌘J、または右下の「新規」から追加できます。"
                    : "一致するスニペットはありません。"}
                </div>
              ) : (
                filtered.map((s) => (
                  <div
                    key={s.id}
                    className={`snip-item ${draft?.id === s.id ? "selected" : ""}`}
                    onClick={() => void select(s)}
                    onDoubleClick={() => void insert(draft?.id === s.id && draft ? draft.sql : s.sql)}
                    title="ダブルクリックでエディタに挿入"
                  >
                    <div className="snip-item-name">{s.name}</div>
                    <div className="snip-item-sub">{s.description || snippetPreviewLine(s.sql)}</div>
                  </div>
                ))
              )}
            </div>
            <div className="snip-side-foot">
              <button
                className="btn-secondary"
                onClick={async () => {
                  await flushExisting();
                  setDraft({ id: null, name: "", description: "", sql: "" });
                  setTimeout(() => nameRef.current?.focus(), 0);
                }}
              >
                <Plus size={13} /> 新規
              </button>
            </div>
          </div>

          <div className="snip-detail">
            {draft ? (
              <>
                {draft.id === null && (
                  <div className="snip-new-banner">
                    <BookmarkPlus size={14} /> 新しいスニペット
                  </div>
                )}
                <div className="form-row">
                  <label htmlFor="snip-name">名前（補完に出る名前）</label>
                  <input
                    id="snip-name"
                    ref={nameRef}
                    value={draft.name}
                    placeholder="例: 直近の注文 / ロック待ち確認"
                    onChange={(e) => updateDraft({ name: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && canSave) {
                        e.preventDefault();
                        void handleSaveClick();
                      }
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="snip-desc">メモ（任意・検索対象）</label>
                  <input
                    id="snip-desc"
                    value={draft.description}
                    placeholder="用途や注意点など"
                    onChange={(e) => updateDraft({ description: e.target.value })}
                  />
                </div>
                <div className="form-row snip-sql-row">
                  <label htmlFor="snip-sql">SQL</label>
                  <textarea
                    id="snip-sql"
                    className="snip-sql"
                    value={draft.sql}
                    spellCheck={false}
                    onChange={(e) => updateDraft({ sql: e.target.value })}
                  />
                  <div className="form-hint">
                    <code>{"${テーブル}"}</code> のように書くと、挿入後に Tab で順に入力できます。
                    {hasSnippetPlaceholders(draft.sql) && <span className="snip-ph-on"> （入力欄あり）</span>}
                  </div>
                </div>
              </>
            ) : (
              <div className="snip-empty detail">左の一覧から選ぶか「新規」で作成します。</div>
            )}
          </div>
        </div>
        <div className="modal-footer space-between">
          <div className="snip-foot-left">
            {draft?.id && (
              <button className={confirmDelete ? "btn-danger" : "btn-secondary"} onClick={handleDelete} disabled={busy}>
                <Trash2 size={13} /> {confirmDelete ? "もう一度押すと削除" : "削除"}
              </button>
            )}
          </div>
          <div className="snip-foot-right">
            {draft && draft.sql.trim() && (
              <>
                <button
                  className="btn-secondary"
                  onClick={async () => {
                    await flushExisting();
                    onOpenInNewTab(draft.sql, draft.name.trim() || "スニペット");
                    onClose();
                  }}
                >
                  <ExternalLink size={13} /> 新規タブで開く
                </button>
                <button className="btn-secondary" onClick={() => void insert(draft.sql)}>
                  エディタに挿入
                </button>
              </>
            )}
            {draft && (
              <button
                className="btn-primary"
                disabled={!canSave || busy || (!!draft.id && !dirty)}
                onClick={() => void handleSaveClick()}
                title={!canSave ? "名前と SQL を入力してください" : undefined}
              >
                {draft.id ? "変更を保存" : "保存"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
