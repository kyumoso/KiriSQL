import React, { useState } from "react";
import { X } from "lucide-react";
import type { BindInputValue } from "../sqlSafetyAndBind";

interface BindParamsModalProps {
  params: string[];
  initialValues: Record<string, BindInputValue>;
  onCancel: () => void;
  onApply: (values: Record<string, BindInputValue>) => void;
}

const EMPTY_ENTRY: BindInputValue = { value: "", isNull: false, isRaw: false };

/** バインド変数（:param / @param）の入力ダイアログ */
export const BindParamsModal: React.FC<BindParamsModalProps> = ({
  params,
  initialValues,
  onCancel,
  onApply,
}) => {
  const [values, setValues] = useState<Record<string, BindInputValue>>(initialValues);

  const patch = (name: string, diff: Partial<BindInputValue>) =>
    setValues((prev) => ({
      ...prev,
      [name]: { ...(prev[name] ?? EMPTY_ENTRY), ...diff },
    }));

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-card bind-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>バインド変数の入力 ({params.length} 件)</h3>
          <button className="icon-mini-btn" onClick={onCancel}>
            <X size={16} />
          </button>
        </div>
        <div className="bind-list">
          {params.map((pName) => {
            const entry = values[pName] ?? EMPTY_ENTRY;
            return (
              <div key={pName} className="bind-row">
                <span className="bind-name">{pName}</span>
                <input
                  type="text"
                  disabled={entry.isNull}
                  value={entry.value}
                  placeholder={entry.isNull ? "NULL" : "値を入力"}
                  onChange={(e) => patch(pName, { value: e.target.value })}
                />
                <label className="bind-flag">
                  <input
                    type="checkbox"
                    checked={entry.isRaw}
                    disabled={entry.isNull}
                    onChange={(e) => patch(pName, { isRaw: e.target.checked })}
                  />
                  数値/生SQL
                </label>
                <label className="bind-flag">
                  <input
                    type="checkbox"
                    checked={entry.isNull}
                    onChange={(e) => patch(pName, { isNull: e.target.checked })}
                  />
                  NULL
                </label>
              </div>
            );
          })}
        </div>
        <div className="modal-footer">
          <button className="btn-secondary" onClick={onCancel}>
            キャンセル
          </button>
          <button className="btn-primary" onClick={() => onApply(values)}>
            適用して実行
          </button>
        </div>
      </div>
    </div>
  );
};
