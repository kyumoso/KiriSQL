import { X } from "lucide-react";
import type React from "react";
import type { SchemaTreeState } from "../../hooks/useSchemaTreeState";

/** 左下のプロパティペイン（プロパティ | ソース | カラム） */
export function ObjectInspector({
  tree,
  onInsertColumn,
  onColumnPointerDown,
}: {
  tree: SchemaTreeState;
  /** カラム名をダブルクリックしたときにエディタへ挿入する */
  onInsertColumn: (name: string) => void;
  /** カラム行を押したとき（エディターへのドラッグを始める） */
  onColumnPointerDown: (e: React.PointerEvent, name: string) => void;
}) {
  const { inspectorTab, setInspectorTab, selectedTable, selectedDdl } = tree;
  return (
    <div className="lower-inspector">
      <div className="inspector-tabs">
        <button
          className={`insp-tab ${inspectorTab === "props" ? "active" : ""}`}
          onClick={() => setInspectorTab("props")}
        >
          プロパティ
        </button>
        <button
          className={`insp-tab ${inspectorTab === "ddl" ? "active" : ""}`}
          onClick={() => setInspectorTab("ddl")}
        >
          ソース
        </button>
        <button
          className={`insp-tab ${inspectorTab === "cols" ? "active" : ""}`}
          onClick={() => setInspectorTab("cols")}
        >
          カラム
        </button>
        <button
          className="insp-close-btn"
          title="プロパティペインを閉じる"
          onClick={() => tree.setInspectorVisible(false)}
        >
          <X size={11} />
        </button>
      </div>
      <div className="inspector-body">
        {inspectorTab === "ddl" && !selectedTable && selectedDdl ? (
          // インデックス・トリガー・ストアドなど、テーブル以外の定義
          <pre className="inspector-ddl">{selectedDdl}</pre>
        ) : !selectedTable ? (
          <div className="inspector-empty">テーブルを選択すると詳細を表示します</div>
        ) : inspectorTab === "cols" ? (
          <table className="inspector-table">
            <thead>
              <tr>
                <th>カラム</th>
                <th>論理名</th>
                <th>型</th>
              </tr>
            </thead>
            <tbody>
              {selectedTable.table.columns.map((c) => (
                <tr
                  key={c.name}
                  onPointerDown={(e) => onColumnPointerDown(e, c.name)}
                  onDoubleClick={() => onInsertColumn(c.name)}
                  title="ドラッグまたはダブルクリックでエディタへ挿入"
                >
                  <td className={c.isPrimaryKey ? "col-pk" : ""}>
                    {c.isPrimaryKey ? "PK " : ""}
                    {c.name}
                  </td>
                  <td className="col-logic">{c.logicalComment ?? ""}</td>
                  <td className="col-type">{c.dataType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : inspectorTab === "ddl" ? (
          <pre className="inspector-ddl">{selectedDdl || "-- DDLなし"}</pre>
        ) : (
          <div className="inspector-props">
            <div>
              <strong>テーブル:</strong> {selectedTable.table.schema}.{selectedTable.table.name}
            </div>
            <div>
              <strong>論理名:</strong> {selectedTable.table.logicalComment || "(未設定)"}
            </div>
            <div>
              <strong>種別:</strong> {selectedTable.table.tableType}
            </div>
            <div>
              <strong>カラム数:</strong> {selectedTable.table.columns.length}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
