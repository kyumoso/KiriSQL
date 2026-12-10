import { useEffect, useRef, useState } from "react";

/**
 * 保護ロックのアイコン。ロックを掛けた瞬間に鍵が横にクルッと一回転し（縦軸まわり）、
 * 続けてツル（U 字の部分）が下りて閉まるアニメーションをする。
 * 解除するときはツルが持ち上がるだけ。形は lucide の Lock / LockOpen に合わせている。
 */
export function LockToggleIcon({ locked, size = 14 }: { locked: boolean; size?: number }) {
  const prev = useRef(locked);
  const [spinning, setSpinning] = useState(false);

  useEffect(() => {
    if (locked && !prev.current) {
      setSpinning(true);
      const t = window.setTimeout(() => setSpinning(false), 750);
      prev.current = locked;
      return () => window.clearTimeout(t);
    }
    prev.current = locked;
  }, [locked]);

  return (
    <span className={`lock-toggle-icon ${locked ? "locked" : "unlocked"} ${spinning ? "spin" : ""}`}>
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <defs>
        {/* ツルは本体より上の部分だけ見せる（開いたとき左の脚が本体に差さって見えるように） */}
        <clipPath id="lock-toggle-shackle-clip">
          <rect x="0" y="-4" width="24" height="15.2" />
        </clipPath>
      </defs>
      <g clipPath="url(#lock-toggle-shackle-clip)">
        <path className="lock-shackle" d="M7 14V7a5 5 0 0 1 10 0v4" />
      </g>
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    </svg>
    </span>
  );
}
