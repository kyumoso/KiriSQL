use crate::models::XlsxSheetInput;
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Workbook};
use std::fs;

fn is_pure_number(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return false;
    }
    let bytes = t.as_bytes();
    let mut i = 0;
    if bytes[i] == b'-' {
        i += 1;
        if i >= bytes.len() {
            return false;
        }
    }
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_len = i - int_start;
    if int_len == 0 {
        return false;
    }
    // Preserve leading-zero strings like "0001" as text!
    if int_len > 1 && bytes[int_start] == b'0' {
        return false;
    }
    if i == bytes.len() {
        return true;
    }
    if bytes[i] != b'.' {
        return false;
    }
    i += 1;
    let frac_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    i == bytes.len() && i > frac_start
}

fn sanitize_sheet_name(raw: &str, fallback_idx: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            ':' | '\\' | '/' | '?' | '*' | '[' | ']' => '_',
            _ => c,
        })
        .take(31)
        .collect();
    if cleaned.trim().is_empty() {
        format!("結果{}", fallback_idx + 1)
    } else {
        cleaned
    }
}

pub fn export_xlsx(
    path: &str,
    sheets: &[XlsxSheetInput],
    include_logical_headers: bool,
) -> Result<(), String> {
    let mut wb = Workbook::new();
    let border_col = Color::RGB(0x595959);

    let phys_hdr_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_background_color(Color::RGB(0xC6EFCE))
        .set_font_color(Color::RGB(0x1B4D2E))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::VerticalCenter);

    let logic_hdr_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.5)
        .set_background_color(Color::RGB(0xE2EFDA))
        .set_font_color(Color::RGB(0x2F5538))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::VerticalCenter);

    let text_cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_num_format("@")
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::VerticalCenter);

    let num_cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::Right)
        .set_align(FormatAlign::VerticalCenter);

    let null_cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_italic()
        .set_font_color(Color::RGB(0x888888))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::VerticalCenter);

    let mut used_names: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (s_idx, sheet) in sheets.iter().enumerate() {
        let ws = wb.add_worksheet();
        let base_name = sanitize_sheet_name(&sheet.sheet_title, s_idx);
        let mut name = base_name.clone();
        let mut suffix_n = 2usize;
        while used_names.contains(&name.to_lowercase()) {
            let suffix = format!("_{suffix_n}");
            let max_base = 31usize.saturating_sub(suffix.len());
            let trunc: String = base_name.chars().take(max_base).collect();
            name = format!("{trunc}{suffix}");
            suffix_n += 1;
        }
        used_names.insert(name.to_lowercase());
        ws.set_name(&name).map_err(|e| e.to_string())?;

        let col_count = sheet.columns.len();
        let has_logical = include_logical_headers
            && sheet.logical_headers.iter().any(|l| !l.trim().is_empty());

        // Per-column unified numeric vs text format check
        let mut col_is_numeric = vec![false; col_count];
        let text_cols = crate::column_types::text_flags(&sheet.column_types, col_count);
        for c in 0..col_count {
            if text_cols[c] {
                continue;
            }
            let mut saw_val = false;
            let mut all_num = true;
            for r in sheet.rows.iter() {
                if let Some(Some(v)) = r.get(c) {
                    if !v.trim().is_empty() {
                        saw_val = true;
                        if !is_pure_number(v) {
                            all_num = false;
                            break;
                        }
                    }
                }
            }
            col_is_numeric[c] = saw_val && all_num;
        }

        let mut max_widths = vec![10usize; col_count];
        for (c, col_name) in sheet.columns.iter().enumerate() {
            ws.write_string_with_format(0, c as u16, col_name, &phys_hdr_fmt)
                .map_err(|e| e.to_string())?;
            max_widths[c] = max_widths[c].max(col_name.chars().count() + 4);
        }

        let mut row_offset: u32 = 1;
        if has_logical {
            for c in 0..col_count {
                let lg = sheet
                    .logical_headers
                    .get(c)
                    .map(|s| s.as_str())
                    .unwrap_or("");
                ws.write_string_with_format(1, c as u16, lg, &logic_hdr_fmt)
                    .map_err(|e| e.to_string())?;
                max_widths[c] = max_widths[c].max(lg.chars().count() * 2 + 2);
            }
            row_offset = 2;
        }

        for (r_idx, row) in sheet.rows.iter().enumerate() {
            let excel_r = row_offset + r_idx as u32;
            for c in 0..col_count {
                match row.get(c).and_then(|x| x.as_deref()) {
                    None => {
                        ws.write_string_with_format(excel_r, c as u16, "", &null_cell_fmt)
                            .map_err(|e| e.to_string())?;
                    }
                    Some(v) => {
                        if col_is_numeric[c] {
                            if let Ok(num) = v.trim().parse::<f64>() {
                                ws.write_number_with_format(excel_r, c as u16, num, &num_cell_fmt)
                                    .map_err(|e| e.to_string())?;
                            } else {
                                ws.write_string_with_format(excel_r, c as u16, v, &text_cell_fmt)
                                    .map_err(|e| e.to_string())?;
                            }
                        } else {
                            ws.write_string_with_format(excel_r, c as u16, v, &text_cell_fmt)
                                .map_err(|e| e.to_string())?;
                        }
                        let approx = v.chars().map(|ch| if ch.is_ascii() { 1 } else { 2 }).sum::<usize>();
                        max_widths[c] = max_widths[c].max(approx + 3);
                    }
                }
            }
        }

        for (c, w) in max_widths.iter().enumerate() {
            let _ = ws.set_column_width(c as u16, (*w).min(48) as f64);
        }
    }

    wb.save(path).map_err(|e| format!("Excel保存エラー: {e}"))
}

pub fn export_delimited(
    path: &str,
    columns: &[String],
    rows: &[Vec<Option<String>>],
    is_tsv: bool,
) -> Result<(), String> {
    let sep = if is_tsv { "\t" } else { "," };
    let escape = |s: &str| -> String {
        if is_tsv {
            s.replace(['\r', '\n', '\t'], " ")
        } else if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_string()
        }
    };

    let mut lines = Vec::with_capacity(rows.len() + 1);
    lines.push(columns.iter().map(|c| escape(c)).collect::<Vec<_>>().join(sep));
    for r in rows {
        let cells: Vec<String> = (0..columns.len())
            .map(|i| match r.get(i).and_then(|x| x.as_deref()) {
                Some(v) => escape(v),
                None => String::new(),
            })
            .collect();
        lines.push(cells.join(sep));
    }

    let mut bytes = Vec::new();
    if !is_tsv {
        // UTF-8 BOM for clean Excel opening
        bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    bytes.extend_from_slice(lines.join("\n").as_bytes());
    fs::write(path, bytes).map_err(|e| format!("ファイル保存エラー: {e}"))
}

pub fn export_schema_doc_xlsx(
    path: &str,
    db_name: &str,
    tables: &[crate::models::TableMeta],
) -> Result<(), String> {
    let mut wb = Workbook::new();
    let border_col = Color::RGB(0x595959);

    let hdr_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_background_color(Color::RGB(0xC6EFCE))
        .set_font_color(Color::RGB(0x1B4D2E))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col);

    let cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col);

    let pk_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_background_color(Color::RGB(0xFFF0F2))
        .set_font_color(Color::RGB(0xB71C1C))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col);

    // Sheet 1: Table Index
    let idx_ws = wb.add_worksheet();
    idx_ws.set_name("テーブル一覧").map_err(|e| e.to_string())?;
    let idx_headers = ["#", "スキーマ", "テーブル名", "論理名", "種別", "カラム数"];
    for (c, h) in idx_headers.iter().enumerate() {
        idx_ws
            .write_string_with_format(0, c as u16, *h, &hdr_fmt)
            .map_err(|e| e.to_string())?;
    }
    for (i, t) in tables.iter().enumerate() {
        let r = (i + 1) as u32;
        idx_ws.write_number_with_format(r, 0, (i + 1) as f64, &cell_fmt).map_err(|e| e.to_string())?;
        idx_ws.write_string_with_format(r, 1, &t.schema, &cell_fmt).map_err(|e| e.to_string())?;
        idx_ws.write_string_with_format(r, 2, &t.name, &cell_fmt).map_err(|e| e.to_string())?;
        idx_ws.write_string_with_format(r, 3, t.logical_comment.as_deref().unwrap_or(""), &cell_fmt).map_err(|e| e.to_string())?;
        idx_ws.write_string_with_format(r, 4, &t.table_type, &cell_fmt).map_err(|e| e.to_string())?;
        idx_ws.write_number_with_format(r, 5, t.columns.len() as f64, &cell_fmt).map_err(|e| e.to_string())?;
    }
    let _ = idx_ws.set_column_width(0, 6.0);
    let _ = idx_ws.set_column_width(1, 16.0);
    let _ = idx_ws.set_column_width(2, 32.0);
    let _ = idx_ws.set_column_width(3, 32.0);
    let _ = idx_ws.set_column_width(4, 10.0);
    let _ = idx_ws.set_column_width(5, 10.0);

    // Individual Table Sheets (deduped Excel sheet names <= 31 chars)
    let mut used_names = std::collections::HashSet::new();
    used_names.insert("テーブル一覧".to_lowercase());
    for (ti, t) in tables.iter().enumerate() {
        let base_name = sanitize_sheet_name(&t.name, ti);
        let mut sname = base_name.clone();
        let mut suffix_n = 2usize;
        while used_names.contains(&sname.to_lowercase()) {
            let suffix = format!("_{suffix_n}");
            let max_base = 31usize.saturating_sub(suffix.len());
            let base: String = base_name.chars().take(max_base).collect();
            sname = format!("{base}{suffix}");
            suffix_n += 1;
        }
        used_names.insert(sname.to_lowercase());

        let ws = wb.add_worksheet();
        ws.set_name(&sname).map_err(|e| e.to_string())?;
        let title_line = format!(
            "{} / {}.{}{}",
            db_name,
            t.schema,
            t.name,
            t.logical_comment
                .as_deref()
                .map(|l| format!(" ({l})"))
                .unwrap_or_default()
        );
        ws.write_string_with_format(0, 0, &title_line, &hdr_fmt).map_err(|e| e.to_string())?;
        let col_headers = ["#", "カラム名", "論理名", "データ型", "PK", "NULL許可", "デフォルト値"];
        for (c, h) in col_headers.iter().enumerate() {
            ws.write_string_with_format(2, c as u16, *h, &hdr_fmt).map_err(|e| e.to_string())?;
        }
        for (ci, col) in t.columns.iter().enumerate() {
            let r = (ci + 3) as u32;
            let fmt = if col.is_primary_key { &pk_fmt } else { &cell_fmt };
            ws.write_number_with_format(r, 0, (ci + 1) as f64, fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 1, &col.name, fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 2, col.logical_comment.as_deref().unwrap_or(""), fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 3, &col.data_type, fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 4, if col.is_primary_key { "PK" } else { "" }, fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 5, if col.is_nullable { "YES" } else { "NOT NULL" }, fmt).map_err(|e| e.to_string())?;
            ws.write_string_with_format(r, 6, col.default_value.as_deref().unwrap_or(""), fmt).map_err(|e| e.to_string())?;
        }
        let _ = ws.set_column_width(0, 6.0);
        let _ = ws.set_column_width(1, 26.0);
        let _ = ws.set_column_width(2, 28.0);
        let _ = ws.set_column_width(3, 20.0);
        let _ = ws.set_column_width(4, 6.0);
        let _ = ws.set_column_width(5, 11.0);
        let _ = ws.set_column_width(6, 18.0);
    }

    wb.save(path).map_err(|e| format!("テーブル定義書保存エラー: {e}"))
}

pub fn export_er_xlsx(
    path: &str,
    db_name: &str,
    tables: &[crate::models::TableMeta],
) -> Result<(), String> {
    let mut wb = Workbook::new();
    let border_col = Color::RGB(0x595959);
    let soft_border = Color::RGB(0xB8C2CC);

    let title_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(13.0)
        .set_font_color(Color::RGB(0x111418));

    let sub_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.5)
        .set_font_color(Color::RGB(0x5B636E));

    let hdr_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_background_color(Color::RGB(0xC6EFCE))
        .set_font_color(Color::RGB(0x1B4D2E))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col)
        .set_align(FormatAlign::VerticalCenter);

    let card_hdr_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(10.0)
        .set_background_color(Color::RGB(0x1F2937))
        .set_font_color(Color::RGB(0xFFFFFF))
        .set_border(FormatBorder::Thin)
        .set_border_color(border_col);

    let card_sub_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.0)
        .set_background_color(Color::RGB(0xE2F6ED))
        .set_font_color(Color::RGB(0x00744A))
        .set_border(FormatBorder::Thin)
        .set_border_color(soft_border);

    let pk_cell_fmt = Format::new()
        .set_bold()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.5)
        .set_background_color(Color::RGB(0xFFE4EB))
        .set_font_color(Color::RGB(0xA3214F))
        .set_border(FormatBorder::Thin)
        .set_border_color(soft_border);

    let fk_cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.5)
        .set_background_color(Color::RGB(0xE2F6ED))
        .set_font_color(Color::RGB(0x00744A))
        .set_border(FormatBorder::Thin)
        .set_border_color(soft_border);

    let cell_fmt = Format::new()
        .set_font_name("Yu Gothic UI")
        .set_font_size(9.5)
        .set_border(FormatBorder::Thin)
        .set_border_color(soft_border);

    let real_tables: Vec<&crate::models::TableMeta> =
        tables.iter().filter(|t| t.table_type != "VIEW").collect();

    let mut pk_owners: std::collections::HashMap<String, Vec<(&str, &str)>> =
        std::collections::HashMap::new();
    for t in &real_tables {
        let pks: Vec<_> = t.columns.iter().filter(|c| c.is_primary_key).collect();
        if pks.len() == 1 {
            pk_owners
                .entry(pks[0].name.to_lowercase())
                .or_default()
                .push((t.name.as_str(), pks[0].name.as_str()));
        }
    }

    struct RelRow {
        kind: &'static str,
        src_schema: String,
        src_table: String,
        src_logic: String,
        src_col: String,
        cardinality: &'static str,
        tgt_table: String,
        tgt_col: String,
        constraint: String,
    }
    let mut rel_rows: Vec<RelRow> = Vec::new();
    let mut fk_col_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();

    for t in &real_tables {
        let mut explicit_cols = std::collections::HashSet::new();
        for fk in &t.foreign_keys {
            explicit_cols.insert(fk.source_column.to_lowercase());
            let nullable = t
                .columns
                .iter()
                .find(|c| c.name.eq_ignore_ascii_case(&fk.source_column))
                .map(|c| c.is_nullable)
                .unwrap_or(true);
            fk_col_map.insert(
                format!("{}.{}.{}", t.schema, t.name, fk.source_column).to_lowercase(),
                format!("FK -> {}.{}", fk.target_table, fk.target_column),
            );
            rel_rows.push(RelRow {
                kind: "FK",
                src_schema: t.schema.clone(),
                src_table: t.name.clone(),
                src_logic: t.logical_comment.clone().unwrap_or_default(),
                src_col: fk.source_column.clone(),
                cardinality: if nullable { "多 対 0..1" } else { "多 対 1" },
                tgt_table: fk.target_table.clone(),
                tgt_col: fk.target_column.clone(),
                constraint: fk.constraint_name.clone(),
            });
        }
        let single_pk = t.columns.iter().filter(|c| c.is_primary_key).count() == 1;
        for c in &t.columns {
            let low = c.name.to_lowercase();
            if explicit_cols.contains(&low) || (single_pk && c.is_primary_key) || low == "id" {
                continue;
            }
            if let Some(owners) = pk_owners.get(&low) {
                let others: Vec<_> = owners
                    .iter()
                    .filter(|(tn, _)| !tn.eq_ignore_ascii_case(&t.name))
                    .collect();
                if others.len() == 1 {
                    let (tgt_tn, tgt_col) = others[0];
                    fk_col_map.insert(
                        format!("{}.{}.{}", t.schema, t.name, c.name).to_lowercase(),
                        format!("FK? -> {tgt_tn}.{tgt_col}"),
                    );
                    rel_rows.push(RelRow {
                        kind: "推定FK?",
                        src_schema: t.schema.clone(),
                        src_table: t.name.clone(),
                        src_logic: t.logical_comment.clone().unwrap_or_default(),
                        src_col: c.name.clone(),
                        cardinality: if c.is_nullable { "多 対 0..1" } else { "多 対 1" },
                        tgt_table: (*tgt_tn).to_string(),
                        tgt_col: (*tgt_col).to_string(),
                        constraint: "列名一致から推定".to_string(),
                    });
                }
            }
        }
    }

    // Sheet 1: Visual ER Card Grid Map
    let map_ws = wb.add_worksheet();
    map_ws.set_name("ER図マップ").map_err(|e| e.to_string())?;
    map_ws
        .write_string_with_format(0, 0, &format!("{db_name} ER図マップ"), &title_fmt)
        .map_err(|e| e.to_string())?;
    map_ws
        .write_string_with_format(
            1,
            0,
            &format!(
                "テーブル {} 件 / リレーション {} 件（桃: PK / 緑: FK・参照先）",
                real_tables.len(),
                rel_rows.len()
            ),
            &sub_fmt,
        )
        .map_err(|e| e.to_string())?;

    let grid_cols: usize = 4;
    let card_span_cols: u16 = 4;
    let mut col_cur_row = vec![3u32; grid_cols];

    for c_block in 0..grid_cols {
        let base_c = (c_block as u16) * card_span_cols;
        let _ = map_ws.set_column_width(base_c, 7.0);
        let _ = map_ws.set_column_width(base_c + 1, 24.0);
        let _ = map_ws.set_column_width(base_c + 2, 20.0);
        let _ = map_ws.set_column_width(base_c + 3, 3.0);
    }

    for (idx, t) in real_tables.iter().enumerate() {
        let cb = idx % grid_cols;
        let base_c = (cb as u16) * card_span_cols;
        let mut r = col_cur_row[cb];

        let title = if let Some(ref lg) = t.logical_comment {
            if !lg.trim().is_empty() {
                format!("{} ({})", t.name, lg.trim())
            } else {
                t.name.clone()
            }
        } else {
            t.name.clone()
        };
        map_ws
            .merge_range(r, base_c, r, base_c + 2, &title, &card_hdr_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;

        map_ws
            .write_string_with_format(r, base_c, "KEY", &card_sub_fmt)
            .map_err(|e| e.to_string())?;
        map_ws
            .write_string_with_format(r, base_c + 1, "カラム名", &card_sub_fmt)
            .map_err(|e| e.to_string())?;
        map_ws
            .write_string_with_format(r, base_c + 2, "型 / 参照先", &card_sub_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;

        for col in &t.columns {
            let fk_key = format!("{}.{}.{}", t.schema, t.name, col.name).to_lowercase();
            let fk_info = fk_col_map.get(&fk_key);
            let key_tag = match (col.is_primary_key, fk_info) {
                (true, Some(fi)) if fi.starts_with("FK?") => "PK,FK?",
                (true, Some(_)) => "PK,FK",
                (true, None) => "PK",
                (false, Some(fi)) if fi.starts_with("FK?") => "FK?",
                (false, Some(_)) => "FK",
                (false, None) => "",
            };
            let fmt = if col.is_primary_key {
                &pk_cell_fmt
            } else if fk_info.is_some() {
                &fk_cell_fmt
            } else {
                &cell_fmt
            };
            let type_or_ref = if let Some(fi) = fk_info {
                format!("{} ({})", col.data_type, fi)
            } else {
                col.data_type.clone()
            };
            map_ws
                .write_string_with_format(r, base_c, key_tag, fmt)
                .map_err(|e| e.to_string())?;
            map_ws
                .write_string_with_format(r, base_c + 1, &col.name, fmt)
                .map_err(|e| e.to_string())?;
            map_ws
                .write_string_with_format(r, base_c + 2, &type_or_ref, fmt)
                .map_err(|e| e.to_string())?;
            r += 1;
        }
        col_cur_row[cb] = r + 2;
    }

    // Sheet 2: Relations List
    let rel_ws = wb.add_worksheet();
    rel_ws.set_name("リレーション一覧").map_err(|e| e.to_string())?;
    let rel_headers = [
        "#",
        "種別",
        "スキーマ",
        "参照元テーブル",
        "論理名",
        "参照元カラム",
        "多重度",
        "参照先テーブル",
        "参照先カラム",
        "制約名 / 備考",
    ];
    for (c, h) in rel_headers.iter().enumerate() {
        rel_ws
            .write_string_with_format(0, c as u16, *h, &hdr_fmt)
            .map_err(|e| e.to_string())?;
    }
    for (i, rr) in rel_rows.iter().enumerate() {
        let r = (i + 1) as u32;
        let fmt = if rr.kind == "FK" { &fk_cell_fmt } else { &cell_fmt };
        rel_ws.write_number_with_format(r, 0, (i + 1) as f64, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 1, rr.kind, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 2, &rr.src_schema, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 3, &rr.src_table, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 4, &rr.src_logic, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 5, &rr.src_col, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 6, rr.cardinality, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 7, &rr.tgt_table, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 8, &rr.tgt_col, fmt).map_err(|e| e.to_string())?;
        rel_ws.write_string_with_format(r, 9, &rr.constraint, fmt).map_err(|e| e.to_string())?;
    }
    for (c, w) in [6.0, 10.0, 14.0, 24.0, 22.0, 22.0, 13.0, 24.0, 22.0, 26.0]
        .iter()
        .enumerate()
    {
        let _ = rel_ws.set_column_width(c as u16, *w);
    }

    // Sheet 3: All Tables & Columns Flat Catalog
    let cat_ws = wb.add_worksheet();
    cat_ws.set_name("テーブル・カラム一覧").map_err(|e| e.to_string())?;
    let cat_headers = [
        "スキーマ",
        "テーブル名",
        "テーブル論理名",
        "種別",
        "カラム名",
        "カラム論理名",
        "データ型",
        "PK",
        "FK参照先",
        "NULL",
        "デフォルト値",
    ];
    for (c, h) in cat_headers.iter().enumerate() {
        cat_ws
            .write_string_with_format(0, c as u16, *h, &hdr_fmt)
            .map_err(|e| e.to_string())?;
    }
    let mut row_cursor: u32 = 1;
    for t in tables {
        for col in &t.columns {
            let fk_key = format!("{}.{}.{}", t.schema, t.name, col.name).to_lowercase();
            let fk_str = fk_col_map.get(&fk_key).map(|s| s.as_str()).unwrap_or("");
            let fmt = if col.is_primary_key {
                &pk_cell_fmt
            } else if !fk_str.is_empty() {
                &fk_cell_fmt
            } else {
                &cell_fmt
            };
            cat_ws.write_string_with_format(row_cursor, 0, &t.schema, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 1, &t.name, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 2, t.logical_comment.as_deref().unwrap_or(""), fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 3, &t.table_type, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 4, &col.name, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 5, col.logical_comment.as_deref().unwrap_or(""), fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 6, &col.data_type, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 7, if col.is_primary_key { "PK" } else { "" }, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 8, fk_str, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 9, if col.is_nullable { "YES" } else { "NOT NULL" }, fmt).map_err(|e| e.to_string())?;
            cat_ws.write_string_with_format(row_cursor, 10, col.default_value.as_deref().unwrap_or(""), fmt).map_err(|e| e.to_string())?;
            row_cursor += 1;
        }
    }
    for (c, w) in [14.0, 24.0, 24.0, 9.0, 24.0, 24.0, 18.0, 6.0, 28.0, 11.0, 18.0]
        .iter()
        .enumerate()
    {
        let _ = cat_ws.set_column_width(c as u16, *w);
    }

    wb.save(path).map_err(|e| format!("ER図Excel保存エラー: {e}"))
}
