import {
  xlsxInfo,
  xlsxSave,
  xlsxSheet,
  type XlsxFormulaResult,
  type XlsxCell,
  type XlsxCellInput,
  type XlsxCellUpdate,
  type XlsxInfo,
  type XlsxOp,
  type XlsxRow,
  type XlsxSheet,
  type XlsxStyle,
  type XlsxStylePatch,
} from "../api";
import {
  colToName,
  dateToSerial,
  evalFormula,
  formatHasDate,
  getCell,
  recalcSheets,
  type EvalContext,
  type XlsxValue,
} from "./formula";

export interface Snapshot {
  info: XlsxInfo;
  sheets: Map<number, XlsxSheet>;
  loaded: Set<number>;
}

export interface HistoryEntry {
  label: string;
  ops: XlsxOp[];
  before: Snapshot;
  after: Snapshot;
  sheetIndex: number;
}

export interface WorkbookSession {
  path: string;
  info: XlsxInfo;
  /** 已加载/编辑过的工作表；index 对应 info.sheets 顺序 */
  sheets: Map<number, XlsxSheet>;
  loaded: Set<number>;
  /** 尚未写回原文件的编辑操作 */
  ops: XlsxOp[];
  undo: HistoryEntry[];
  redo: HistoryEntry[];
  saving: boolean;
  editable: boolean;
}

const sessions = new Map<string, WorkbookSession>();
const HISTORY_LIMIT = 30;

export function cloneSheet(s: XlsxSheet): XlsxSheet {
  return JSON.parse(JSON.stringify(s)) as XlsxSheet;
}

export function cloneInfo(i: XlsxInfo): XlsxInfo {
  return {
    fileName: i.fileName,
    size: i.size,
    modified: i.modified,
    sheets: i.sheets.map((x) => ({ name: x.name })),
  };
}

function snapshot(s: WorkbookSession): Snapshot {
  const sheets = new Map<number, XlsxSheet>();
  for (const [k, v] of s.sheets) sheets.set(k, cloneSheet(v));
  return { info: cloneInfo(s.info), sheets, loaded: new Set(s.loaded) };
}

function restore(s: WorkbookSession, snap: Snapshot) {
  s.info = cloneInfo(snap.info);
  s.sheets = new Map();
  for (const [k, v] of snap.sheets) s.sheets.set(k, cloneSheet(v));
  s.loaded = new Set(snap.loaded);
}

export function getSession(path: string): WorkbookSession | undefined {
  return sessions.get(path);
}

export function isXlsxEditable(path: string): boolean {
  return !/\.xlsm$/i.test(path);
}

/** 读取工作簿信息（已有会话直接复用，保留未保存编辑） */
export async function ensureSession(path: string, force = false): Promise<WorkbookSession> {
  if (force) sessions.delete(path);
  const existing = sessions.get(path);
  if (existing) return existing;
  const info = await xlsxInfo(path);
  const session: WorkbookSession = {
    path,
    info,
    sheets: new Map(),
    loaded: new Set(),
    ops: [],
    undo: [],
    redo: [],
    saving: false,
    editable: isXlsxEditable(path),
  };
  sessions.set(path, session);
  return session;
}

/** 读取/复用已加载的工作表 */
export async function loadSheet(path: string, index: number, force = false): Promise<XlsxSheet> {
  const session = await ensureSession(path);
  if (force) {
    session.sheets.delete(index);
    session.loaded.delete(index);
  }
  const cached = session.sheets.get(index);
  if (cached && session.loaded.has(index)) return cached;
  const sheet = await xlsxSheet(path, index);
  // 工作表名以 info 为准（可能刚重命名）
  const meta = session.info.sheets[index];
  if (meta) sheet.name = meta.name;
  // 编辑态保留基础空白网格（与新建的空白工作表一致），避免保存后空表只剩 1×1
  if (sheet.rowCount < 100) sheet.rowCount = 100;
  if (sheet.colCount < 26) sheet.colCount = 26;
  session.sheets.set(index, sheet);
  session.loaded.add(index);
  return sheet;
}

export function discardSession(path: string) {
  sessions.delete(path);
}

export function isDirty(path: string): boolean {
  return (sessions.get(path)?.ops.length ?? 0) > 0;
}

export function canUndo(path: string): boolean {
  return (sessions.get(path)?.undo.length ?? 0) > 0;
}

export function canRedo(path: string): boolean {
  return (sessions.get(path)?.redo.length ?? 0) > 0;
}

function pushHistory(
  session: WorkbookSession,
  sheetIndex: number,
  label: string,
  ops: XlsxOp[],
  before: Snapshot,
) {
  if (!ops.length) return;
  session.ops.push(...ops);
  const after = snapshot(session);
  session.undo.push({ label, ops, before, after, sheetIndex });
  if (session.undo.length > HISTORY_LIMIT) session.undo.shift();
  session.redo = [];
}

function requireSheet(session: WorkbookSession, index: number): XlsxSheet {
  const sh = session.sheets.get(index);
  if (!sh) throw new Error("工作表尚未加载");
  return sh;
}

function recalcSession(session: WorkbookSession) {
  recalcSheets(session.sheets, session.info);
}

/* ---------- 输入解析 ---------- */

export function parseUserInput(raw: string, style?: XlsxStyle): XlsxCellInput {
  if (raw === "") return { kind: "blank" };
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "text", text: raw };
  if (trimmed.startsWith("=") && trimmed.length > 1) {
    return { kind: "formula", formula: trimmed };
  }
  if (/^(true|false)$/i.test(trimmed)) {
    return { kind: "bool", value: trimmed.toLowerCase() === "true" };
  }
  // 日期输入（已有日期格式或标准 ISO 日期）
  const dm = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(trimmed);
  if (dm) {
    const y = Number(dm[1]);
    const m = Number(dm[2]);
    const d = Number(dm[3]);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (
      check.getUTCFullYear() === y &&
      check.getUTCMonth() === m - 1 &&
      check.getUTCDate() === d &&
      (style?.numFmt ? formatHasDate(style.numFmt) : false)
    ) {
      return { kind: "number", value: dateToSerial(y, m, d) };
    }
  }
  // 数字：允许千分位、货币符号、百分号、括号负数
  let numStr = trimmed.replace(/[,\s¥￥$€£]/g, "");
  let percent = false;
  if (numStr.endsWith("%")) {
    percent = true;
    numStr = numStr.slice(0, -1);
  }
  let negativeParen = false;
  if (/^\(.*\)$/.test(numStr)) {
    negativeParen = true;
    numStr = numStr.slice(1, -1);
  }
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(numStr)) {
    let n = Number(numStr);
    if (Number.isFinite(n)) {
      if (percent) n /= 100;
      if (negativeParen) n = -n;
      return { kind: "number", value: n };
    }
  }
  return { kind: "text", text: raw };
}

export function cellInputFromCell(cell: XlsxCell): XlsxCellInput {
  if (cell.formula) {
    return {
      kind: "formula",
      formula: cell.formula,
      cached: formulaResultFromCell(cell),
    };
  }
  if (cell.kind === "number" || cell.kind === "date") {
    const n = cell.rawNumber ?? Number(cell.text);
    if (Number.isFinite(n)) return { kind: "number", value: n };
  }
  if (cell.kind === "bool") return { kind: "bool", value: cell.text.toUpperCase() === "TRUE" };
  if (cell.kind === "error") return { kind: "error", text: cell.text };
  if (cell.text === "" && !cell.style) return { kind: "blank" };
  return { kind: "text", text: cell.text };
}

export function formulaResultFromCell(cell: XlsxCell): XlsxFormulaResult {
  if (cell.kind === "error") return { kind: "error", text: cell.text };
  if (cell.kind === "bool") return { kind: "bool", bool: cell.text.toUpperCase() === "TRUE" };
  if (cell.kind === "number" || cell.kind === "date") {
    const n = cell.rawNumber ?? Number(cell.text);
    if (Number.isFinite(n)) return { kind: "number", number: n };
  }
  if (cell.text === "") return { kind: "blank" };
  return { kind: "text", text: cell.text };
}

/** 公式单元格文本在保存时转成缓存结果 */
function cachedForFormula(session: WorkbookSession, sheetIndex: number, r: number, c: number): XlsxFormulaResult {
  const sh = session.sheets.get(sheetIndex);
  if (!sh) return { kind: "blank" };
  const byName = new Map<string, XlsxSheet>();
  for (const [, s] of session.sheets) byName.set(s.name, s);
  const cache = new Map<string, XlsxValue>();
  const ctx: EvalContext = {
    currentSheet: sh.name,
    getSheet: (name) => byName.get(name),
    cache,
    visiting: new Set([`${sh.name}!${r}:${c}`]),
  };
  const cell = getCell(sh, r, c);
  if (!cell?.formula) return { kind: "blank" };
  let val: XlsxValue;
  try {
    val = evalFormula(cell.formula, ctx);
  } catch {
    val = { err: "#VALUE!" };
  }
  const v = val;
  if (v && typeof v === "object" && "err" in v) return { kind: "error", text: v.err };
  if (v === null) return { kind: "blank" };
  if (typeof v === "boolean") return { kind: "bool", bool: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { kind: "error", text: "#NUM!" };
    return { kind: "number", number: v };
  }
  if (v && typeof v === "object" && "kind" in v) return { kind: "blank" };
  return { kind: "text", text: String(v) };
}

/* ---------- 单元格值 / 样式编辑 ---------- */

function getOrCreateRow(sheet: XlsxSheet, r: number): XlsxRow {
  let row = sheet.rows.find((x) => x.r === r);
  if (!row) {
    row = { r, cells: [] };
    // 保持行按 r 升序
    const idx = sheet.rows.findIndex((x) => x.r > r);
    if (idx < 0) sheet.rows.push(row);
    else sheet.rows.splice(idx, 0, row);
  }
  return row;
}

function getOrCreateCell(sheet: XlsxSheet, r: number, c: number): XlsxCell {
  const row = getOrCreateRow(sheet, r);
  let cell = row.cells.find((x) => x.c === c);
  if (!cell) {
    cell = { c, text: "", kind: "text" };
    const idx = row.cells.findIndex((x) => x.c > c);
    if (idx < 0) row.cells.push(cell);
    else row.cells.splice(idx, 0, cell);
  }
  return cell;
}

function pruneRow(sheet: XlsxSheet, r: number) {
  const idx = sheet.rows.findIndex((x) => x.r === r);
  if (idx >= 0 && sheet.rows[idx].cells.length === 0 && sheet.rows[idx].h === undefined) {
    sheet.rows.splice(idx, 1);
  }
}

/** 把完整样式显式展开为 patch：粘贴/清除格式时用于覆盖目标单元格原样式 */
export function fullStylePatch(style?: XlsxStyle): XlsxStylePatch {
  return {
    bold: !!style?.bold,
    italic: !!style?.italic,
    strike: !!style?.strike,
    underline: !!style?.underline,
    wrap: !!style?.wrap,
    size: style?.size ?? 11,
    color: style?.color ?? "",
    fill: style?.fill ?? "",
    align: style?.align ?? "",
    valign: style?.valign ?? "",
    numFmt: style?.numFmt ?? "",
  };
}

export const CLEAR_STYLE_PATCH: XlsxStylePatch = fullStylePatch(undefined);

export function mergeStyle(current: XlsxStyle | undefined, patch: XlsxStylePatch): XlsxStyle | undefined {
  const s: XlsxStyle = { ...(current ?? {}) };
  const setBool = (key: "bold" | "italic" | "strike" | "underline" | "wrap", val: boolean | undefined) => {
    if (val === undefined) return;
    if (val) s[key] = true;
    else delete s[key];
  };
  setBool("bold", patch.bold);
  setBool("italic", patch.italic);
  setBool("strike", patch.strike);
  setBool("underline", patch.underline);
  setBool("wrap", patch.wrap);
  if (patch.size !== undefined) {
    if (Math.abs(patch.size - 11) < 0.05) delete s.size;
    else s.size = patch.size;
  }
  if (patch.color !== undefined) {
    if (patch.color) s.color = patch.color;
    else delete s.color;
  }
  if (patch.fill !== undefined) {
    if (patch.fill) s.fill = patch.fill;
    else delete s.fill;
  }
  if (patch.align !== undefined) {
    if (patch.align) s.align = patch.align;
    else delete s.align;
  }
  if (patch.valign !== undefined) {
    if (patch.valign) s.valign = patch.valign;
    else delete s.valign;
  }
  if (patch.numFmt !== undefined) {
    if (patch.numFmt && patch.numFmt.toLowerCase() !== "general") s.numFmt = patch.numFmt;
    else delete s.numFmt;
  }
  return Object.keys(s).length ? s : undefined;
}

function applyCellUpdate(sheet: XlsxSheet, u: XlsxCellUpdate) {
  const existing = getCell(sheet, u.r, u.c);
  if (u.value) {
    const value = u.value;
    if (value.kind === "blank") {
      const row = sheet.rows.find((x) => x.r === u.r);
      if (row) {
        const idx = row.cells.findIndex((x) => x.c === u.c);
        if (idx >= 0) {
          if (existing?.style) {
            // 保留样式，清空内容
            row.cells[idx] = { c: u.c, text: "", kind: "text", style: existing.style };
          } else {
            row.cells.splice(idx, 1);
          }
        }
        if (!row.cells.length && row.h === undefined) pruneRow(sheet, u.r);
      }
    } else if (value.kind === "text") {
      const cell = getOrCreateCell(sheet, u.r, u.c);
      delete cell.formula;
      delete cell.rawNumber;
      cell.kind = "text";
      cell.text = value.text;
    } else if (value.kind === "number") {
      const cell = getOrCreateCell(sheet, u.r, u.c);
      delete cell.formula;
      cell.kind = "number";
      cell.rawNumber = value.value;
      cell.text = value.value.toString();
    } else if (value.kind === "bool") {
      const cell = getOrCreateCell(sheet, u.r, u.c);
      delete cell.formula;
      delete cell.rawNumber;
      cell.kind = "bool";
      cell.text = value.value ? "TRUE" : "FALSE";
    } else if (value.kind === "error") {
      const cell = getOrCreateCell(sheet, u.r, u.c);
      delete cell.formula;
      delete cell.rawNumber;
      cell.kind = "error";
      cell.text = value.text;
    } else if (value.kind === "formula") {
      const cell = getOrCreateCell(sheet, u.r, u.c);
      cell.formula = value.formula;
      cell.text = "";
      cell.kind = "text";
      delete cell.rawNumber;
    }
  }
  if (u.style) {
    const cell = getOrCreateCell(sheet, u.r, u.c);
    const merged = mergeStyle(cell.style, u.style);
    if (merged) cell.style = merged;
    else delete cell.style;
  }
}

/**
 * 应用一批单元格编辑（值/公式/样式），自动重算公式并记录撤销历史。
 * 会返回更新后的工作表快照供组件刷新。
 */
export function editCells(
  path: string,
  sheetIndex: number,
  updates: XlsxCellUpdate[],
  label = "编辑单元格",
): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  if (!updates.length) return cloneSheet(sheet);
  const before = snapshot(session);
  const sheetName = sheet.name;
  for (const u of updates) applyCellUpdate(sheet, u);
  recalcSession(session);
  // 把公式的缓存结果补齐到待写回操作里
  const stamped: XlsxCellUpdate[] = updates.map((u) => {
    if (u.value?.kind === "formula") {
      const cell = getCell(sheet, u.r, u.c);
      return {
        ...u,
        value: {
          kind: "formula",
          formula: u.value.formula,
          cached: cell ? cachedForFormula(session, sheetIndex, u.r, u.c) : { kind: "blank" },
        },
      };
    }
    return u;
  });
  const ops: XlsxOp[] = [{ type: "setCells", sheet: sheetName, cells: stamped }];
  pushHistory(session, sheetIndex, label, ops, before);
  return cloneSheet(sheet);
}

/** 修改数字格式等样式并立即按新格式刷新显示 */
export function editStyles(
  path: string,
  sheetIndex: number,
  cells: { r: number; c: number }[],
  patch: XlsxStylePatch,
  label = "设置格式",
): XlsxSheet {
  const updates: XlsxCellUpdate[] = cells.map((x) => ({ r: x.r, c: x.c, style: patch }));
  return editCells(path, sheetIndex, updates, label);
}

/* ---------- 公式引用平移（行/列增删） ---------- */

function adjustFormula(
  formula: string,
  sheetName: string,
  axis: "row" | "col",
  mode: "insert" | "delete",
  at: number,
  count: number,
): string {
  if (!formula.startsWith("=")) return formula;
  const refRe = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!|(\$?)([A-Za-z]{1,3})(\$?)(\d+)/g;
  let out = "";
  let last = 0;
  let pendingSheet: string | null = null;
  for (const m of formula.matchAll(refRe)) {
    const idx = m.index ?? 0;
    if (m[1] !== undefined || m[2] !== undefined) {
      pendingSheet = (m[1] ?? m[2] ?? "").replace(/''/g, "'");
      out += formula.slice(last, idx + m[0].length);
      last = idx + m[0].length;
      continue;
    }
    out += formula.slice(last, idx);
    last = idx + m[0].length;
    const targetSheet = pendingSheet;
    pendingSheet = null;
    const entireRef = m[0];
    const colPart = m[4];
    const rowPart = m[6];
    if (targetSheet && targetSheet.toLowerCase() !== sheetName.toLowerCase()) {
      out += entireRef;
      continue;
    }
    let col = 0;
    for (const ch of colPart.toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
    let row = parseInt(rowPart, 10);
    const rowLock = m[5];
    const colLock = m[3];
    if (axis === "row") {
      if (mode === "insert") {
        if (row >= at + 1) row += count;
      } else {
        if (row >= at + 1 && row < at + 1 + count) {
          out += "#REF!";
          continue;
        }
        if (row >= at + 1 + count) row -= count;
      }
    } else if (mode === "insert") {
      if (col >= at + 1) col += count;
    } else {
      if (col >= at + 1 && col < at + 1 + count) {
        out += "#REF!";
        continue;
      }
      if (col >= at + 1 + count) col -= count;
    }
    out += `${colLock}${colToName(col - 1)}${rowLock}${row}`;
  }
  out += formula.slice(last);
  return out;
}

function adjustFormulasInSession(
  session: WorkbookSession,
  targetSheetIndex: number,
  axis: "row" | "col",
  mode: "insert" | "delete",
  at: number,
  count: number,
) {
  const targetName = session.info.sheets[targetSheetIndex]?.name ?? "";
  for (const [, sh] of session.sheets) {
    for (const row of sh.rows) {
      for (const cell of row.cells) {
        if (cell.formula) cell.formula = adjustFormula(cell.formula, targetName, axis, mode, at, count);
      }
    }
  }
}

/* ---------- 合并单元格 ---------- */

export function mergeInfoAt(sheet: XlsxSheet, r: number, c: number) {
  return sheet.merges.find(
    (m) => r >= m.r && r < m.r + m.rowspan && c >= m.c && c < m.c + m.colspan,
  );
}

export function mergeCells(
  path: string,
  sheetIndex: number,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const R1 = Math.min(r1, r2);
  const C1 = Math.min(c1, c2);
  const R2 = Math.max(r1, r2);
  const C2 = Math.max(c1, c2);
  if (R1 === R2 && C1 === C2) return cloneSheet(sheet);
  const before = snapshot(session);
  const sheetName = sheet.name;
  const ops: XlsxOp[] = [];
  // 先取消与目标区域重叠的旧合并
  const overlapping = sheet.merges.filter(
    (m) => !(m.r + m.rowspan - 1 < R1 || m.r > R2 || m.c + m.colspan - 1 < C1 || m.c > C2),
  );
  for (const m of overlapping) ops.push({ type: "unmerge", sheet: sheetName, r: m.r, c: m.c });
  sheet.merges = sheet.merges.filter((m) => !overlapping.includes(m));
  const merge = { r: R1, c: C1, rowspan: R2 - R1 + 1, colspan: C2 - C1 + 1 };
  sheet.merges.push(merge);
  ops.push({ type: "merge", sheet: sheetName, r: merge.r, c: merge.c, rowspan: merge.rowspan, colspan: merge.colspan });
  pushHistory(session, sheetIndex, "合并单元格", ops, before);
  return cloneSheet(sheet);
}

export function unmergeCells(path: string, sheetIndex: number, r: number, c: number): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const m = mergeInfoAt(sheet, r, c);
  if (!m) return cloneSheet(sheet);
  const before = snapshot(session);
  const sheetName = sheet.name;
  sheet.merges = sheet.merges.filter((x) => x !== m);
  pushHistory(session, sheetIndex, "取消合并", [{ type: "unmerge", sheet: sheetName, r: m.r, c: m.c }], before);
  return cloneSheet(sheet);
}

/* ---------- 行列增删 ---------- */

function clipMergesOnDelete(sheet: XlsxSheet, axis: "row" | "col", at: number, count: number) {
  const out: typeof sheet.merges = [];
  const delStart = at;
  const delEnd = at + count;
  for (const m of sheet.merges) {
    const start = axis === "row" ? m.r : m.c;
    const span = axis === "row" ? m.rowspan : m.colspan;
    const end = start + span; // 半开区间 [start, end)
    if (end <= delStart) {
      out.push(m);
      continue;
    }
    if (start >= delEnd) {
      out.push(axis === "row" ? { ...m, r: m.r - count } : { ...m, c: m.c - count });
      continue;
    }
    const overlap = Math.min(end, delEnd) - Math.max(start, delStart);
    const remain = span - overlap;
    if (remain <= 0) continue; // 完全落在删除区域
    const newStart = start < delStart ? start : delStart;
    out.push(
      axis === "row"
        ? { ...m, r: newStart, rowspan: Math.max(1, remain) }
        : { ...m, c: newStart, colspan: Math.max(1, remain) },
    );
  }
  sheet.merges = out.filter((m) => m.rowspan >= 1 && m.colspan >= 1);
}

export function insertRows(path: string, sheetIndex: number, at: number, count = 1): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const before = snapshot(session);
  const sheetName = sheet.name;
  for (const row of sheet.rows) {
    if (row.r >= at) row.r += count;
  }
  for (const m of sheet.merges) {
    if (m.r >= at) m.r += count;
    else if (m.r + m.rowspan > at) m.rowspan += count;
  }
  sheet.rowCount += count;
  sheet.truncated = false;
  adjustFormulasInSession(session, sheetIndex, "row", "insert", at, count);
  recalcSession(session);
  pushHistory(
    session,
    sheetIndex,
    count > 1 ? `插入 ${count} 行` : "插入行",
    [{ type: "insertRows", sheet: sheetName, at, count }],
    before,
  );
  return cloneSheet(sheet);
}

export function deleteRows(path: string, sheetIndex: number, at: number, count = 1): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const del = Math.min(count, Math.max(0, sheet.rowCount - at));
  const rowCountAfter = Math.max(1, sheet.rowCount - del);
  // 若删到一行不剩，至少保留 1 行
  const actualDel = sheet.rowCount - rowCountAfter;
  if (actualDel <= 0) return cloneSheet(sheet);
  const before = snapshot(session);
  const sheetName = sheet.name;
  const delEnd = at + actualDel;
  sheet.rows = sheet.rows
    .filter((row) => row.r < at || row.r >= delEnd)
    .map((row) => (row.r >= delEnd ? { ...row, r: row.r - actualDel } : row));
  clipMergesOnDelete(sheet, "row", at, actualDel);
  sheet.rowCount = rowCountAfter;
  adjustFormulasInSession(session, sheetIndex, "row", "delete", at, actualDel);
  recalcSession(session);
  pushHistory(
    session,
    sheetIndex,
    actualDel > 1 ? `删除 ${actualDel} 行` : "删除行",
    [{ type: "deleteRows", sheet: sheetName, at, count: actualDel }],
    before,
  );
  return cloneSheet(sheet);
}

export function insertCols(path: string, sheetIndex: number, at: number, count = 1): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const before = snapshot(session);
  const sheetName = sheet.name;
  for (const row of sheet.rows) {
    for (const cell of row.cells) {
      if (cell.c >= at) cell.c += count;
    }
  }
  for (const col of sheet.cols) {
    if (col.c >= at) col.c += count;
  }
  for (const m of sheet.merges) {
    if (m.c >= at) m.c += count;
    else if (m.c + m.colspan > at) m.colspan += count;
  }
  sheet.colCount += count;
  sheet.truncated = false;
  adjustFormulasInSession(session, sheetIndex, "col", "insert", at, count);
  recalcSession(session);
  pushHistory(
    session,
    sheetIndex,
    count > 1 ? `插入 ${count} 列` : "插入列",
    [{ type: "insertCols", sheet: sheetName, at, count }],
    before,
  );
  return cloneSheet(sheet);
}

export function deleteCols(path: string, sheetIndex: number, at: number, count = 1): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const sheet = requireSheet(session, sheetIndex);
  const del = Math.min(count, Math.max(0, sheet.colCount - at));
  const colCountAfter = Math.max(1, sheet.colCount - del);
  const actualDel = sheet.colCount - colCountAfter;
  if (actualDel <= 0) return cloneSheet(sheet);
  const before = snapshot(session);
  const sheetName = sheet.name;
  const delEnd = at + actualDel;
  for (const row of sheet.rows) {
    row.cells = row.cells
      .filter((cell) => cell.c < at || cell.c >= delEnd)
      .map((cell) => (cell.c >= delEnd ? { ...cell, c: cell.c - actualDel } : cell));
  }
  sheet.cols = sheet.cols
    .filter((col) => col.c < at || col.c >= delEnd)
    .map((col) => (col.c >= delEnd ? { ...col, c: col.c - actualDel } : col));
  clipMergesOnDelete(sheet, "col", at, actualDel);
  sheet.colCount = colCountAfter;
  adjustFormulasInSession(session, sheetIndex, "col", "delete", at, actualDel);
  recalcSession(session);
  pushHistory(
    session,
    sheetIndex,
    actualDel > 1 ? `删除 ${actualDel} 列` : "删除列",
    [{ type: "deleteCols", sheet: sheetName, at, count: actualDel }],
    before,
  );
  return cloneSheet(sheet);
}

/* ---------- 工作表增删改名 ---------- */

export function addSheet(path: string, rawName: string): { index: number; sheet: XlsxSheet } {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const name = rawName.trim();
  if (!name) throw new Error("工作表名不能为空");
  if (/[\\/?*\[\]:]/.test(name)) throw new Error("工作表名不能包含 \\ / ? * [ ] :");
  if (name.length > 31) throw new Error("工作表名不能超过 31 个字符");
  if (session.info.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`工作表「${name}」已存在`);
  }
  const before = snapshot(session);
  const index = session.info.sheets.length;
  session.info.sheets.push({ name });
  const sheet: XlsxSheet = {
    name,
    rowCount: 100,
    colCount: 26,
    defaultRowHeight: 24,
    defaultColWidth: 68,
    rows: [],
    cols: [],
    merges: [],
    truncated: false,
  };
  session.sheets.set(index, sheet);
  session.loaded.add(index);
  pushHistory(session, index, "新建工作表", [{ type: "addSheet", name }], before);
  return { index, sheet: cloneSheet(sheet) };
}

export function renameSheet(path: string, sheetIndex: number, rawName: string): XlsxSheet {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  const oldName = session.info.sheets[sheetIndex]?.name;
  if (!oldName) throw new Error("工作表不存在");
  const name = rawName.trim();
  if (!name) throw new Error("工作表名不能为空");
  if (name === oldName) return cloneSheet(requireSheet(session, sheetIndex));
  if (/[\\/?*\[\]:]/.test(name)) throw new Error("工作表名不能包含 \\ / ? * [ ] :");
  if (name.length > 31) throw new Error("工作表名不能超过 31 个字符");
  if (session.info.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`工作表「${name}」已存在`);
  }
  const before = snapshot(session);
  session.info.sheets[sheetIndex].name = name;
  for (const [, sh] of session.sheets) {
    if (sh.name === oldName) sh.name = name;
    for (const row of sh.rows) {
      for (const cell of row.cells) {
        if (!cell.formula) continue;
        cell.formula = replaceAllStr(
          replaceAllStr(
            cell.formula,
            `'${replaceAllStr(oldName, "'", "''")}'!`,
            `'${replaceAllStr(name, "'", "''")}'!`,
          ),
          `${oldName}!`,
          `${name}!`,
        );
      }
    }
  }
  recalcSession(session);
  pushHistory(session, sheetIndex, "重命名工作表", [{ type: "renameSheet", old: oldName, new: name }], before);
  return cloneSheet(requireSheet(session, sheetIndex));
}

export function deleteSheet(path: string, sheetIndex: number): { activeIndex: number } {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("只读表格不可编辑");
  if (session.info.sheets.length <= 1) throw new Error("工作簿至少需要保留一个工作表");
  const target = session.info.sheets[sheetIndex];
  if (!target) throw new Error("工作表不存在");
  const before = snapshot(session);
  const oldName = target.name;
  session.info.sheets.splice(sheetIndex, 1);
  const nextSheets = new Map<number, XlsxSheet>();
  const nextLoaded = new Set<number>();
  for (const [idx, sh] of session.sheets) {
    if (idx === sheetIndex) continue;
    const newIdx = idx > sheetIndex ? idx - 1 : idx;
    nextSheets.set(newIdx, sh);
    if (session.loaded.has(idx)) nextLoaded.add(newIdx);
  }
  session.sheets = nextSheets;
  session.loaded = nextLoaded;
  // 引用被删除工作表的公式改为 #REF!
  for (const [, sh] of session.sheets) {
    for (const row of sh.rows) {
      for (const cell of row.cells) {
        if (!cell.formula) continue;
        cell.formula = replaceAllStr(
          replaceAllStr(cell.formula, `'${replaceAllStr(oldName, "'", "''")}'!`, "#REF!"),
          `${oldName}!`,
          "#REF!",
        );
      }
    }
  }
  recalcSession(session);
  pushHistory(session, Math.min(sheetIndex, session.info.sheets.length - 1), "删除工作表", [{ type: "deleteSheet", name: oldName }], before);
  return { activeIndex: Math.min(sheetIndex, session.info.sheets.length - 1) };
}

function replaceAllStr(text: string, search: string, replacement: string): string {
  if (!search) return text;
  return text.split(search).join(replacement);
}

/* ---------- 撤销 / 重做 ---------- */

export function undo(path: string): HistoryEntry | null {
  const session = sessions.get(path);
  if (!session || !session.undo.length) return null;
  const entry = session.undo.pop() as HistoryEntry;
  restore(session, entry.before);
  session.ops.splice(Math.max(0, session.ops.length - entry.ops.length), entry.ops.length);
  session.redo.push(entry);
  return entry;
}

export function redo(path: string): HistoryEntry | null {
  const session = sessions.get(path);
  if (!session || !session.redo.length) return null;
  const entry = session.redo.pop() as HistoryEntry;
  restore(session, entry.after);
  // 恢复此步对应的操作（操作本身是幂等的模型快照，这里把 op 追加回待写回队列）
  session.ops.push(...entry.ops);
  session.undo.push(entry);
  return entry;
}

/* ---------- 保存 ---------- */

export async function saveXlsxSession(path: string): Promise<XlsxInfo> {
  const session = sessions.get(path);
  if (!session) throw new Error("工作簿会话不存在");
  if (!session.editable) throw new Error("为保护宏内容，暂不支持编辑保存 .xlsm，请改用系统应用打开编辑");
  if (session.saving) throw new Error("正在保存，请稍候");
  if (!session.ops.length) return cloneInfo(session.info);
  session.saving = true;
  try {
    const info = await xlsxSave(path, session.ops.slice());
    // 保存成功：清空历史与缓存，组件会按最新文件重新加载当前工作表
    session.info = info;
    session.ops = [];
    session.undo = [];
    session.redo = [];
    session.sheets.clear();
    session.loaded.clear();
    return info;
  } finally {
    session.saving = false;
  }
}