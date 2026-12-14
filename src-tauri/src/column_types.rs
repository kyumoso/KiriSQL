//! 実行結果の列の型名（ドライバが返す "VARCHAR" "INT4" "DECIMAL" など）から、
//! その列を数値として扱うかを決める。
//!
//! 以前は値ごとに「数字に見えるか」で判断していたため、文字列型の列（例: 顧客番号 VARCHAR）で
//! "030028" は文字扱い・"100041" は数値扱いとなり、同じ列の中で右寄せ・左寄せが混ざっていた。
//! src/columnTypes.ts と同じ判定にしておくこと。

/// 型名から分かること
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColumnKind {
    /// 数値型（INT, DECIMAL, FLOAT など）
    Numeric,
    /// 数値以外の型（文字列・日付・真偽値・JSON など）。値が数字だけでも文字列として扱う
    Other,
    /// 型名が取れなかった（SQLite の式の列など）。値を見て判断する
    Unknown,
}

const NUMERIC_TYPES: &[&str] = &[
    // MySQL / MariaDB
    "TINYINT", "SMALLINT", "MEDIUMINT", "INT", "INTEGER", "BIGINT", "DECIMAL", "NUMERIC", "DEC", "FIXED",
    "FLOAT", "DOUBLE", "DOUBLE PRECISION", "REAL", "YEAR",
    // PostgreSQL
    "INT2", "INT4", "INT8", "FLOAT4", "FLOAT8", "SERIAL", "SMALLSERIAL", "BIGSERIAL", "SERIAL2", "SERIAL4",
    "SERIAL8", "MONEY", "OID",
    // SQLite の宣言型でよく使われるもの
    "NUMBER",
];

pub fn column_kind(type_name: &str) -> ColumnKind {
    let t = type_name.trim().to_ascii_uppercase();
    if t.is_empty() || t == "NULL" {
        return ColumnKind::Unknown;
    }
    // "DECIMAL(10,2)" "INT UNSIGNED" "INT4[]" などから基本の型名だけ取り出す
    if t.ends_with("[]") {
        return ColumnKind::Other;
    }
    let base = t.split('(').next().unwrap_or("").trim();
    let base = base
        .strip_suffix(" UNSIGNED ZEROFILL")
        .or_else(|| base.strip_suffix(" ZEROFILL"))
        .or_else(|| base.strip_suffix(" UNSIGNED"))
        .or_else(|| base.strip_suffix(" SIGNED"))
        .unwrap_or(base)
        .trim();
    if NUMERIC_TYPES.contains(&base) {
        ColumnKind::Numeric
    } else {
        ColumnKind::Other
    }
}

/// 型が分かっていて、数値型ではない列か（値が数字だけでも文字列として扱う列）
pub fn is_text_column(type_name: &str) -> bool {
    column_kind(type_name) == ColumnKind::Other
}

/// 列ごとの「文字列として扱う」フラグ。型名が足りない列は false（値を見て判断）
pub fn text_flags(types: &[String], count: usize) -> Vec<bool> {
    (0..count).map(|i| types.get(i).is_some_and(|t| is_text_column(t))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds() {
        for t in ["INT", "INT UNSIGNED", "BIGINT UNSIGNED", "DECIMAL", "decimal(10,2)", "DOUBLE", "INT4", "NUMERIC", "FLOAT8", "YEAR", "INTEGER"] {
            assert_eq!(column_kind(t), ColumnKind::Numeric, "{t}");
        }
        for t in ["VARCHAR", "CHAR", "TEXT", "BPCHAR", "DATE", "DATETIME", "TIMESTAMPTZ", "BOOLEAN", "BOOL", "JSON", "INT4[]", "UUID", "BLOB"] {
            assert_eq!(column_kind(t), ColumnKind::Other, "{t}");
        }
        for t in ["", "  ", "NULL"] {
            assert_eq!(column_kind(t), ColumnKind::Unknown, "{t:?}");
        }
    }

    #[test]
    fn flags_pad_missing_types() {
        assert_eq!(text_flags(&["VARCHAR".into(), "INT".into()], 3), vec![true, false, false]);
    }
}
