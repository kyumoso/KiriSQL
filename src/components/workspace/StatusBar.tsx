import { ChevronDown } from "lucide-react";
import { useStatusMessage } from "../../context/StatusContext";
import type { SqlDelimiter } from "../../types";

const DELIMITER_ITEMS: [SqlDelimiter, string][] = [
  [";", "セミコロン (;) — 標準"],
  ["/", "スラッシュ単独行 (/) — Oracle/PLSQL"],
  ["GO", "GO 単独行 (GO) — SQL Server"],
];

interface Props {
  cursorPos: { line: number; col: number };
  sqlDelimiter: SqlDelimiter;
  delimMenuOpen: boolean;
  onToggleDelimMenu: () => void;
  onChangeDelimiter: (value: SqlDelimiter) => void;
}

/** 画面最下部のステータスバー（メッセージ / カーソル位置 / SQL区切り文字） */
export function StatusBar({ cursorPos, sqlDelimiter, delimMenuOpen, onToggleDelimMenu, onChangeDelimiter }: Props) {
  // メッセージは Context から直接読む。メッセージが変わっても再描画されるのはこのコンポーネントだけ
  const statusMessage = useStatusMessage();
  return (
    <footer className="status-bar">
      <span className="status-msg">{statusMessage}</span>
      <span className="status-pos">
        ({cursorPos.line}, {cursorPos.col})
      </span>
      <div className="status-delim-wrap">
        <button
          className="status-delim-btn"
          title="クリックしてSQL区切り文字を切替"
          onClick={(e) => {
            e.stopPropagation();
            onToggleDelimMenu();
          }}
        >
          <span>SQL区切り : &quot;{sqlDelimiter}&quot;</span>
          <ChevronDown size={11} />
        </button>
        {delimMenuOpen && (
          <div className="status-delim-popup" onClick={(e) => e.stopPropagation()}>
            {DELIMITER_ITEMS.map(([val, lbl]) => (
              <button
                key={val}
                className={`popup-item ${sqlDelimiter === val ? "selected" : ""}`}
                onClick={() => onChangeDelimiter(val)}
              >
                <span className="popup-item-label">
                  <span className="popup-check">{sqlDelimiter === val ? "✓" : ""}</span>
                  {lbl}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </footer>
  );
}
