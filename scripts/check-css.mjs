// styles.css の閉じ忘れ（`}` 抜け）を検出する。
// マージの衝突解消で `}` が消えると、以降のルールが全部ネストされて効かなくなるため、ビルド前に止める。
import { readFileSync } from "node:fs";

const file = new URL("../src/styles.css", import.meta.url);
const src = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

const stack = [];
const problems = [];
src.split("\n").forEach((line, i) => {
  const t = line.trim();
  // 行頭（インデントなし）から始まる新しいルールが、通常のルールの中に入っている
  if (stack.length && line && !/^\s/.test(line) && t && !t.startsWith("}")) {
    const top = stack[stack.length - 1];
    if (!top.text.startsWith("@")) {
      problems.push(`${top.line}行目の「${top.text}」が閉じられていません（${i + 1}行目で次のルールが始まっています）`);
      stack.pop();
    }
  }
  for (const ch of line) {
    if (ch === "{") stack.push({ line: i + 1, text: t });
    else if (ch === "}") stack.pop();
  }
});
for (const s of stack) problems.push(`${s.line}行目の「${s.text}」が閉じられていません（ファイル末尾）`);

if (problems.length) {
  console.error("src/styles.css の波かっこが閉じていません:\n" + problems.map((p) => "  - " + p).join("\n"));
  process.exit(1);
}
console.log("styles.css: OK");
