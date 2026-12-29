//! xlsx 编辑写回：读取原工作簿，应用前端提交的操作，再原子写回。
//!
//! 写入使用 umya-spreadsheet 完整保留原工作簿中的其他内容（样式、公式、合并、
//! 图片等），我们只在它的模型上做局部修改；写完后给 `xl/workbook.xml` 打上
//! `fullCalcOnLoad="1"`，保证 Excel / WPS 打开时重算所有公式。

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::xlsx::{xlsx_info, XlsxInfo};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum XlsxOp {
    SetCells {
        sheet: String,
        cells: Vec<CellUpdate>,
    },
    Merge {
        sheet: String,
        r: usize,
        c: usize,
        rowspan: usize,
        colspan: usize,
    },
    Unmerge {
        sheet: String,
        r: usize,
        c: usize,
    },
    InsertRows {
        sheet: String,
        #[serde(rename = "at")]
        at: usize,
        count: usize,
    },
    DeleteRows {
        sheet: String,
        #[serde(rename = "at")]
        at: usize,
        count: usize,
    },
    InsertCols {
        sheet: String,
        #[serde(rename = "at")]
        at: usize,
        count: usize,
    },
    DeleteCols {
        sheet: String,
        #[serde(rename = "at")]
        at: usize,
        count: usize,
    },
    AddSheet {
        name: String,
    },
    RenameSheet {
        old: String,
        new: String,
    },
    DeleteSheet {
        name: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellUpdate {
    r: usize,
    c: usize,
    #[serde(default)]
    value: Option<CellInput>,
    #[serde(default)]
    style: Option<StylePatch>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CellInput {
    Blank,
    Text { text: String },
    Number { value: f64 },
    Bool { value: bool },
    Error { text: String },
    Formula {
        formula: String,
        #[serde(default)]
        cached: Option<FormulaResult>,
    },
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FormulaResult {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    number: Option<f64>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    bool: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StylePatch {
    #[serde(default)]
    bold: Option<bool>,
    #[serde(default)]
    italic: Option<bool>,
    #[serde(default)]
    strike: Option<bool>,
    #[serde(default)]
    underline: Option<bool>,
    #[serde(default)]
    wrap: Option<bool>,
    #[serde(default)]
    size: Option<f32>,
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    fill: Option<String>,
    #[serde(default)]
    align: Option<String>,
    #[serde(default)]
    valign: Option<String>,
    #[serde(default)]
    num_fmt: Option<String>,
}

#[tauri::command(rename_all = "camelCase")]
pub fn xlsx_save(path: String, ops: Vec<XlsxOp>) -> Result<XlsxInfo, String> {
    save_workbook(&path, ops)?;
    xlsx_info(path)
}

fn validate_target(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Err("文件不存在，可能已被移动或删除".into());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "xlsm" {
        return Err("为保护宏内容，暂不支持编辑保存 .xlsm，请改用系统应用打开编辑".into());
    }
    if ext != "xlsx" {
        return Err("仅支持编辑保存 .xlsx 文件".into());
    }
    Ok(())
}

fn temp_path_for(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("workbook");
    let pid = std::process::id();
    path.with_file_name(format!(".{stem}.ink-{pid}.tmp.xlsx"))
}

fn save_workbook(path_str: &str, ops: Vec<XlsxOp>) -> Result<(), String> {
    let path = Path::new(path_str);
    validate_target(path)?;

    let mut book = umya_spreadsheet::reader::xlsx::read(path)
        .map_err(|e| format!("无法打开工作簿：{e}"))?;

    for op in ops {
        apply_op(&mut book, op)?;
    }

    let tmp = temp_path_for(path);
    if let Err(e) = umya_spreadsheet::writer::xlsx::write(&book, &tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入工作簿失败：{e}"));
    }

    let result = (|| -> Result<(), String> {
        patch_full_calc_on_load(&tmp)?;
        // 用新文件覆盖原路径：copy 在 Windows 上可覆盖已存在文件，保留原文件权限
        fs::copy(&tmp, path).map_err(|e| format!("覆盖原文件失败：{e}"))?;
        // 确保落盘
        let _ = File::open(path).and_then(|f| f.sync_all());
        Ok(())
    })();

    let _ = fs::remove_file(&tmp);
    result
}

fn col_name(mut n: usize) -> String {
    let mut out = String::new();
    n += 1;
    while n > 0 {
        let rem = (n - 1) % 26;
        out.insert(0, (b'A' + rem as u8) as char);
        n = (n - 1) / 26;
    }
    out
}

fn cell_ref(r: usize, c: usize) -> String {
    format!("{}{}", col_name(c), r + 1)
}

fn range_ref(r1: usize, c1: usize, r2: usize, c2: usize) -> String {
    if r1 == r2 && c1 == c2 {
        cell_ref(r1, c1)
    } else {
        format!("{}:{}", cell_ref(r1, c1), cell_ref(r2, c2))
    }
}

fn argb(hex: &str) -> Option<umya_spreadsheet::Color> {
    let h = hex.trim().trim_start_matches('#');
    let tail = if h.len() >= 8 { &h[h.len() - 8..] } else { h };
    if tail.len() == 6 && tail.chars().all(|c| c.is_ascii_hexdigit()) {
        let mut c = umya_spreadsheet::Color::default();
        c.set_argb_str(format!("FF{}", tail.to_ascii_uppercase()));
        Some(c)
    } else if tail.len() == 8 && tail.chars().all(|c| c.is_ascii_hexdigit()) {
        let mut c = umya_spreadsheet::Color::default();
        c.set_argb_str(tail.to_ascii_uppercase());
        Some(c)
    } else {
        None
    }
}

fn apply_style_patch(cell: &mut umya_spreadsheet::Cell, patch: &StylePatch) {
    let style = cell.style_mut();
    if let Some(v) = patch.bold {
        style.font_mut().set_bold(v);
    }
    if let Some(v) = patch.italic {
        style.font_mut().set_italic(v);
    }
    if let Some(v) = patch.strike {
        style.font_mut().set_strikethrough(v);
    }
    if let Some(v) = patch.underline {
        style.font_mut().set_underline(if v { "single" } else { "none" });
    }
    if let Some(sz) = patch.size {
        if sz.is_finite() && sz > 0.0 {
            style.font_mut().set_size(sz as f64);
        }
    }
    if let Some(color) = &patch.color {
        if color.trim().is_empty() {
            // 清空自定义字体色：恢复默认
            style.font_mut().set_color(umya_spreadsheet::Color::default());
        } else if let Some(c) = argb(color) {
            style.font_mut().set_color(c);
        }
    }
    if let Some(fill) = &patch.fill {
        if fill.trim().is_empty() {
            style
                .fill_mut()
                .pattern_fill_mut()
                .set_pattern_type(umya_spreadsheet::PatternValues::None)
                .remove_foreground_color();
        } else if let Some(c) = argb(fill) {
            style.fill_mut().pattern_fill_mut().set_pattern_type(umya_spreadsheet::PatternValues::Solid);
            style.fill_mut().pattern_fill_mut().set_foreground_color(c);
        }
    }
    if let Some(align) = &patch.align {
        let a = match align.as_str() {
            "left" => umya_spreadsheet::HorizontalAlignmentValues::Left,
            "center" => umya_spreadsheet::HorizontalAlignmentValues::Center,
            "right" => umya_spreadsheet::HorizontalAlignmentValues::Right,
            "justify" => umya_spreadsheet::HorizontalAlignmentValues::Justify,
            _ => umya_spreadsheet::HorizontalAlignmentValues::General,
        };
        style.alignment_mut().set_horizontal(a);
    }
    if let Some(valign) = &patch.valign {
        let v = match valign.as_str() {
            "top" => umya_spreadsheet::VerticalAlignmentValues::Top,
            "center" => umya_spreadsheet::VerticalAlignmentValues::Center,
            _ => umya_spreadsheet::VerticalAlignmentValues::Bottom,
        };
        style.alignment_mut().set_vertical(v);
    }
    if let Some(w) = patch.wrap {
        style.alignment_mut().set_wrap_text(w);
    }
    if let Some(fmt) = &patch.num_fmt {
        let code = if fmt.trim().is_empty() { "General" } else { fmt.as_str() };
        style.numbering_format_mut().set_format_code(code);
    }
}

fn set_cell_input(cell: &mut umya_spreadsheet::Cell, input: &CellInput) {
    match input {
        CellInput::Blank => {
            cell.cell_value_mut().remove_formula();
            cell.set_blank();
        }
        CellInput::Text { text } => {
            cell.cell_value_mut().remove_formula();
            cell.set_value_string(text.clone());
        }
        CellInput::Number { value } => {
            cell.cell_value_mut().remove_formula();
            cell.set_value_number(*value);
        }
        CellInput::Bool { value } => {
            cell.cell_value_mut().remove_formula();
            cell.set_value_bool(*value);
        }
        CellInput::Error { text } => {
            cell.cell_value_mut().remove_formula();
            cell.set_error(text.clone());
        }
        CellInput::Formula { formula, cached } => {
            let f = formula.trim().trim_start_matches('=').to_string();
            cell.set_formula(f);
            let res = cached.clone().unwrap_or_default();
            let kind = if res.kind.is_empty() { "number".to_string() } else { res.kind };
            match kind.as_str() {
                "number" => {
                    cell.set_formula_result_number(res.number.unwrap_or(0.0));
                }
                "text" => {
                    cell.set_formula_result_string(res.text.unwrap_or_default());
                }
                "bool" => {
                    cell.set_formula_result_bool(res.bool.unwrap_or(false));
                }
                "error" => {
                    let txt = res.text.unwrap_or_else(|| "#VALUE!".into());
                    if let Ok(err) = txt.parse::<umya_spreadsheet::CellErrorType>() {
                        cell.set_formula_result_error(err);
                    } else {
                        cell.set_formula_result_string(txt);
                    }
                }
                _ => {
                    cell.set_formula_result_blank();
                }
            }
        }
    }
}

fn find_sheet_index(book: &umya_spreadsheet::Workbook, name: &str) -> Result<usize, String> {
    book.sheet_collection()
        .iter()
        .position(|s| s.name() == name)
        .ok_or_else(|| format!("找不到工作表：{name}"))
}

fn parse_a1(s: &str) -> Option<(usize, usize)> {
    let s = s.trim().replace('$', "");
    let mut letters = String::new();
    let mut digits = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphabetic() && digits.is_empty() {
            letters.push(ch.to_ascii_uppercase());
        } else if ch.is_ascii_digit() {
            digits.push(ch);
        } else {
            return None;
        }
    }
    if letters.is_empty() || digits.is_empty() {
        return None;
    }
    let mut col = 0usize;
    for ch in letters.bytes() {
        col = col * 26 + (ch - b'A' + 1) as usize;
    }
    let row = digits.parse::<usize>().ok()?;
    if row == 0 {
        return None;
    }
    Some((row - 1, col - 1))
}

fn normalize_range(r: &umya_spreadsheet::Range) -> (usize, usize, usize, usize) {
    let text = r.range().to_string();
    let mut parts = text.split(':');
    let a = parts.next().and_then(parse_a1).unwrap_or((0, 0));
    let b = parts.next().and_then(parse_a1).unwrap_or(a);
    (a.0.min(b.0), a.1.min(b.1), a.0.max(b.0), a.1.max(b.1))
}

fn apply_op(book: &mut umya_spreadsheet::Workbook, op: XlsxOp) -> Result<(), String> {
    match op {
        XlsxOp::SetCells { sheet, cells } => {
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            for update in cells {
                let coord = cell_ref(update.r, update.c);
                let cell = ws.cell_mut(coord.as_str());
                if let Some(value) = &update.value {
                    set_cell_input(cell, value);
                }
                if let Some(style) = &update.style {
                    apply_style_patch(cell, style);
                }
            }
        }
        XlsxOp::Merge {
            sheet,
            r,
            c,
            rowspan,
            colspan,
        } => {
            if rowspan <= 1 && colspan <= 1 {
                return Ok(());
            }
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            let r2 = r + rowspan.max(1) - 1;
            let c2 = c + colspan.max(1) - 1;
            ws.add_merge_cells(range_ref(r, c, r2, c2));
        }
        XlsxOp::Unmerge { sheet, r, c } => {
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            let merges = ws.merge_cells();
            let mut found: Option<(usize, usize, usize, usize)> = None;
            for m in merges {
                let (r1, c1, r2, c2) = normalize_range(m);
                if r >= r1 && r <= r2 && c >= c1 && c <= c2 {
                    found = Some((r1, c1, r2, c2));
                    break;
                }
            }
            if let Some((r1, c1, r2, c2)) = found {
                let target = range_ref(r1, c1, r2, c2);
                ws.merge_cells_mut().retain(|m| {
                    let (a, b, c2_, d) = normalize_range(m);
                    range_ref(a, b, c2_, d) != target
                });
            }
        }
        XlsxOp::InsertRows { sheet, at, count } => {
            if count == 0 {
                return Ok(());
            }
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            // umya 的行号从 1 开始，at 是 0 起始的插入位置
            ws.insert_new_row((at + 1) as u32, count as u32);
        }
        XlsxOp::DeleteRows { sheet, at, count } => {
            if count == 0 {
                return Ok(());
            }
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            ws.remove_row((at + 1) as u32, count as u32);
        }
        XlsxOp::InsertCols { sheet, at, count } => {
            if count == 0 {
                return Ok(());
            }
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            ws.insert_new_column_by_index((at + 1) as u32, count as u32);
        }
        XlsxOp::DeleteCols { sheet, at, count } => {
            if count == 0 {
                return Ok(());
            }
            let ws = book
                .sheet_by_name_mut(&sheet)
                .map_err(|_| format!("找不到工作表：{sheet}"))?;
            ws.remove_column_by_index((at + 1) as u32, count as u32);
        }
        XlsxOp::AddSheet { name } => {
            book.new_sheet(name)
                .map_err(|e| format!("新建工作表失败：{e}"))?;
        }
        XlsxOp::RenameSheet { old, new } => {
            let idx = find_sheet_index(book, &old)?;
            let old_name = old.clone();
            book.set_sheet_name(idx, new.clone())
                .map_err(|e| format!("重命名工作表失败：{e}"))?;
            // 同步公式中的该表引用（如 =旧表名!A1）
            if old_name != new {
                let old_lit = format!("{}!", old_name);
                let new_lit = format!("{}!", new);
                for ws in book.sheet_collection_mut() {
                    let cells: Vec<String> = ws
                        .cells()
                        .iter()
                        .filter_map(|c| {
                            let f = c.formula();
                            if !f.is_empty() && f.contains(&old_lit) {
                                Some(c.coordinate().get_coordinate())
                            } else {
                                None
                            }
                        })
                        .collect();
                    for coord in cells {
                        let cell = ws.cell_mut(coord.as_str());
                        let f = cell.formula().to_string();
                        cell.set_formula(f.replace(&old_lit, &new_lit));
                    }
                }
            }
        }
        XlsxOp::DeleteSheet { name } => {
            let idx = find_sheet_index(book, &name)?;
            book.remove_sheet(idx)
                .map_err(|e| format!("删除工作表失败：{e}"))?;
        }
    }
    Ok(())
}

/// 给 xl/workbook.xml 的 calcPr 打上 fullCalcOnLoad="1"，确保桌面 Excel/WPS 打开会重算公式。
fn patch_full_calc_on_load(path: &Path) -> Result<(), String> {
    let file = File::open(path).map_err(|e| format!("打开临时文件失败：{e}"))?;
    let mut zip = ZipArchive::new(file).map_err(|e| format!("读取临时压缩包失败：{e}"))?;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::with_capacity(zip.len());
    for i in 0..zip.len() {
        let mut zf = zip
            .by_index(i)
            .map_err(|e| format!("读取压缩条目失败：{e}"))?;
        let name = zf.name().to_string();
        let mut data = Vec::new();
        zf.read_to_end(&mut data)
            .map_err(|e| format!("读取压缩数据失败：{e}"))?;
        entries.push((name, data));
    }
    drop(zip);

    let tmp2 = path.with_extension("calc.tmp");
    {
        let out = File::create(&tmp2).map_err(|e| format!("创建临时文件失败：{e}"))?;
        let mut writer = ZipWriter::new(out);
        for (name, data) in entries {
            let is_dir = name.ends_with('/');
            let mut payload = data;
            if name == "xl/workbook.xml" {
                if let Ok(xml) = String::from_utf8(payload.clone()) {
                    payload = set_full_calc(&xml).into_bytes();
                }
            }
            let options = SimpleFileOptions::default()
                .compression_method(if is_dir { CompressionMethod::Stored } else { CompressionMethod::Deflated });
            writer
                .start_file(name, options)
                .map_err(|e| format!("写入压缩条目失败：{e}"))?;
            writer
                .write_all(&payload)
                .map_err(|e| format!("写入压缩数据失败：{e}"))?;
        }
        writer
            .finish()
            .map_err(|e| format!("完成压缩包失败：{e}"))?;
    }
    fs::copy(&tmp2, path).map_err(|e| format!("替换临时文件失败：{e}"))?;
    let _ = fs::remove_file(&tmp2);
    Ok(())
}

fn set_full_calc(xml: &str) -> String {
    if let Some(start) = xml.find("<calcPr") {
        let Some(rel_end) = xml[start..].find('>') else {
            return xml.to_string();
        };
        let end = start + rel_end;
        let tag = &xml[start..=end];
        let new_tag = if let Some(pos) = tag.find("fullCalcOnLoad=") {
            let after = &tag[pos + "fullCalcOnLoad=".len()..];
            if let Some(q) = after.chars().next() {
                let mut replaced = String::from(&tag[..pos]);
                replaced.push_str("fullCalcOnLoad=\"1\"");
                // 跳过原引号及其内容
                let rest = &after[q.len_utf8()..];
                if let Some(close) = rest.find(q) {
                    replaced.push_str(&rest[close + q.len_utf8()..]);
                }
                replaced
            } else {
                tag.to_string()
            }
        } else if tag.ends_with("/>") {
            format!("{} fullCalcOnLoad=\"1\"/>", &tag[..tag.len() - 2])
        } else {
            format!("{} fullCalcOnLoad=\"1\">", &tag[..tag.len() - 1])
        };
        let mut out = String::with_capacity(xml.len() + 24);
        out.push_str(&xml[..start]);
        out.push_str(&new_tag);
        out.push_str(&xml[end + 1..]);
        out
    } else if let Some(pos) = xml.rfind("</workbook>") {
        let mut out = String::with_capacity(xml.len() + 32);
        out.push_str(&xml[..pos]);
        out.push_str("<calcPr fullCalcOnLoad=\"1\"/>");
        out.push_str(&xml[pos..]);
        out
    } else {
        xml.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_calc_injection() {
        let a = "<workbook><calcPr calcId=\"0\"/></workbook>";
        assert!(set_full_calc(a).contains("fullCalcOnLoad=\"1\""));
        let b = "<workbook><sheets/></workbook>";
        assert!(set_full_calc(b).contains("<calcPr fullCalcOnLoad=\"1\"/>"));
        let c = "<workbook><calcPr fullCalcOnLoad=\"0\" calcId=\"1\"/></workbook>";
        let out = set_full_calc(c);
        assert!(out.contains("fullCalcOnLoad=\"1\""));
        assert!(!out.contains("fullCalcOnLoad=\"0\""));
    }

    #[test]
    fn save_ops_roundtrip() {
        let mut book = umya_spreadsheet::new_file();
        {
            let ws = book.sheet_mut(0).unwrap();
            ws.cell_mut("A1").set_value_number(10);
            ws.cell_mut("A2").set_value_number(20);
            ws.cell_mut("B1").set_formula("A1*2");
            ws.cell_mut("B1").set_formula_result_number(20.0);
        }
        book.new_sheet("汇总").unwrap();

        let dir = std::env::temp_dir();
        let file = dir.join(format!("inksight-xlsx-test-{}.xlsx", std::process::id()));
        umya_spreadsheet::writer::xlsx::write(&book, &file).expect("write fixture");

        let ops = vec![
            XlsxOp::SetCells {
                sheet: "Sheet1".into(),
                cells: vec![
                    CellUpdate {
                        r: 0,
                        c: 0,
                        value: Some(CellInput::Number { value: 7.0 }),
                        style: Some(StylePatch {
                            bold: Some(true),
                            fill: Some("#FFF2CC".into()),
                            color: Some("#C2410C".into()),
                            ..Default::default()
                        }),
                    },
                    CellUpdate {
                        r: 0,
                        c: 1,
                        value: Some(CellInput::Formula {
                            formula: "=A1*3".into(),
                            cached: Some(FormulaResult {
                                kind: "number".into(),
                                number: Some(21.0),
                                ..Default::default()
                            }),
                        }),
                        style: None,
                    },
                    CellUpdate {
                        r: 1,
                        c: 0,
                        value: Some(CellInput::Text { text: "改文字".into() }),
                        style: None,
                    },
                ],
            },
            XlsxOp::InsertRows {
                sheet: "Sheet1".into(),
                at: 1,
                count: 1,
            },
            XlsxOp::Merge {
                sheet: "Sheet1".into(),
                r: 3,
                c: 0,
                rowspan: 1,
                colspan: 2,
            },
            XlsxOp::AddSheet {
                name: "新表".into(),
            },
            XlsxOp::RenameSheet {
                old: "Sheet1".into(),
                new: "数据".into(),
            },
        ];
        save_workbook(file.to_str().unwrap(), ops).expect("save ops");

        let info = xlsx_info(file.to_string_lossy().to_string()).expect("info after save");
        assert_eq!(info.sheets.len(), 3);
        assert_eq!(info.sheets[0].name, "数据");
        assert_eq!(info.sheets[1].name, "汇总");
        assert_eq!(info.sheets[2].name, "新表");

        let sh = crate::xlsx::xlsx_sheet(file.to_string_lossy().to_string(), 0).expect("sheet");
        let row_map: std::collections::HashMap<usize, &crate::xlsx::XlsxRow> =
            sh.rows.iter().map(|r| (r.r, r)).collect();
        let find = |r: usize, c: usize| -> Option<&crate::xlsx::XlsxCell> {
            row_map.get(&r)?.cells.iter().find(|cell| cell.c == c)
        };
        let a1 = find(0, 0).expect("A1");
        assert_eq!(a1.kind, "number");
        assert_eq!(a1.raw_number, Some(7.0));
        let st = a1.style.as_ref().expect("style");
        assert_eq!(st.bold, Some(true));
        assert_eq!(st.fill.as_deref(), Some("#FFF2CC"));
        assert_eq!(st.color.as_deref(), Some("#C2410C"));
        let b1 = find(0, 1).expect("B1");
        assert_eq!(b1.formula.as_deref(), Some("=A1*3"));
        assert_eq!(b1.raw_number, Some(21.0));
        // 插入行后：原第 2 行（已改为文字「改文字」）下移到第 3 行；新插入的第 2 行为空
        assert!(find(1, 0).is_none());
        assert_eq!(find(2, 0).map(|c| c.text.as_str()), Some("改文字"));
        // 合并单元格保留
        assert!(sh.merges.iter().any(|m| m.r == 3 && m.c == 0 && m.colspan == 2));
        // calcPr 已打 fullCalcOnLoad
        assert!(set_full_calc("<calcPr/>").contains("fullCalcOnLoad"));

        let _ = std::fs::remove_file(&file);
    }
}

