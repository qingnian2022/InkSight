//! 只读 `.xlsx` / `.xlsm` 解析：不依赖第三方 XML 库，直接读取 ZIP 内的
//! workbook / sharedStrings / styles / worksheet XML，输出前端渲染所需的结构。
//!
//! 设计要点：
//! - 只读，不写回原文件，也不修改工作簿的任何内容；
//! - 按工作表「按需」解析（`xlsx_info` 只读目录，`xlsx_sheet` 才读具体 sheet XML）；
//! - 单个工作表最多返回 2000 行 × 100 列，超出时置 `truncated = true`；
//! - 公式保留原始文本（公式栏展示），单元格展示公式的缓存值。

use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;
use zip::ZipArchive;

const MAX_FILE_BYTES: u64 = 60 * 1024 * 1024;
const MAX_SHEET_XML_BYTES: u64 = 100 * 1024 * 1024;
const MAX_SHARED_XML_BYTES: u64 = 80 * 1024 * 1024;
const MAX_ROWS: usize = 2000;
const MAX_COLS: usize = 100;

/* ============================================================
 * 对外数据结构
 * ============================================================ */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxInfo {
    pub(crate) file_name: String,
    pub(crate) size: u64,
    pub(crate) modified: i64,
    pub(crate) sheets: Vec<XlsxSheetMeta>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetMeta {
    pub(crate) name: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheet {
    pub(crate) name: String,
    pub(crate) row_count: usize,
    pub(crate) col_count: usize,
    default_row_height: f32,
    default_col_width: f32,
    pub(crate) rows: Vec<XlsxRow>,
    cols: Vec<XlsxCol>,
    pub(crate) merges: Vec<XlsxMerge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    freeze: Option<XlsxFreeze>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxRow {
    pub(crate) r: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    h: Option<f32>,
    pub(crate) cells: Vec<XlsxCell>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxCol {
    c: usize,
    width: f32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxMerge {
    pub(crate) r: usize,
    pub(crate) c: usize,
    pub(crate) rowspan: usize,
    pub(crate) colspan: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxFreeze {
    rows: usize,
    cols: usize,
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct XlsxStyle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) strike: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) underline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) wrap: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fill: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) valign: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) size: Option<f32>,
    /// 原始数字格式码（General 不输出）；用于编辑时保留/展示数字格式
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) num_fmt: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxCell {
    /// 列号（0 起始）
    pub(crate) c: usize,
    /// 格式化后的显示文本
    pub(crate) text: String,
    /// text / number / date / bool / error
    pub(crate) kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) formula: Option<String>,
    /// 数字/日期单元格的原始数值（公式缓存数字也会带上），编辑和公式求值使用
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) raw_number: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) style: Option<XlsxStyle>,
}

/* ============================================================
 * Tauri 命令
 * ============================================================ */

/// 读取工作簿目录（工作表名、文件信息）。不解析任何 sheet XML。
#[tauri::command(rename_all = "camelCase")]
pub fn xlsx_info(path: String) -> Result<XlsxInfo, String> {
    let p = Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|e| format!("无法读取文件信息：{e}"))?;
    if !meta.is_file() {
        return Err("不是有效的文件路径".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!(
            "文件过大（{:.1} MB），暂不支持只读预览，请用系统应用打开",
            meta.len() as f64 / 1024.0 / 1024.0
        ));
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut zip = open_zip(p)?;
    let def = load_workbook(&mut zip)?;
    let sheets = def
        .sheets
        .iter()
        .map(|s| XlsxSheetMeta {
            name: s.name.clone(),
        })
        .collect();
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("工作簿.xlsx")
        .to_string();
    Ok(XlsxInfo {
        file_name,
        size: meta.len(),
        modified,
        sheets,
    })
}

/// 解析指定序号（对应 `xlsx_info` 返回的 sheets 顺序，从 0 开始）的工作表。
#[tauri::command(rename_all = "camelCase")]
pub fn xlsx_sheet(path: String, index: usize) -> Result<XlsxSheet, String> {
    let p = Path::new(&path);
    let mut zip = open_zip(p)?;
    let def = load_workbook(&mut zip)?;
    let sheet = def
        .sheets
        .get(index)
        .ok_or_else(|| "工作表不存在".to_string())?
        .clone();

    let shared = load_shared_strings(&mut zip)?;
    let styles = load_styles(&mut zip)?;
    let xml = read_zip_entry(&mut zip, &sheet.target, MAX_SHEET_XML_BYTES)?
        .ok_or_else(|| format!("工作表「{}」的数据缺失，文件可能已损坏", sheet.name))?;
    let mut out = parse_sheet(
        &xml,
        &sheet.name,
        &shared,
        &styles,
        def.date1904,
    )?;
    if out.row_count == 0 {
        out.row_count = 1;
    }
    if out.col_count == 0 {
        out.col_count = 1;
    }
    Ok(out)
}

/// 用系统默认应用（Excel / WPS 等）打开表格文件。
/// 走 Rust 侧 opener，不受前端 opener 插件路径白名单限制。
#[tauri::command(rename_all = "camelCase")]
pub fn open_external(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !Path::new(&path).is_file() {
        return Err("文件不存在或已被移动".into());
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("无法用系统默认应用打开：{e}"))
}

/* ============================================================
 * ZIP 读取
 * ============================================================ */

fn open_zip(path: &Path) -> Result<ZipArchive<File>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开文件：{e}"))?;
    ZipArchive::new(file)
        .map_err(|_| "不是有效的 .xlsx 文件（无法按 ZIP 容器读取，文件可能已损坏或为老式 .xls）".into())
}

fn read_zip_entry(
    zip: &mut ZipArchive<File>,
    name: &str,
    limit: u64,
) -> Result<Option<String>, String> {
    let mut entry = match zip.by_name(name) {
        Ok(e) => e,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("读取压缩包条目 {name} 失败：{e}")),
    };
    if entry.size() > limit {
        return Err(format!(
            "工作簿内部数据过大（{name} 超过 {} MB），暂不支持预览",
            limit / 1024 / 1024
        ));
    }
    let mut raw = Vec::with_capacity(entry.size().min(8 * 1024 * 1024) as usize);
    entry
        .by_ref()
        .take(limit + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("解压 {name} 失败：{e}"))?;
    if raw.len() as u64 > limit {
        return Err("工作簿内部数据过大，暂不支持预览".into());
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    Ok(Some(text))
}

/* ============================================================
 * 轻量 XML 拉取解析器（只覆盖 xlsx 用到的 XML 子集）
 * ============================================================ */

#[derive(Debug)]
enum XEv {
    Open {
        name: String,
        attrs: Vec<(String, String)>,
        self_close: bool,
    },
    Close {
        name: String,
    },
    Text(String),
    Eof,
}

struct XmlReader<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> XmlReader<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src: src.as_bytes(),
            pos: 0,
        }
    }

    fn next(&mut self) -> Result<XEv, String> {
        loop {
            if self.pos >= self.src.len() {
                return Ok(XEv::Eof);
            }
            if self.src[self.pos] != b'<' {
                let start = self.pos;
                while self.pos < self.src.len() && self.src[self.pos] != b'<' {
                    self.pos += 1;
                }
                let raw = String::from_utf8_lossy(&self.src[start..self.pos]);
                return Ok(XEv::Text(decode_entities(&raw)));
            }
            let rest = &self.src[self.pos..];
            if rest.starts_with(b"<?") {
                if let Some(i) = find_sub(rest, b"?>") {
                    self.pos += i + 2;
                } else {
                    self.pos = self.src.len();
                }
                continue;
            }
            if rest.starts_with(b"<!--") {
                if let Some(i) = find_sub(rest, b"-->") {
                    self.pos += i + 3;
                } else {
                    self.pos = self.src.len();
                }
                continue;
            }
            if rest.starts_with(b"<![CDATA[") {
                let start = self.pos + 9;
                if let Some(i) = find_sub(&self.src[start..], b"]]>") {
                    let raw = String::from_utf8_lossy(&self.src[start..start + i]).into_owned();
                    self.pos = start + i + 3;
                    return Ok(XEv::Text(raw));
                }
                self.pos = self.src.len();
                return Ok(XEv::Eof);
            }
            if rest.starts_with(b"<!") {
                if let Some(i) = find_byte(rest, b'>') {
                    self.pos += i + 1;
                } else {
                    self.pos = self.src.len();
                }
                continue;
            }
            if rest.starts_with(b"</") {
                self.pos += 2;
                let start = self.pos;
                while self.pos < self.src.len() && self.src[self.pos] != b'>' {
                    self.pos += 1;
                }
                let raw_cow = String::from_utf8_lossy(&self.src[start..self.pos]);
                let raw = raw_cow.trim();
                self.pos = (self.pos + 1).min(self.src.len());
                let name = local_name(raw).to_string();
                return Ok(XEv::Close { name });
            }

            // 开始标签
            self.pos += 1;
            let start = self.pos;
            while self.pos < self.src.len() {
                let b = self.src[self.pos];
                if b == b'>' || b == b'/' || b.is_ascii_whitespace() {
                    break;
                }
                self.pos += 1;
            }
            let raw_name = String::from_utf8_lossy(&self.src[start..self.pos]).into_owned();
            let name = local_name(&raw_name).to_string();
            let mut attrs: Vec<(String, String)> = Vec::new();
            let mut self_close = false;
            loop {
                while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
                    self.pos += 1;
                }
                if self.pos >= self.src.len() {
                    break;
                }
                let b = self.src[self.pos];
                if b == b'>' {
                    self.pos += 1;
                    break;
                }
                if b == b'/' {
                    self.pos += 1;
                    if self.pos < self.src.len() && self.src[self.pos] == b'>' {
                        self.pos += 1;
                    }
                    self_close = true;
                    break;
                }
                // 属性名
                let astart = self.pos;
                while self.pos < self.src.len() {
                    let c = self.src[self.pos];
                    if c == b'=' || c == b'>' || c == b'/' || c.is_ascii_whitespace() {
                        break;
                    }
                    self.pos += 1;
                }
                let aname = String::from_utf8_lossy(&self.src[astart..self.pos]).into_owned();
                let aname_empty = aname.is_empty();
                while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
                    self.pos += 1;
                }
                if self.pos < self.src.len() && self.src[self.pos] == b'=' {
                    self.pos += 1;
                    while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
                        self.pos += 1;
                    }
                    if self.pos < self.src.len() {
                        let quote = self.src[self.pos];
                        if quote == b'"' || quote == b'\'' {
                            self.pos += 1;
                            let vstart = self.pos;
                            while self.pos < self.src.len() && self.src[self.pos] != quote {
                                self.pos += 1;
                            }
                            let raw_val = String::from_utf8_lossy(&self.src[vstart..self.pos]);
                            attrs.push((aname, decode_entities(&raw_val)));
                            if self.pos < self.src.len() {
                                self.pos += 1;
                            }
                        } else {
                            // 无引号属性值：读到空白或 >
                            let vstart = self.pos;
                            while self.pos < self.src.len()
                                && !self.src[self.pos].is_ascii_whitespace()
                                && self.src[self.pos] != b'>'
                            {
                                self.pos += 1;
                            }
                            let raw_val = String::from_utf8_lossy(&self.src[vstart..self.pos]);
                            attrs.push((aname, decode_entities(&raw_val)));
                        }
                    }
                } else if !aname_empty {
                    attrs.push((aname, String::new()));
                }
                if aname_empty {
                    // 防止异常输入死循环
                    self.pos += 1;
                }
            }
            return Ok(XEv::Open {
                name,
                attrs,
                self_close,
            });
        }
    }
}

fn find_byte(hay: &[u8], needle: u8) -> Option<usize> {
    hay.iter().position(|b| *b == needle)
}

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn local_name(name: &str) -> &str {
    match name.rsplit_once(':') {
        Some((_, local)) => local,
        None => name,
    }
}

fn attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(k, _)| local_name(k) == key)
        .map(|(_, v)| v.as_str())
}

fn decode_entities(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi) = bytes[i + 1..].iter().position(|b| *b == b';') {
                let ent = &raw[i + 1..i + 1 + semi];
                let replacement = match ent {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" => Some("'".to_string()),
                    _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                        u32::from_str_radix(&ent[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string())
                    }
                    _ if ent.starts_with('#') => ent[1..]
                        .parse::<u32>()
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string()),
                    _ => None,
                };
                if let Some(r) = replacement {
                    out.push_str(&r);
                    i = i + 1 + semi + 1;
                    continue;
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/* ============================================================
 * workbook / rels
 * ============================================================ */

#[derive(Clone)]
struct SheetDef {
    name: String,
    target: String,
}

struct WorkbookDef {
    sheets: Vec<SheetDef>,
    date1904: bool,
}

fn load_workbook(zip: &mut ZipArchive<File>) -> Result<WorkbookDef, String> {
    let wb_xml = read_zip_entry(zip, "xl/workbook.xml", 16 * 1024 * 1024)?
        .ok_or_else(|| "工作簿缺少 xl/workbook.xml，文件可能已损坏".to_string())?;
    let mut date1904 = false;
    let mut sheets_raw: Vec<(String, String)> = Vec::new(); // (name, rId)

    let mut r = XmlReader::new(&wb_xml);
    loop {
        match r.next()? {
            XEv::Open {
                name, attrs, ..
            } => {
                if name == "workbookPr" {
                    if let Some(v) = attr(&attrs, "date1904") {
                        date1904 = v == "1" || v.eq_ignore_ascii_case("true");
                    }
                } else if name == "sheet" {
                    let sname = attr(&attrs, "name").unwrap_or("未命名").to_string();
                    let rid = attr(&attrs, "id").unwrap_or("").to_string();
                    let hidden = attr(&attrs, "state")
                        .map(|s| s == "hidden" || s == "veryHidden")
                        .unwrap_or(false);
                    if !hidden {
                        sheets_raw.push((sname, rid));
                    }
                }
            }
            XEv::Eof => break,
            _ => {}
        }
    }

    let mut rels: HashMap<String, String> = HashMap::new();
    if let Some(rels_xml) = read_zip_entry(zip, "xl/_rels/workbook.xml.rels", 8 * 1024 * 1024)? {
        let mut r = XmlReader::new(&rels_xml);
        loop {
            match r.next()? {
                XEv::Open {
                    name, attrs, ..
                } => {
                    if name == "Relationship" {
                        if let (Some(id), Some(target)) =
                            (attr(&attrs, "Id"), attr(&attrs, "Target"))
                        {
                            rels.insert(id.to_string(), target.to_string());
                        }
                    }
                }
                XEv::Eof => break,
                _ => {}
            }
        }
    }

    let mut sheets: Vec<SheetDef> = Vec::new();
    for (i, (name, rid)) in sheets_raw.into_iter().enumerate() {
        let target = match rels.get(&rid) {
            Some(t) => resolve_zip_path(t),
            None => format!("xl/worksheets/sheet{}.xml", i + 1),
        };
        // 图表工作表（chartsheet）不是单元格数据，跳过
        if target.contains("chartsheets/") {
            continue;
        }
        sheets.push(SheetDef { name, target });
    }
    if sheets.is_empty() {
        return Err("工作簿里没有可显示的工作表".into());
    }
    Ok(WorkbookDef { sheets, date1904 })
}

/// 把 rels 里的 Target 解析成 ZIP 内路径。
fn resolve_zip_path(target: &str) -> String {
    let t = target.replace('\\', "/");
    if let Some(stripped) = t.strip_prefix('/') {
        return normalize_zip_path(stripped);
    }
    // rels 位于 xl/_rels/，相对目标基准是 xl/
    let joined = format!("xl/{t}");
    normalize_zip_path(&joined)
}

fn normalize_zip_path(p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/* ============================================================
 * sharedStrings.xml
 * ============================================================ */

fn load_shared_strings(zip: &mut ZipArchive<File>) -> Result<Vec<String>, String> {
    let Some(xml) = read_zip_entry(zip, "xl/sharedStrings.xml", MAX_SHARED_XML_BYTES)? else {
        return Ok(Vec::new());
    };
    let mut out: Vec<String> = Vec::new();
    let mut r = XmlReader::new(&xml);
    let mut in_si = false;
    let mut in_rph = 0usize;
    let mut in_t = false;
    let mut cur = String::new();
    loop {
        match r.next()? {
            XEv::Open {
                name, self_close, ..
            } => match name.as_str() {
                "si" if !self_close => {
                    in_si = true;
                    in_rph = 0;
                    in_t = false;
                    cur.clear();
                }
                "si" => out.push(String::new()),
                "rPh" if in_si && !self_close => in_rph += 1,
                "t" if in_si && in_rph == 0 && !self_close => in_t = true,
                _ => {}
            },
            XEv::Text(t) => {
                if in_t {
                    cur.push_str(&t);
                }
            }
            XEv::Close { name } => match name.as_str() {
                "t" => in_t = false,
                "rPh" => in_rph = in_rph.saturating_sub(1),
                "si" if in_si => {
                    out.push(std::mem::take(&mut cur));
                    in_si = false;
                    in_t = false;
                    in_rph = 0;
                }
                _ => {}
            },
            XEv::Eof => break,
        }
    }
    Ok(out)
}

/* ============================================================
 * styles.xml
 * ============================================================ */

#[derive(Clone, Default)]
struct FontDef {
    bold: bool,
    italic: bool,
    strike: bool,
    underline: bool,
    size: Option<f32>,
    color: Option<String>,
}

#[derive(Clone, Default)]
struct XfDef {
    num_fmt_id: u32,
    font_id: usize,
    fill_id: usize,
    align: Option<String>,
    valign: Option<String>,
    wrap: bool,
}

#[derive(Default)]
struct StylesDef {
    num_fmts: HashMap<u32, String>,
    fonts: Vec<FontDef>,
    fills: Vec<Option<String>>,
    xfs: Vec<XfDef>,
}

fn parse_color(attrs: &[(String, String)]) -> Option<String> {
    if let Some(rgb) = attr(attrs, "rgb") {
        let h = rgb.trim().trim_start_matches('#');
        if h.len() >= 6 {
            let tail = &h[h.len() - 6..];
            if tail.chars().all(|c| c.is_ascii_hexdigit()) {
                return Some(format!("#{}", tail.to_ascii_uppercase()));
            }
        }
    }
    if let Some(idx) = attr(attrs, "indexed").and_then(|s| s.parse::<usize>().ok()) {
        if idx >= 64 {
            return None; // 64/65 为系统自动色
        }
        return INDEXED_PALETTE.get(idx).map(|s| s.to_string());
    }
    if let Some(theme) = attr(attrs, "theme").and_then(|s| s.parse::<usize>().ok()) {
        return THEME_PALETTE.get(theme).map(|s| s.to_string());
    }
    None
}

/// 调色板（Excel 传统 64 色索引）。
const INDEXED_PALETTE: [&str; 64] = [
    "#000000", "#FFFFFF", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#FF00FF", "#00FFFF",
    "#000000", "#FFFFFF", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#FF00FF", "#00FFFF",
    "#800000", "#008000", "#000080", "#808000", "#800080", "#008080", "#C0C0C0", "#808080",
    "#9999FF", "#993366", "#FFFFCC", "#CCFFFF", "#660066", "#FF8080", "#0066CC", "#CCCCFF",
    "#000080", "#FF00FF", "#FFFF00", "#00FFFF", "#800080", "#800000", "#008080", "#0000FF",
    "#00CCFF", "#CCFFFF", "#CCFFCC", "#FFFF99", "#99CCFF", "#FF99CC", "#CC99FF", "#FFCC99",
    "#3366FF", "#33CCCC", "#99CC00", "#FFCC00", "#FF9900", "#FF6600", "#666699", "#969696",
    "#003366", "#339966", "#003300", "#333300", "#993300", "#993366", "#333399", "#333333",
];

/// Office 默认主题色（文件自定义主题时可能有偏差，仅作兜底）。
const THEME_PALETTE: [&str; 10] = [
    "#FFFFFF", "#000000", "#E7E6E6", "#44546A", "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000",
    "#5B9BD5", "#70AD47",
];

fn load_styles(zip: &mut ZipArchive<File>) -> Result<StylesDef, String> {
    let mut st = StylesDef::default();
    let Some(xml) = read_zip_entry(zip, "xl/styles.xml", 32 * 1024 * 1024)? else {
        return Ok(st);
    };
    let mut r = XmlReader::new(&xml);
    let mut depth = 0usize;
    let mut section = String::new();
    let mut in_font = false;
    let mut cur_font = FontDef::default();
    let mut in_fill = false;
    let mut cur_fill: Option<String> = None;
    let mut cur_solid = false;
    let mut cur_xf: Option<XfDef> = None;

    loop {
        match r.next()? {
            XEv::Open {
                name,
                attrs,
                self_close,
            } => {
                let d = depth;
                if d == 1 {
                    section = name.clone();
                }
                if section == "numFmts" && name == "numFmt" {
                    if let Some(id) = attr(&attrs, "numFmtId").and_then(|s| s.parse::<u32>().ok())
                    {
                        if let Some(code) = attr(&attrs, "formatCode") {
                            st.num_fmts.insert(id, code.to_string());
                        }
                    }
                } else if section == "fonts" && name == "font" {
                    in_font = true;
                    cur_font = FontDef::default();
                    if self_close {
                        st.fonts.push(std::mem::take(&mut cur_font));
                        in_font = false;
                    }
                } else if in_font {
                    match name.as_str() {
                        "b" => {
                            cur_font.bold = attr(&attrs, "val")
                                .map(|v| !matches!(v, "0" | "false"))
                                .unwrap_or(true);
                        }
                        "i" => {
                            cur_font.italic = attr(&attrs, "val")
                                .map(|v| !matches!(v, "0" | "false"))
                                .unwrap_or(true);
                        }
                        "u" => {
                            cur_font.underline = attr(&attrs, "val")
                                .map(|v| !matches!(v, "none" | "0" | "false"))
                                .unwrap_or(true);
                        }
                        "strike" => {
                            cur_font.strike = attr(&attrs, "val")
                                .map(|v| !matches!(v, "0" | "false"))
                                .unwrap_or(true);
                        }
                        "sz" => {
                            cur_font.size =
                                attr(&attrs, "val").and_then(|s| s.parse::<f32>().ok());
                        }
                        "color" => {
                            let c = parse_color(&attrs);
                            // 纯黑视为默认文字颜色，交给主题前景色处理
                            if let Some(hex) = c {
                                if hex != "#000000" {
                                    cur_font.color = Some(hex);
                                }
                            }
                        }
                        _ => {}
                    }
                } else if section == "fills" && name == "fill" {
                    in_fill = true;
                    cur_fill = None;
                    cur_solid = false;
                    if self_close {
                        st.fills.push(None);
                        in_fill = false;
                    }
                } else if in_fill {
                    match name.as_str() {
                        "patternFill" => {
                            if attr(&attrs, "patternType") == Some("solid") {
                                cur_solid = true;
                            }
                        }
                        "fgColor" if cur_solid => {
                            cur_fill = parse_color(&attrs);
                        }
                        _ => {}
                    }
                } else if section == "cellXfs" && name == "xf" {
                    let xf = XfDef {
                        num_fmt_id: attr(&attrs, "numFmtId")
                            .and_then(|s| s.parse::<u32>().ok())
                            .unwrap_or(0),
                        font_id: attr(&attrs, "fontId")
                            .and_then(|s| s.parse::<usize>().ok())
                            .unwrap_or(0),
                        fill_id: attr(&attrs, "fillId")
                            .and_then(|s| s.parse::<usize>().ok())
                            .unwrap_or(0),
                        align: None,
                        valign: None,
                        wrap: false,
                    };
                    if self_close {
                        st.xfs.push(xf);
                    } else {
                        cur_xf = Some(xf);
                    }
                } else if cur_xf.is_some() && name == "alignment" {
                    if let Some(xf) = cur_xf.as_mut() {
                        if let Some(h) = attr(&attrs, "horizontal") {
                            let h = match h {
                                "centerContinuous" => "center",
                                "distributed" | "justify" => "left",
                                other => other,
                            };
                            if matches!(h, "left" | "center" | "right") {
                                xf.align = Some(h.to_string());
                            }
                        }
                        if let Some(v) = attr(&attrs, "vertical") {
                            let v = match v {
                                "center" | "top" | "bottom" => v,
                                "distributed" | "justify" => "center",
                                _ => "middle",
                            };
                            if matches!(v, "top" | "center" | "bottom") {
                                xf.valign = Some(v.to_string());
                            }
                        }
                        if attr(&attrs, "wrapText")
                            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                            .unwrap_or(false)
                        {
                            xf.wrap = true;
                        }
                    }
                }
                if !self_close {
                    depth += 1;
                } else if d == 1 {
                    section.clear();
                }
            }
            XEv::Close { name } => {
                if in_font && name == "font" {
                    st.fonts.push(std::mem::take(&mut cur_font));
                    in_font = false;
                } else if in_fill && name == "fill" {
                    st.fills.push(cur_fill.take());
                    in_fill = false;
                    cur_solid = false;
                } else if cur_xf.is_some() && name == "xf" {
                    st.xfs.push(cur_xf.take().unwrap_or_default());
                }
                depth = depth.saturating_sub(1);
                if depth == 1 {
                    section.clear();
                }
            }
            XEv::Eof => break,
            _ => {}
        }
    }
    Ok(st)
}

fn xf_for(styles: &StylesDef, idx: Option<usize>) -> XfDef {
    styles
        .xfs
        .get(idx.unwrap_or(0))
        .cloned()
        .unwrap_or_default()
}

fn build_style(styles: &StylesDef, xf: &XfDef) -> Option<XlsxStyle> {
    let mut s = XlsxStyle::default();
    let mut changed = false;
    if let Some(f) = styles.fonts.get(xf.font_id) {
        if f.bold {
            s.bold = Some(true);
            changed = true;
        }
        if f.italic {
            s.italic = Some(true);
            changed = true;
        }
        if f.strike {
            s.strike = Some(true);
            changed = true;
        }
        if f.underline {
            s.underline = Some(true);
            changed = true;
        }
        if let Some(sz) = f.size {
            if (sz - 11.0).abs() > 0.05 {
                s.size = Some(sz);
                changed = true;
            }
        }
        if let Some(c) = &f.color {
            s.color = Some(c.clone());
            changed = true;
        }
    }
    if let Some(Some(fill)) = styles.fills.get(xf.fill_id) {
        // 纯白填充在浅色下等同透明、在深色下也无需高亮
        if fill != "#FFFFFF" {
            s.fill = Some(fill.clone());
            changed = true;
        }
    }
    if let Some(a) = &xf.align {
        s.align = Some(a.clone());
        changed = true;
    }
    if let Some(v) = &xf.valign {
        s.valign = Some(v.clone());
        changed = true;
    }
    let fmt_code = format_code(styles, xf);
    if !fmt_code.trim().is_empty()
        && !fmt_code.eq_ignore_ascii_case("General")
        && fmt_code.trim() != "@"
    {
        s.num_fmt = Some(fmt_code.into_owned());
        changed = true;
    }
    if xf.wrap {
        s.wrap = Some(true);
        changed = true;
    }
    if changed { Some(s) } else { None }
}

/* ============================================================
 * 数字格式
 * ============================================================ */

fn builtin_format(id: u32) -> &'static str {
    match id {
        0 => "General",
        1 => "0",
        2 => "0.00",
        3 => "#,##0",
        4 => "#,##0.00",
        5 => "$#,##0_);($#,##0)",
        6 => "$#,##0_);[Red]($#,##0)",
        7 => "$#,##0.00_);($#,##0.00)",
        8 => "$#,##0.00_);[Red]($#,##0.00)",
        9 => "0%",
        10 => "0.00%",
        11 => "0.00E+00",
        12 => "# ?/?",
        13 => "# ??/??",
        14 => "mm-dd-yy",
        15 => "d-mmm-yy",
        16 => "d-mmm",
        17 => "mmm-yy",
        18 => "h:mm AM/PM",
        19 => "h:mm:ss AM/PM",
        20 => "h:mm",
        21 => "h:mm:ss",
        22 => "m/d/yy h:mm",
        37 => "#,##0 ;(#,##0)",
        38 => "#,##0 ;[Red](#,##0)",
        39 => "#,##0.00;(#,##0.00)",
        40 => "#,##0.00;[Red](#,##0.00)",
        45 => "mm:ss",
        46 => "[h]:mm:ss",
        47 => "mmss.0",
        48 => "##0.0E+0",
        49 => "@",
        _ => "General",
    }
}

fn format_code<'a>(styles: &'a StylesDef, xf: &XfDef) -> std::borrow::Cow<'a, str> {
    if let Some(c) = styles.num_fmts.get(&xf.num_fmt_id) {
        std::borrow::Cow::Borrowed(c.as_str())
    } else {
        std::borrow::Cow::Borrowed(builtin_format(xf.num_fmt_id))
    }
}

fn split_sections(code: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut in_quote = false;
    let mut start = 0usize;
    for (i, c) in code.char_indices() {
        if c == '"' {
            in_quote = !in_quote;
        } else if c == ';' && !in_quote {
            out.push(&code[start..i]);
            start = i + 1;
        }
    }
    out.push(&code[start..]);
    out
}

/// 把格式码拆成「去引号、小写」的核心片段用于判定日期/时间。
fn clean_code(code: &str) -> String {
    let mut raw = String::new();
    let mut in_quote = false;
    for c in code.chars() {
        if c == '"' {
            in_quote = !in_quote;
            continue;
        }
        if !in_quote {
            raw.push(c.to_ascii_lowercase());
        }
    }
    let mut out = String::new();
    let mut buf = String::new();
    let mut in_br = false;
    for c in raw.chars() {
        if c == '[' {
            in_br = true;
            buf.clear();
        } else if c == ']' {
            if matches!(buf.as_str(), "h" | "hh" | "m" | "mm" | "s" | "ss") {
                out.push_str(&buf);
            }
            in_br = false;
        } else if in_br {
            buf.push(c);
        } else {
            out.push(c);
        }
    }
    out
}

fn format_has_date(code: &str) -> bool {
    let cleaned = clean_code(code);
    if cleaned.contains('y')
        || cleaned.contains('d')
        || cleaned.contains('h')
        || cleaned.contains('s')
    {
        return true;
    }
    cleaned.contains('m') && !cleaned.contains('0') && !cleaned.contains('#')
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn serial_parts(serial: f64, date1904: bool) -> (i64, u32, u32, u32, u32, u32) {
    let whole = serial.floor() as i64;
    let frac = serial - serial.floor();
    let base = if date1904 { whole + 1462 } else { whole };
    let days = if base < 60 {
        base - 25568
    } else {
        base - 25569
    };
    let (y, m, d) = civil_from_days(days);
    let mut secs = (frac.clamp(0.0, 0.999999) * 86400.0).round() as i64;
    if secs >= 86400 {
        secs = 86399;
    }
    let h = (secs / 3600) as u32;
    let mi = ((secs % 3600) / 60) as u32;
    let s = (secs % 60) as u32;
    (y, m, d, h, mi, s)
}

fn format_date(serial: f64, code: &str, date1904: bool) -> String {
    let (y, mo, d, h, mi, s) = serial_parts(serial, date1904);
    let cleaned = clean_code(code);
    let has_y = cleaned.contains('y');
    let has_d = cleaned.contains('d');
    let has_h = cleaned.contains('h');
    let has_s = cleaned.contains('s');
    let has_ampm = code.to_ascii_lowercase().contains("am/pm");
    let has_cn = code.contains('年') || code.contains('月') || code.contains('日');
    let has_m = cleaned.contains('m');
    let date_part = has_y || has_d || (has_m && !has_h && !has_s && !has_ampm);

    if date_part && (has_h || has_s) {
        let base = if has_y {
            format!("{y:04}-{mo:02}-{d:02}")
        } else {
            format!("{mo:02}-{d:02}")
        };
        let t = if has_s {
            format!("{h:02}:{mi:02}:{s:02}")
        } else {
            format!("{h:02}:{mi:02}")
        };
        return format!("{base} {t}");
    }
    if !date_part {
        let mut t = if has_s {
            format!("{h:02}:{mi:02}:{s:02}")
        } else {
            format!("{h:02}:{mi:02}")
        };
        if has_ampm {
            let (h12, ap) = if h >= 12 {
                (if h == 12 { 12 } else { h - 12 }, "PM")
            } else if h == 0 {
                (12, "AM")
            } else {
                (h, "AM")
            };
            t = if has_s {
                format!("{h12}:{mi:02}:{s:02} {ap}")
            } else {
                format!("{h12}:{mi:02} {ap}")
            };
        }
        return t;
    }
    if has_cn {
        if has_y {
            format!("{y}年{mo}月{d}日")
        } else {
            format!("{mo}月{d}日")
        }
    } else if has_y && has_m {
        format!("{y:04}-{mo:02}-{d:02}")
    } else if has_m && has_d {
        format!("{mo:02}-{d:02}")
    } else if has_y {
        format!("{y:04}")
    } else if has_m {
        format!("{mo:02}")
    } else {
        format!("{y:04}-{mo:02}-{d:02}")
    }
}

fn format_general(v: f64) -> String {
    if !v.is_finite() {
        return "#NUM!".into();
    }
    if v == 0.0 {
        return "0".into();
    }
    if v.fract() == 0.0 && v.abs() < 1e15 {
        return format!("{}", v as i64);
    }
    if v.abs() >= 1e11 || v.abs() < 1e-6 {
        let s = format!("{v:E}");
        return s;
    }
    let mut s = format!("{v:.10}");
    if s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
    s
}

fn format_fixed(val: f64, decimals: usize) -> String {
    format!("{:.*}", decimals.min(10), val)
}

fn group_thousands(s: &str) -> String {
    let (int_part, frac) = match s.find('.') {
        Some(i) => (&s[..i], Some(&s[i..])),
        None => (s, None),
    };
    let chars: Vec<char> = int_part.chars().collect();
    let mut out = String::with_capacity(s.len() + chars.len() / 3);
    for (i, c) in chars.iter().enumerate() {
        if i > 0 && (chars.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(*c);
    }
    if let Some(f) = frac {
        out.push_str(f);
    }
    out
}

fn format_scientific(val: f64, decimals: usize, neg: bool) -> String {
    let raw = format!("{:.*e}", decimals.min(8), val);
    let (mant, exp) = match raw.split_once('e') {
        Some((m, e)) => (m, e.parse::<i32>().unwrap_or(0)),
        None => (raw.as_str(), 0),
    };
    let sign = if exp < 0 { '-' } else { '+' };
    let body = format!("{mant}E{sign}{:02}", exp.abs());
    if neg { format!("-{body}") } else { body }
}

fn format_numeric(v: f64, code: &str) -> String {
    let trimmed = code.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("General") || trimmed == "@" {
        return format_general(v);
    }
    let sections = split_sections(code);
    let (sec, abs, neg, paren) = if v == 0.0
        && sections.len() >= 3
        && !sections[2].trim().is_empty()
    {
        (sections[2], 0.0, false, false)
    } else if v < 0.0 && sections.len() >= 2 && !sections[1].trim().is_empty() {
        (sections[1], -v, true, true)
    } else {
        (sections[0], v.abs(), v < 0.0, false)
    };
    if sec.trim().is_empty() {
        return String::new();
    }
    if sec.eq_ignore_ascii_case("General") || sec.trim() == "@" {
        return format_general(v);
    }
    if sec.contains('?') {
        return format_general(v);
    }

    let mut in_q = false;
    let mut pct = 0usize;
    let mut has_e = false;
    for c in sec.chars() {
        if c == '"' {
            in_q = !in_q;
        } else if !in_q {
            if c == '%' {
                pct += 1;
            }
            if c == 'E' || c == 'e' {
                has_e = true;
            }
        }
    }
    let mut val = abs;
    for _ in 0..pct {
        val *= 100.0;
    }
    if has_e {
        return format_scientific(val, 2, neg);
    }

    let mut prefix = String::new();
    if let Some(pos) = sec.find("[$") {
        let rest = &sec[pos + 2..];
        let end = rest.find('-').or_else(|| rest.find(']')).unwrap_or(rest.len());
        prefix = rest[..end].to_string();
    }
    if prefix.is_empty() {
        for sym in ["¥", "￥", "$", "€", "£"] {
            if sec.contains(sym) {
                prefix = sym.to_string();
                break;
            }
        }
    }

    let mut pattern = String::new();
    in_q = false;
    for c in sec.chars() {
        if c == '"' {
            in_q = !in_q;
            continue;
        }
        if !in_q {
            pattern.push(c);
        }
    }
    let mut decimals = 0usize;
    let mut trim_zero = true;
    if let Some(dp) = pattern.rfind('.') {
        for c in pattern[dp + 1..].chars() {
            if matches!(c, '0' | '#' | '?') {
                decimals += 1;
                if c == '0' {
                    trim_zero = false;
                }
            } else {
                break;
            }
        }
    }
    let grouping = pattern.contains(',');
    let mut s = format_fixed(val, decimals);
    if trim_zero && decimals > 0 && s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
    if grouping {
        s = group_thousands(&s);
    }
    let core = format!("{prefix}{s}{}", "%".repeat(pct));
    if neg {
        let use_paren = paren && sec.contains('(') && sec.contains(')');
        if use_paren {
            format!("({core})")
        } else {
            format!("-{core}")
        }
    } else {
        core
    }
}

/* ============================================================
 * 单元格引用 / 工作表解析
 * ============================================================ */

/// 解析单元格引用，如 "B3" -> (row 2, col 1)。
fn parse_cell_ref(reference: &str) -> Option<(usize, usize)> {
    let mut col = 0usize;
    let mut row = 0usize;
    let mut seen_digit = false;
    let mut col_ok = false;
    for b in reference.trim().bytes() {
        if b.is_ascii_alphabetic() {
            if seen_digit {
                return None;
            }
            col_ok = true;
            col = col
                .checked_mul(26)?
                .checked_add((b.to_ascii_uppercase() - b'A' + 1) as usize)?;
        } else if b.is_ascii_digit() {
            seen_digit = true;
            row = row.checked_mul(10)?.checked_add((b - b'0') as usize)?;
        } else {
            return None;
        }
    }
    if !col_ok || !seen_digit || col == 0 || row == 0 {
        return None;
    }
    Some((row - 1, col - 1))
}

struct RowBuild {
    r: usize,
    h: Option<f32>,
    skip: bool,
    cells: Vec<XlsxCell>,
    next_c: usize,
}

struct CellBuild {
    c: usize,
    t: String,
    s: Option<usize>,
}

#[derive(PartialEq, Clone, Copy)]
enum CellPart {
    None,
    V,
    F,
    IsT,
}

fn parse_sheet(
    xml: &str,
    name: &str,
    shared: &[String],
    styles: &StylesDef,
    date1904: bool,
) -> Result<XlsxSheet, String> {
    let mut out = XlsxSheet {
        name: name.to_string(),
        default_row_height: 24.0,
        default_col_width: 68.0,
        ..Default::default()
    };
    let mut r = XmlReader::new(xml);
    let mut cur_row: Option<RowBuild> = None;
    let mut cur_cell: Option<CellBuild> = None;
    let mut part = CellPart::None;
    let mut in_is = false;
    let mut in_rph = 0usize;
    let mut v_buf = String::new();
    let mut f_buf = String::new();
    let mut is_buf = String::new();
    let mut col_widths: HashMap<usize, f32> = HashMap::new();
    let mut max_r: Option<usize> = None;
    let mut max_c: Option<usize> = None;
    let mut pending_row_idx: usize = 0;

    loop {
        match r.next()? {
            XEv::Open {
                name: tag,
                attrs,
                self_close,
            } => match tag.as_str() {
                "sheetFormatPr" => {
                    if let Some(pt) =
                        attr(&attrs, "defaultRowHeight").and_then(|s| s.parse::<f32>().ok())
                    {
                        out.default_row_height = (pt * 4.0 / 3.0).clamp(24.0, 220.0);
                    }
                    if let Some(w) = attr(&attrs, "defaultColWidth")
                        .and_then(|s| s.parse::<f32>().ok())
                        .or_else(|| {
                            attr(&attrs, "baseColWidth").and_then(|s| s.parse::<f32>().ok())
                        })
                    {
                        out.default_col_width = (w * 7.0 + 5.0).clamp(44.0, 420.0);
                    }
                }
                "pane" => {
                    let state = attr(&attrs, "state").unwrap_or("");
                    if state.starts_with("frozen") {
                        let rows = attr(&attrs, "ySplit")
                            .and_then(|s| s.parse::<f64>().ok())
                            .map(|v| v.max(0.0).floor() as usize)
                            .unwrap_or(0)
                            .min(20);
                        let cols = attr(&attrs, "xSplit")
                            .and_then(|s| s.parse::<f64>().ok())
                            .map(|v| v.max(0.0).floor() as usize)
                            .unwrap_or(0)
                            .min(10);
                        if rows > 0 || cols > 0 {
                            out.freeze = Some(XlsxFreeze { rows, cols });
                        }
                    }
                }
                "col" => {
                    let min = attr(&attrs, "min")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(1);
                    let max = attr(&attrs, "max")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(min);
                    let hidden = attr(&attrs, "hidden")
                        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                        .unwrap_or(false);
                    if let Some(w) = attr(&attrs, "width").and_then(|s| s.parse::<f32>().ok()) {
                        if !hidden {
                            let px = (w * 7.0 + 5.0).clamp(32.0, 480.0);
                            let end = max.min(MAX_COLS);
                            for i in min..=end.max(min) {
                                if i >= 1 && i <= MAX_COLS {
                                    col_widths.insert(i - 1, px);
                                }
                            }
                        }
                    }
                }
                "row" => {
                    let ridx = attr(&attrs, "r")
                        .and_then(|s| s.parse::<usize>().ok())
                        .map(|n| n.saturating_sub(1))
                        .unwrap_or(pending_row_idx);
                    pending_row_idx = ridx + 1;
                    let h = attr(&attrs, "ht")
                        .and_then(|s| s.parse::<f32>().ok())
                        .map(|pt| (pt * 4.0 / 3.0).clamp(20.0, 260.0));
                    if self_close {
                        // 空行：只有在有自定义行高时才保留
                        if ridx < MAX_ROWS && h.is_some() {
                            out.rows.push(XlsxRow {
                                r: ridx,
                                h,
                                cells: Vec::new(),
                            });
                            max_r = Some(max_r.map_or(ridx, |m| m.max(ridx)));
                        }
                    } else {
                        cur_row = Some(RowBuild {
                            r: ridx,
                            h,
                            skip: ridx >= MAX_ROWS,
                            cells: Vec::new(),
                            next_c: 0,
                        });
                    }
                }
                "c" if cur_row.is_some() => {
                    let (_cr, cc) = if let Some(reference) = attr(&attrs, "r") {
                        parse_cell_ref(reference).unwrap_or((cur_row.as_ref().unwrap().r, cur_row.as_ref().unwrap().next_c))
                    } else {
                        let row = cur_row.as_ref().unwrap();
                        (row.r, row.next_c)
                    };
                    if let Some(row) = cur_row.as_mut() {
                        row.next_c = cc + 1;
                    }
                    let s = attr(&attrs, "s").and_then(|s| s.parse::<usize>().ok());
                    let t = attr(&attrs, "t").unwrap_or("n").to_string();
                    if !self_close {
                        cur_cell = Some(CellBuild { c: cc, t, s });
                        part = CellPart::None;
                        v_buf.clear();
                        f_buf.clear();
                        is_buf.clear();
                        in_is = false;
                        in_rph = 0;
                    }
                }
                "v" if cur_cell.is_some() && !self_close => part = CellPart::V,
                "f" if cur_cell.is_some() && !self_close => part = CellPart::F,
                "is" if cur_cell.is_some() && !self_close => {
                    in_is = true;
                    in_rph = 0;
                    is_buf.clear();
                }
                "rPh" if in_is && !self_close => in_rph += 1,
                "t" if in_is && in_rph == 0 && !self_close => part = CellPart::IsT,
                "mergeCell" => {
                    if let Some(reference) = attr(&attrs, "ref") {
                        if let Some((r1, c1, r2, c2)) = parse_merge_ref(reference) {
                            let mut end_r = r2;
                            let mut end_c = c2;
                            if r1 >= MAX_ROWS || c1 >= MAX_COLS {
                                // 起始位置已超出显示上限，忽略
                            } else {
                                if end_r >= MAX_ROWS {
                                    end_r = MAX_ROWS - 1;
                                    out.truncated = true;
                                }
                                if end_c >= MAX_COLS {
                                    end_c = MAX_COLS - 1;
                                    out.truncated = true;
                                }
                                if end_r > r1 || end_c > c1 {
                                    out.merges.push(XlsxMerge {
                                        r: r1,
                                        c: c1,
                                        rowspan: end_r - r1 + 1,
                                        colspan: end_c - c1 + 1,
                                    });
                                    max_r = Some(max_r.map_or(end_r, |m| m.max(end_r)));
                                    max_c = Some(max_c.map_or(end_c, |m| m.max(end_c)));
                                }
                            }
                        }
                    }
                }
                _ => {}
            },
            XEv::Text(t) => {
                if cur_cell.is_some() {
                    match part {
                        CellPart::V => v_buf.push_str(&t),
                        CellPart::F => f_buf.push_str(&t),
                        CellPart::IsT => is_buf.push_str(&t),
                        CellPart::None => {}
                    }
                }
            }
            XEv::Close { name } => match name.as_str() {
                "v" => {
                    if part == CellPart::V {
                        part = CellPart::None;
                    }
                }
                "f" => {
                    if part == CellPart::F {
                        part = CellPart::None;
                    }
                }
                "t" => {
                    if part == CellPart::IsT {
                        part = CellPart::None;
                    }
                }
                "rPh" => in_rph = in_rph.saturating_sub(1),
                "is" => {
                    in_is = false;
                    in_rph = 0;
                    part = CellPart::None;
                }
                "c" => {
                    if let Some(cell) = cur_cell.take() {
                        finalize_cell(
                            cell,
                            &v_buf,
                            &f_buf,
                            &is_buf,
                            cur_row.as_mut(),
                            &mut out,
                            shared,
                            styles,
                            date1904,
                            &mut max_r,
                            &mut max_c,
                        );
                    }
                    part = CellPart::None;
                    in_is = false;
                    in_rph = 0;
                }
                "row" => {
                    if let Some(row) = cur_row.take() {
                        finalize_row(row, &mut out, &mut max_r);
                    }
                }
                _ => {}
            },
            XEv::Eof => break,
        }
    }

    // 正常文档中行按顺序出现；保险起见按行号排序
    out.rows.sort_by_key(|row| row.r);
    let mut cols: Vec<XlsxCol> = col_widths
        .into_iter()
        .map(|(c, width)| XlsxCol { c, width })
        .collect();
    cols.sort_by_key(|c| c.c);
    out.cols = cols;

    let row_count = max_r.map(|v| v + 1).unwrap_or(0);
    let col_count = max_c.map(|v| v + 1).unwrap_or(0);
    out.row_count = row_count;
    out.col_count = col_count;
    Ok(out)
}

fn finalize_row(row: RowBuild, out: &mut XlsxSheet, max_r: &mut Option<usize>) {
    if row.skip {
        if !row.cells.is_empty() {
            out.truncated = true;
        }
        return;
    }
    if row.cells.is_empty() && row.h.is_none() {
        return;
    }
    let idx = row.r;
    out.rows.push(XlsxRow {
        r: idx,
        h: row.h,
        cells: row.cells,
    });
    *max_r = Some(max_r.map_or(idx, |m| m.max(idx)));
}

#[allow(clippy::too_many_arguments)]
fn finalize_cell(
    cell: CellBuild,
    v_buf: &str,
    f_buf: &str,
    is_buf: &str,
    row: Option<&mut RowBuild>,
    out: &mut XlsxSheet,
    shared: &[String],
    styles: &StylesDef,
    date1904: bool,
    max_r: &mut Option<usize>,
    max_c: &mut Option<usize>,
) {
    let formula_raw = f_buf.trim();
    let formula = if formula_raw.is_empty() {
        None
    } else if formula_raw.starts_with('=') {
        Some(formula_raw.to_string())
    } else {
        Some(format!("={formula_raw}"))
    };

    let raw_v = v_buf.trim();
    let t = cell.t.as_str();
    let mut text = String::new();
    let mut kind: &'static str = "text";
    let mut raw_number: Option<f64> = None;
    let xf = xf_for(styles, cell.s);

    match t {
        "s" => {
            if let Ok(idx) = raw_v.parse::<usize>() {
                text = shared.get(idx).cloned().unwrap_or_default();
            }
        }
        "inlineStr" => {
            text = is_buf.to_string();
        }
        "str" => {
            text = v_buf.to_string();
        }
        "b" => {
            text = if matches!(raw_v, "1" | "true" | "TRUE") {
                "TRUE".into()
            } else {
                "FALSE".into()
            };
            kind = "bool";
        }
        "e" => {
            text = raw_v.to_string();
            kind = "error";
        }
        "d" => {
            text = raw_v.to_string();
            kind = "date";
        }
        _ => {
            if raw_v.is_empty() {
                text.clear();
            } else if let Ok(num) = raw_v.parse::<f64>() {
                raw_number = Some(num);
                let code = format_code(styles, &xf);
                if format_has_date(&code) {
                    text = format_date(num, &code, date1904);
                    kind = "date";
                } else {
                    text = format_numeric(num, &code);
                    kind = "number";
                }
            } else {
                text = v_buf.to_string();
            }
        }
    }

    // 空单元格（既无内容也无公式）不返回，前端按空网格补齐
    if text.is_empty() && formula.is_none() {
        return;
    }

    let has_content = !text.is_empty() || formula.is_some();
    if cell.c >= MAX_COLS {
        if has_content {
            out.truncated = true;
        }
        return;
    }

    let Some(row) = row else {
        // 没有 row 包装的单元格（极少数异常文件）：忽略
        return;
    };
    if row.skip {
        if has_content {
            out.truncated = true;
        }
        return;
    }
    let style = build_style(styles, &xf);
    row.cells.push(XlsxCell {
        c: cell.c,
        text,
        kind,
        formula,
        raw_number,
        style,
    });
    row.next_c = row.next_c.max(cell.c + 1);
    *max_r = Some(max_r.map_or(row.r, |m| m.max(row.r)));
    *max_c = Some(max_c.map_or(cell.c, |m| m.max(cell.c)));
}

fn parse_merge_ref(reference: &str) -> Option<(usize, usize, usize, usize)> {
    let mut parts = reference.split(':');
    let a = parts.next()?;
    let b = parts.next().unwrap_or(a);
    let (r1, c1) = parse_cell_ref(a)?;
    let (r2, c2) = parse_cell_ref(b)?;
    Some((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_serial_conversion() {
        // 2026-10-01 在 1900 日期系统中的序列值为 46296
        let (y, m, d, _, _, _) = serial_parts(46296.0, false);
        assert_eq!((y, m, d), (2026, 10, 1));
        // 1970-01-01 = 25569
        let (y, m, d, _, _, _) = serial_parts(25569.0, false);
        assert_eq!((y, m, d), (1970, 1, 1));
        // 1900-03-01 = 61（跳过虚构的 1900-02-29）
        let (y, m, d, _, _, _) = serial_parts(61.0, false);
        assert_eq!((y, m, d), (1900, 3, 1));
        // 带时间：0.5 天 = 12:00
        let (_, _, _, h, mi, s) = serial_parts(46296.5, false);
        assert_eq!((h, mi, s), (12, 0, 0));
    }

    #[test]
    fn number_and_date_formats() {
        assert_eq!(format_numeric(1234567.5, "#,##0.00"), "1,234,567.50");
        assert_eq!(format_numeric(1234.5, "\"¥\"#,##0.00"), "¥1,234.50");
        assert_eq!(format_numeric(0.856, "0.0%"), "85.6%");
        assert_eq!(format_numeric(-1234.5, "#,##0.00;(#,##0.00)"), "(1,234.50)");
        assert_eq!(format_numeric(42.0, "General"), "42");
        assert_eq!(format_date(46296.0, "yyyy-mm-dd", false), "2026-10-01");
        assert_eq!(format_date(46296.5, "yyyy/m/d h:mm", false), "2026-10-01 12:00");
        assert!(format_has_date("yyyy-mm-dd"));
        assert!(format_has_date("0.00%") == false);
        assert!(format_has_date("#,##0.00") == false);
    }

    #[test]
    fn cell_refs() {
        assert_eq!(parse_cell_ref("A1"), Some((0, 0)));
        assert_eq!(parse_cell_ref("AB12"), Some((11, 27)));
        assert_eq!(parse_cell_ref("K3"), Some((2, 10)));
        assert_eq!(parse_cell_ref("bad"), None);
    }

    #[test]
    fn dump_env_sample() {
        let Ok(path) = std::env::var("XLSX_TEST_FILE") else {
            return;
        };
        let info = xlsx_info(path.clone()).expect("xlsx_info");
        println!("INFO {}", serde_json::to_string(&info).unwrap());
        for i in 0..info.sheets.len() {
            let sheet = xlsx_sheet(path.clone(), i).expect("xlsx_sheet");
            println!("SHEET {} {}", i, serde_json::to_string(&sheet).unwrap());
        }
    }
}

