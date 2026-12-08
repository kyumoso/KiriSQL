import type { ExecMode } from "../../hooks/useSqlExecution";

/**
 * SQL実行モードを表す 16x16 のアイコン。左上に共通の小さな再生マークを置く。
 * 「行（SQL文）」を横線で描き、どこが実行対象になるかを緑で強調する。
 *  - caret      : キャレットのある1文だけ（中央の1行＋キャレット）
 *  - from_caret : キャレットの文から下へすべて（下向き矢印）
 *  - all        : 先頭から最後まで（上端のバー＋下向き矢印）
 *  - procedure  : 全体を1つのブロックとして（波括弧で囲む）
 */
export function ExecModeIcon({ mode, size = 16 }: { mode: ExecMode; size?: number }) {
  const on = "var(--exec-icon-on, #28b45c)";
  const off = "currentColor";
  const dim = 0.35;
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    strokeWidth: 1.6,
    "aria-hidden": true,
    className: `exec-mode-icon exec-mode-${mode}`,
  };

  // 左上の小さな再生マーク（「実行」を表す共通要素）
  const play = (
    <path
      d="M1.1 0.9 L5.6 3.3 L1.1 5.7 Z"
      fill={on}
      stroke="var(--exec-icon-outline, #136b34)"
      strokeWidth={0.5}
    />
  );

  switch (mode) {
    case "caret":
      return (
        <svg {...common}>
          {play}
          <line x1="7.5" y1="3" x2="12" y2="3" stroke={off} opacity={dim} />
          <rect x="1" y="5.5" width="14" height="5" rx="1.2" fill={on} opacity={0.22} stroke="none" />
          <line x1="2.5" y1="8" x2="9" y2="8" stroke={on} />
          <line x1="12" y1="5.8" x2="12" y2="10.2" stroke={off} strokeWidth={1.3} />
          <line x1="2" y1="13" x2="12" y2="13" stroke={off} opacity={dim} />
        </svg>
      );
    case "from_caret":
      return (
        <svg {...common}>
          {play}
          <line x1="7.5" y1="3" x2="10" y2="3" stroke={off} opacity={dim} />
          <line x1="1.8" y1="6.6" x2="1.8" y2="10.2" stroke={off} strokeWidth={1.3} />
          <line x1="4.2" y1="8" x2="10" y2="8" stroke={on} />
          <line x1="4.2" y1="12.5" x2="10" y2="12.5" stroke={on} />
          <path d="M13.2 5.5v8.5M11.2 12l2 2 2-2" stroke={on} />
        </svg>
      );
    case "all":
      return (
        <svg {...common}>
          {play}
          <line x1="11" y1="1.6" x2="15.4" y2="1.6" stroke={on} strokeWidth={1.4} />
          <line x1="7.5" y1="3.5" x2="9" y2="3.5" stroke={on} />
          <line x1="2" y1="8" x2="9" y2="8" stroke={on} />
          <line x1="2" y1="12.5" x2="9" y2="12.5" stroke={on} />
          <path d="M13.2 3.5v10.5M11.2 12l2 2 2-2" stroke={on} />
        </svg>
      );
    case "procedure":
      return (
        <svg {...common}>
          {play}
          <g transform="translate(3.4 3) scale(0.8)">
          <path d="M4.5 1.8c-1.4 0-2 .5-2 1.8v2.6c0 1-.5 1.6-1.5 1.8 1 .2 1.5.8 1.5 1.8v2.6c0 1.3.6 1.8 2 1.8" stroke={on} strokeWidth={1.4} />
          <path d="M11.5 1.8c1.4 0 2 .5 2 1.8v2.6c0 1 .5 1.6 1.5 1.8-1 .2-1.5.8-1.5 1.8v2.6c0 1.3-.6 1.8-2 1.8" stroke={on} strokeWidth={1.4} />
          <line x1="5.6" y1="5" x2="10.4" y2="5" stroke={off} />
          <line x1="5.6" y1="8" x2="10.4" y2="8" stroke={off} />
          <line x1="5.6" y1="11" x2="9" y2="11" stroke={off} />
          </g>
        </svg>
      );
  }
}
