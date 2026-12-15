import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, FilePlus, Loader2, Play, Plus, Trash2, Undo2, X } from "lucide-react";
import { api } from "../api";
import { ProfileBadge } from "./ProfileBadge";
import type { ConnectionProfile } from "../types";
import {
  buildAlterTable,
  buildCreateTable,
  newEditColumn,
  toEditTable,
  TYPE_SUGGESTIONS,
  validateDesign,
  type EditColumn,
  type EditTable,
  type TableDesign,
} from "../tableDesign";

interface Props {
  profile: ConnectionProfile;
  /** 既存テーブルを変更するときの対象。null なら新しいテーブルを作る */
  target: { schema: string; name: string } | null;
  /** 新しいテーブルを作るスキーマ */
  defaultSchema: string;
  isReadOnly: boolean;
  onOpenSql: (sql: string, title: string) => void;
  /** 実行が終わったら（スキーマの再取得用） */
  onExecuted: () => void;
  onToast: (msg: string) => void;
  onClose: () => void;
}

/** テーブル設計（列・型・主キー・既定値・論理名）を表で編集し、CREATE / ALTER を作って実行する */
export const TableDesignerModal: React.FC<Props> = ({
  profile,
  target,
  defaultSchema,
  isReadOnly,
  onOpenSql,
  onExecuted,
  onToast,
  onClose,
}) => {
  const engine = profile.engine;
  const [orig, setOrig] = useState<TableDesign | null>(null);
  const [edit, setEdit] = useState<EditTable | null>(
    target ? null : { schema: defaultSchema, name: "", comment: "", columns: [newEditColumn(engine, true)] }
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const load = async () => {
    if (!target) return;
    try {
      const d = await api.fetchTableDesign(profile.id, target.schema, target.name);
      setOrig(d);
      setEdit(toEditTable(d));
      setLoadError(null);
    } catch (e) {
      setLoadError(String(e));
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id, target?.schema, target?.name]);

  // Register once and read the latest values through a ref: the global
  // Escape handler re-renders App during the same keydown, and a listener
  // re-added mid-dispatch would never see this event.
  const escRef = useRef({ onClose, running });
  escRef.current = { onClose, running };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !escRef.current.running) escRef.current.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const errors = useMemo(() => (edit ? validateDesign(edit) : []), [edit]);
  const ddl = useMemo(() => {
    if (!edit || errors.length) return { statements: [], warnings: [] };
    return orig ? buildAlterTable(engine, orig, edit) : buildCreateTable(engine, edit);
  }, [edit, orig, engine, errors.length]);
  const sqlText = ddl.statements.join("\n\n");

  // 変更したら確認をやり直す
  useEffect(() => setConfirming(false), [sqlText]);

  const droppedCols = useMemo(() => {
    if (!orig || !edit) return [];
    const kept = new Set(edit.columns.map((c) => c.origName));
    return orig.columns.filter((c) => !kept.has(c.name));
  }, [orig, edit]);

  const patchCol = (key: string, patch: Partial<EditColumn>) =>
    setEdit((t) => (t ? { ...t, columns: t.columns.map((c) => (c.key === key ? { ...c, ...patch } : c)) } : t));
  const move = (i: number, d: -1 | 1) =>
    setEdit((t) => {
      if (!t) return t;
      const j = i + d;
      if (j < 0 || j >= t.columns.length) return t;
      const cols = [...t.columns];
      [cols[i], cols[j]] = [cols[j], cols[i]];
      return { ...t, columns: cols };
    });
  const addCol = () =>
    setEdit((t) => (t ? { ...t, columns: [...t.columns, newEditColumn(engine, t.columns.length === 0)] } : t));
  const removeCol = (key: string) =>
    setEdit((t) => (t ? { ...t, columns: t.columns.filter((c) => c.key !== key) } : t));
  const restoreCol = (name: string) =>
    setEdit((t) => {
      if (!t || !orig) return t;
      const o = orig.columns.find((c) => c.name === name);
      if (!o) return t;
      return { ...t, columns: [...t.columns, { ...o, key: `r${Date.now()}`, origName: o.name }] };
    });

  const rowState = (c: EditColumn): "new" | "changed" | "" => {
    if (!orig) return "";
    if (c.origName === null) return "new";
    const o = orig.columns.find((x) => x.name === c.origName);
    if (!o) return "new";
    const same =
      o.name === c.name.trim() &&
      o.dataType.trim().toLowerCase() === c.dataType.trim().toLowerCase() &&
      o.nullable === c.nullable &&
      (o.defaultExpr ?? "") === (c.defaultExpr ?? "").trim() &&
      o.autoIncrement === c.autoIncrement &&
      (o.identity ?? "") === (c.identity ?? "") &&
      (o.comment ?? "") === (c.comment ?? "").trim() &&
      o.isPrimaryKey === c.isPrimaryKey;
    return same ? "" : "changed";
  };

  const run = async () => {
    if (!sqlText || isReadOnly) return;
    setRunning(true);
    setRunError(null);
    try {
      const res = await api.executeSqlBatch({
        profileId: profile.id,
        tabId: "table-designer",
        fullText: sqlText,
        selectedStart: null,
        selectedEnd: null,
        mode: "all",
        stopOnError: true,
      });
      const failed = res.items.find((i) => i.result.isError);
      if (failed) {
        setRunError(`${failed.result.statusMessage}\n\n実行した文:\n${failed.sql}`);
        return;
      }
      onToast(orig ? `テーブル ${edit?.name} を変更しました` : `テーブル ${edit?.name} を作成しました`);
      onExecuted();
      onClose();
    } catch (e) {
      setRunError(String(e));
    } finally {
      setRunning(false);
      api.closeTabConnection(profile.id, "table-designer").catch(() => {});
    }
  };

  const isPg = engine === "postgresql";
  const isMy = engine === "mysql";
  const title = target ? `テーブル設計 — ${target.schema ? `${target.schema}.` : ""}${target.name}` : "新しいテーブル";

  return (
    <div className="modal-backdrop">
      <div className="modal-card process-modal designer-modal">
        <div className="modal-header">
          <h3 className="proc-title">
            {title} <ProfileBadge profile={profile} />
          </h3>
          <button className="icon-mini-btn" onClick={onClose} title="閉じる (Esc)" disabled={running}>
            <X size={16} />
          </button>
        </div>

        {loadError && <div className="proc-error">{loadError}</div>}
        {!edit ? (
          !loadError && (
            <div className="designer-loading">
              <Loader2 size={14} className="designer-spin" /> 列の定義を読み込み中...
            </div>
          )
        ) : (
          <div className="designer-body">
            <div className="designer-table-fields">
              <label>
                テーブル名
                <input
                  value={edit.name}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                  spellCheck={false}
                  autoFocus={!target}
                  placeholder="例: customers"
                />
              </label>
              <label className="grow">
                論理名（コメント）
                <input
                  value={edit.comment}
                  onChange={(e) => setEdit({ ...edit, comment: e.target.value })}
                  placeholder={engine === "sqlite" ? "SQLite では保存されません" : "例: 顧客"}
                />
              </label>
              {edit.schema && <span className="designer-schema">スキーマ: {edit.schema}</span>}
            </div>

            <div className="designer-grid-wrap">
              <datalist id="designer-types">
                {TYPE_SUGGESTIONS[engine].map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
              <table className="kiri-grid designer-grid">
                <thead>
                  <tr>
                    <th className="c-move" />
                    <th title="主キー">PK</th>
                    <th>列名</th>
                    <th>型</th>
                    <th title="NULL を許さない">NOT NULL</th>
                    <th title="SQL の式で入力します。文字列は 'abc' のように引用符で囲みます">既定値</th>
                    {isMy && <th title="AUTO_INCREMENT（自動採番）">自動採番</th>}
                    {isPg && <th title="IDENTITY（自動採番）">自動採番</th>}
                    <th>論理名（コメント）</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {edit.columns.map((c, i) => {
                    const st = rowState(c);
                    const lock = c.generated;
                    return (
                      <tr key={c.key} className={`designer-row ${st}`}>
                        <td className="c-move">
                          <button className="icon-mini-btn" disabled={i === 0} onClick={() => move(i, -1)} title="上へ">
                            <ArrowUp size={12} />
                          </button>
                          <button
                            className="icon-mini-btn"
                            disabled={i === edit.columns.length - 1}
                            onClick={() => move(i, 1)}
                            title="下へ"
                          >
                            <ArrowDown size={12} />
                          </button>
                        </td>
                        <td className="c-check">
                          <input
                            type="checkbox"
                            checked={c.isPrimaryKey}
                            disabled={lock}
                            onChange={(e) =>
                              patchCol(c.key, { isPrimaryKey: e.target.checked, nullable: e.target.checked ? false : c.nullable })
                            }
                          />
                        </td>
                        <td>
                          <input
                            className="designer-input name"
                            value={c.name}
                            spellCheck={false}
                            placeholder="列名"
                            onChange={(e) => patchCol(c.key, { name: e.target.value })}
                          />
                        </td>
                        <td>
                          <input
                            className="designer-input type"
                            list="designer-types"
                            value={c.dataType}
                            spellCheck={false}
                            disabled={lock}
                            title={lock ? "生成列の型・式はここでは変更できません" : undefined}
                            onChange={(e) => patchCol(c.key, { dataType: e.target.value })}
                          />
                        </td>
                        <td className="c-check">
                          <input
                            type="checkbox"
                            checked={!c.nullable}
                            disabled={lock || c.isPrimaryKey}
                            onChange={(e) => patchCol(c.key, { nullable: !e.target.checked })}
                          />
                        </td>
                        <td>
                          <input
                            className="designer-input def"
                            value={c.defaultExpr ?? ""}
                            spellCheck={false}
                            disabled={lock || !!c.identity}
                            placeholder={c.identity ? "（自動採番）" : ""}
                            onChange={(e) => patchCol(c.key, { defaultExpr: e.target.value || null })}
                          />
                        </td>
                        {isMy && (
                          <td className="c-check">
                            <input
                              type="checkbox"
                              checked={c.autoIncrement}
                              disabled={lock}
                              onChange={(e) => patchCol(c.key, { autoIncrement: e.target.checked })}
                            />
                          </td>
                        )}
                        {isPg && (
                          <td>
                            <select
                              className="designer-input idt"
                              value={c.identity ?? ""}
                              disabled={lock}
                              onChange={(e) =>
                                patchCol(c.key, { identity: e.target.value || null, defaultExpr: e.target.value ? null : c.defaultExpr })
                              }
                            >
                              <option value="">なし</option>
                              <option value="BY DEFAULT">BY DEFAULT</option>
                              <option value="ALWAYS">ALWAYS</option>
                            </select>
                          </td>
                        )}
                        <td>
                          <input
                            className="designer-input cmt"
                            value={c.comment ?? ""}
                            onChange={(e) => patchCol(c.key, { comment: e.target.value || null })}
                          />
                        </td>
                        <td className="c-del">
                          <button className="icon-mini-btn" title="この列を削除" onClick={() => removeCol(c.key)}>
                            <Trash2 size={12} className="ico-crimson" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="designer-grid-foot">
                <button className="mini-pill" onClick={addCol}>
                  <Plus size={12} /> 列を追加
                </button>
                {droppedCols.length > 0 && (
                  <span className="designer-dropped">
                    削除する列:
                    {droppedCols.map((c) => (
                      <button key={c.name} className="mini-pill" title="削除をやめる" onClick={() => restoreCol(c.name)}>
                        <s>{c.name}</s> <Undo2 size={11} />
                      </button>
                    ))}
                  </span>
                )}
              </div>
            </div>

            <div className="designer-ddl">
              <div className="designer-ddl-head">
                <strong>実行する SQL</strong>
                <span className="designer-ddl-note">
                  {errors.length ? "" : ddl.statements.length === 0 ? "変更はありません" : `${ddl.statements.length} 文`}
                </span>
              </div>
              {(errors.length > 0 || ddl.warnings.length > 0) && (
                <ul className="designer-warnings">
                  {errors.map((e) => (
                    <li key={e} className="err">
                      {e}
                    </li>
                  ))}
                  {ddl.warnings.map((w) => (
                    <li key={w}>
                      <AlertTriangle size={12} /> {w}
                    </li>
                  ))}
                </ul>
              )}
              <pre className="designer-sql">{sqlText || "-- ここに CREATE / ALTER 文が表示されます"}</pre>
              {runError && <div className="proc-error">{runError}</div>}
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className="designer-foot-note">
            {isReadOnly
              ? "保護ロック中のため実行できません。SQL タブに出力して確認できます。"
              : profile.environment === "prod"
              ? "本番の接続です。実行前に SQL をよく確認してください。"
              : "インデックス・外部キーの変更は SQL タブで行ってください。"}
          </span>
          <div className="designer-actions">
            <button
              className="btn-secondary"
              disabled={!sqlText}
              onClick={() => onOpenSql(sqlText, edit?.name ? `${edit.name} の DDL` : "DDL")}
            >
              <FilePlus size={13} /> SQL タブに出力
            </button>
            {!confirming ? (
              <button
                className="btn-primary"
                disabled={!sqlText || isReadOnly || running}
                onClick={() => setConfirming(true)}
              >
                <Play size={13} /> 実行...
              </button>
            ) : (
              <>
                <span className={`designer-confirm ${profile.environment === "prod" ? "prod" : ""}`}>
                  {profile.name} で実行しますか？
                </span>
                <button className="btn-secondary" disabled={running} onClick={() => setConfirming(false)}>
                  やめる
                </button>
                <button className="btn-danger" disabled={running} onClick={() => void run()}>
                  {running ? <Loader2 size={13} className="designer-spin" /> : <Play size={13} />} 実行する
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
