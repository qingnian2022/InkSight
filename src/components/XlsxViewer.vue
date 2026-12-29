<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  errorText,
  fileName,
  openExternal,
  type XlsxCell,
  type XlsxCellInput,
  type XlsxCellUpdate,
  type XlsxInfo,
  type XlsxMerge,
  type XlsxSheet,
  type XlsxStyle,
  type XlsxStylePatch,
} from "../api";
import { activeTab, saveActive, state } from "../store";
import { showToast } from "../ui/toast";
import Icon from "./Icon.vue";
import {
  addSheet,
  canRedo,
  canUndo,
  cellInputFromCell,
  CLEAR_STYLE_PATCH,
  cloneInfo,
  cloneSheet,
  deleteCols,
  deleteRows,
  deleteSheet,
  discardSession,
  editCells,
  editStyles,
  ensureSession,
  fullStylePatch,
  insertCols,
  insertRows,
  isDirty,
  loadSheet,
  mergeCells,
  mergeInfoAt,
  parseUserInput,
  redo,
  renameSheet,
  unmergeCells,
  undo,
  type HistoryEntry,
  type WorkbookSession,
} from "../xlsx/session";

const props = defineProps<{ path: string }>();

/* ---------- 响应式状态 ---------- */

let session: WorkbookSession | null = null;
const info = ref<XlsxInfo | null>(null);
const sheet = ref<XlsxSheet | null>(null);
const activeIndex = ref(0);
const loadingInfo = ref(false);
const loadingSheet = ref(false);
const error = ref("");
const editable = ref(true);
const dirty = ref(false);
const historyTick = ref(0);
const gridWrap = ref<HTMLElement | null>(null);
const formulaInput = ref<HTMLInputElement | null>(null);
const winStart = ref(0);
const winEnd = ref(0);

const selAnchor = ref<{ r: number; c: number } | null>(null);
const selFocus = ref<{ r: number; c: number } | null>(null);
const editing = ref<{ r: number; c: number; mode: "cell" | "formula"; original: string } | null>(null);
const draft = ref("");

const renamingSheet = ref<number | null>(null);
const sheetNameDraft = ref("");
const openMenu = ref(false);

let loadSeq = 0;
let scrollRaf = 0;
let resizeObs: ResizeObserver | null = null;
let dragging = false;

const HEADER_H = 28;
const OVERSCAN = 8;

const fullName = computed(() => info.value?.fileName ?? fileName(props.path));
const canUndoNow = computed(() => {
  historyTick.value;
  return canUndo(props.path);
});
const canRedoNow = computed(() => {
  historyTick.value;
  return canRedo(props.path);
});
const saveLabel = computed(() => {
  if (state.saveState === "saving") return "保存中…";
  return dirty.value ? "保存" : "已保存";
});

/* ---------- 状态与同步 ---------- */

function updateStatus(loading: boolean) {
  const inf = info.value;
  if (!inf) {
    state.xlsx = null;
    return;
  }
  const s = sheet.value;
  const idx = Math.min(Math.max(activeIndex.value, 0), inf.sheets.length - 1);
  state.xlsx = {
    sheets: inf.sheets.length,
    sheetIndex: idx + 1,
    sheetName: s?.name ?? inf.sheets[idx]?.name ?? "",
    rows: s?.rowCount ?? 0,
    cols: s?.colCount ?? 0,
    truncated: s?.truncated ?? false,
    size: inf.size,
    loading,
    editable: editable.value,
  };
}

function syncDirty() {
  const d = isDirty(props.path);
  dirty.value = d;
  const tab = state.tabs.find((t) => t.path === props.path);
  if (tab) tab.dirty = d;
  if (state.activePath === props.path) {
    state.saveState = d ? "dirty" : "saved";
    if (!d) state.error = "";
  }
  historyTick.value += 1;
}

function setDirtyFlag(d: boolean) {
  dirty.value = d;
  const tab = state.tabs.find((t) => t.path === props.path);
  if (tab) tab.dirty = d;
  if (state.activePath === props.path) {
    state.saveState = d ? "dirty" : "saved";
    if (!d) state.error = "";
  }
}

function guarded<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (err) {
    showToast(errorText(err), "error", 3400);
    return null;
  }
}

/* ---------- 读取工作簿 / 工作表 ---------- */

async function loadWorkbook(force = false) {
  const path = props.path;
  const seq = ++loadSeq;
  error.value = "";
  loadingInfo.value = true;
  loadingSheet.value = false;
  sheet.value = null;
  editing.value = null;
  selAnchor.value = null;
  selFocus.value = null;
  if (force) discardSession(path);
  try {
    const s = await ensureSession(path);
    if (seq !== loadSeq || props.path !== path) return;
    session = s;
    info.value = cloneInfo(s.info);
    editable.value = s.editable;
    if (activeIndex.value >= s.info.sheets.length) activeIndex.value = 0;
    syncDirty();
    loadingInfo.value = false;
    await fetchSheet(activeIndex.value, seq);
  } catch (err) {
    if (seq !== loadSeq || props.path !== path) return;
    session = null;
    info.value = null;
    sheet.value = null;
    error.value = errorText(err);
    loadingInfo.value = false;
    loadingSheet.value = false;
    updateStatus(false);
  }
}

async function fetchSheet(index: number, seq?: number, resetSelection = true) {
  const path = props.path;
  const mySeq = seq ?? loadSeq;
  if (!session) return;
  activeIndex.value = index;
  if (resetSelection) {
    selAnchor.value = null;
    selFocus.value = null;
  }
  editing.value = null;
  error.value = "";
  sheet.value = null;
  loadingSheet.value = true;
  updateStatus(true);
  try {
    const sh = await loadSheet(path, index);
    if (mySeq !== loadSeq || props.path !== path) return;
    sheet.value = cloneSheet(sh);
    loadingSheet.value = false;
    if (resetSelection) {
      selAnchor.value = { r: 0, c: 0 };
      selFocus.value = { r: 0, c: 0 };
    } else {
      clampSelection();
    }
    updateStatus(false);
    winStart.value = 0;
    winEnd.value = 0;
    await nextTick();
    if (gridWrap.value) {
      gridWrap.value.scrollTop = 0;
      gridWrap.value.scrollLeft = 0;
    }
    computeWindow();
  } catch (err) {
    if (mySeq !== loadSeq || props.path !== path) return;
    error.value = errorText(err);
    sheet.value = null;
    loadingSheet.value = false;
    updateStatus(false);
  }
}

function applySessionResult(nextSheet: XlsxSheet) {
  sheet.value = nextSheet;
  if (session) info.value = cloneInfo(session.info);
  editing.value = null;
  syncDirty();
  updateStatus(false);
  void nextTick(() => {
    computeWindow();
    ensureSelectionVisible();
  });
}

async function switchSheet(index: number) {
  if (!info.value || loadingSheet.value) return;
  if (renamingSheet.value !== null) return;
  if (index === activeIndex.value && sheet.value) return;
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  await fetchSheet(index);
}

async function reload() {
  if (editing.value) cancelEdit();
  if (isDirty(props.path)) {
    if (!window.confirm("当前表格有未保存的修改，重新读取将丢弃这些修改，继续？")) return;
  }
  discardSession(props.path);
  setDirtyFlag(false);
  activeIndex.value = 0;
  await loadWorkbook(true);
}

async function reloadAfterSave() {
  const seq = ++loadSeq;
  const path = props.path;
  try {
    const s = await ensureSession(path);
    if (seq !== loadSeq || props.path !== path) return;
    session = s;
    info.value = cloneInfo(s.info);
    editable.value = s.editable;
    if (activeIndex.value >= s.info.sheets.length) activeIndex.value = s.info.sheets.length - 1;
    setDirtyFlag(false);
    await fetchSheet(Math.max(0, activeIndex.value), seq, false);
    showToast("已保存到原文件", "info", 1600);
  } catch (err) {
    showToast(`重新读取失败：${errorText(err)}`, "error", 3600);
  }
}

async function saveNow() {
  if (editing.value) commitEdit(null, false);
  if (!editable.value || !isDirty(props.path)) return;
  await saveActive();
}

async function openInSystem() {
  try {
    await openExternal(props.path);
  } catch (err) {
    showToast(errorText(err), "error", 4000);
  }
}

/* ---------- 列 / 行几何 ---------- */

const colCount = computed(() => sheet.value?.colCount ?? 0);
const colList = computed(() => Array.from({ length: colCount.value }, (_, i) => i));

const colWidths = computed<number[]>(() => {
  const s = sheet.value;
  if (!s) return [];
  const def = s.defaultColWidth || 68;
  const arr: number[] = new Array(s.colCount).fill(def);
  for (const col of s.cols) {
    if (col.c >= 0 && col.c < arr.length && col.width > 0) arr[col.c] = col.width;
  }
  // 按单元格内容宽度做「只增不减」的轻量自适应，避免默认窄列把金额/表头截成省略号
  const covered = new Set<string>();
  for (const m of s.merges) {
    if ((m.colspan ?? 1) <= 1) continue;
    const rEnd = Math.min(s.rowCount, m.r + (m.rowspan ?? 1));
    const cEnd = Math.min(s.colCount, m.c + (m.colspan ?? 1));
    for (let r = m.r; r < rEnd; r += 1) {
      for (let c = m.c; c < cEnd; c += 1) covered.add(`${r}:${c}`);
    }
  }
  for (const row of s.rows) {
    for (const cell of row.cells) {
      if (cell.c < 0 || cell.c >= arr.length) continue;
      if (covered.has(`${row.r}:${cell.c}`)) continue;
      const text = cell.text;
      if (!text) continue;
      const fs = Math.max(10, Math.min(24, (cell.style?.size ?? 12) * 1.02));
      let textW = 0;
      for (const ch of text) {
        textW += ch.charCodeAt(0) > 0x2e7f ? fs : fs * 0.58;
      }
      if (cell.style?.bold) textW *= 1.06;
      const need = Math.min(240, Math.ceil(textW + 22));
      if (need > arr[cell.c]) arr[cell.c] = need;
    }
  }
  return arr;
});

const colPrefix = computed<number[]>(() => {
  const p = [0];
  colWidths.value.forEach((w, i) => p.push(p[i] + w));
  return p;
});

const totalWidth = computed(() => 42 + (colPrefix.value[colPrefix.value.length - 1] ?? 0));

const rowMap = computed(() => {
  const m = new Map<number, XlsxSheet["rows"][number]>();
  if (sheet.value) for (const row of sheet.value.rows) m.set(row.r, row);
  return m;
});

const rowHeights = computed<number[]>(() => {
  const s = sheet.value;
  if (!s) return [];
  const def = s.defaultRowHeight || 24;
  const arr: number[] = new Array(s.rowCount);
  for (let i = 0; i < s.rowCount; i += 1) {
    const h = rowMap.value.get(i)?.h;
    arr[i] = Math.max(20, Math.min(260, h ?? def));
  }
  return arr;
});

const prefix = computed<number[]>(() => {
  const p = [0];
  const hs = rowHeights.value;
  for (let i = 0; i < hs.length; i += 1) p.push(p[i] + hs[i]);
  return p;
});

const freezeRows = computed(() => {
  const s = sheet.value;
  if (!s?.freeze) return 0;
  return Math.max(0, Math.min(s.freeze.rows, 12, s.rowCount));
});

const frozenRowList = computed(() => {
  const out: number[] = [];
  for (let r = 0; r < freezeRows.value; r += 1) out.push(r);
  return out;
});

const mainRows = computed(() => {
  const s = sheet.value;
  if (!s) return [];
  const out: number[] = [];
  const from = Math.max(winStart.value, freezeRows.value);
  const to = Math.min(winEnd.value, s.rowCount - 1);
  for (let r = from; r <= to; r += 1) out.push(r);
  return out;
});

const topPad = computed(() => {
  if (!sheet.value || !mainRows.value.length) return 0;
  const f = freezeRows.value;
  if (winStart.value <= f) return 0;
  return Math.max(0, prefix.value[winStart.value] - prefix.value[f]);
});

const bottomPad = computed(() => {
  if (!sheet.value || !mainRows.value.length) return 0;
  const last = Math.min(winEnd.value, sheet.value.rowCount - 1);
  return Math.max(0, prefix.value[sheet.value.rowCount] - prefix.value[last + 1]);
});

function rowH(r: number): number {
  return rowHeights.value[r] ?? 24;
}

function frozenTop(r: number): number {
  return HEADER_H + (prefix.value[r] ?? 0);
}

function computeWindow() {
  const s = sheet.value;
  if (!s) return;
  const n = s.rowCount;
  const f = freezeRows.value;
  if (f >= n) {
    winStart.value = n;
    winEnd.value = n;
    return;
  }
  const wrap = gridWrap.value;
  const viewH = Math.max(100, (wrap?.clientHeight ?? 540) - HEADER_H);
  const scrollTop = wrap?.scrollTop ?? 0;
  const p = prefix.value;
  let start = f;
  while (start < n && p[start + 1] - p[f] <= scrollTop) start += 1;
  let end = start;
  const limit = scrollTop + Math.max(40, viewH - f);
  while (end < n && p[end] - p[f] < limit) end += 1;
  if (end <= start) end = start + 1;
  const from = Math.max(f, start - OVERSCAN);
  const to = Math.min(n - 1, end - 1 + OVERSCAN);
  winStart.value = Math.min(from, n - 1);
  winEnd.value = Math.max(winStart.value, to);
}

function onGridScroll() {
  if (scrollRaf) return;
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = 0;
    computeWindow();
  });
}

/* ---------- 单元格数据 / 合并单元格 ---------- */

const cellKey = (r: number, c: number) => r * 1024 + c;

const cellMap = computed(() => {
  const m = new Map<number, XlsxCell>();
  const s = sheet.value;
  if (!s) return m;
  for (const row of s.rows) {
    for (const cell of row.cells) m.set(cellKey(row.r, cell.c), cell);
  }
  return m;
});

const mergeInfo = computed(() => {
  const active = new Map<number, XlsxMerge>();
  const covered = new Set<number>();
  const s = sheet.value;
  if (!s) return { active, covered };
  const f = freezeRows.value;
  const ws = winStart.value;
  const we = winEnd.value;
  for (const m of s.merges) {
    if (m.rowspan <= 1 && m.colspan <= 1) continue;
    const endR = m.r + m.rowspan - 1;
    let on = false;
    if (m.r < f) {
      on = endR < f;
    } else if (f > 0 ? m.r >= f : true) {
      on = m.r >= ws && endR <= we;
    }
    if (!on) continue;
    active.set(cellKey(m.r, m.c), m);
    for (let rr = m.r; rr <= endR; rr += 1) {
      for (let cc = m.c; cc <= m.c + m.colspan - 1; cc += 1) {
        if (rr !== m.r || cc !== m.c) covered.add(cellKey(rr, cc));
      }
    }
  }
  return { active, covered };
});

function isCovered(r: number, c: number): boolean {
  return mergeInfo.value.covered.has(cellKey(r, c));
}

function spanOf(r: number, c: number): { rowspan: number; colspan: number } {
  const m = mergeInfo.value.active.get(cellKey(r, c));
  return m ? { rowspan: m.rowspan, colspan: m.colspan } : { rowspan: 1, colspan: 1 };
}

function cellAt(r: number, c: number): XlsxCell | null {
  return cellMap.value.get(cellKey(r, c)) ?? null;
}

function cellText(r: number, c: number): string {
  return cellAt(r, c)?.text ?? "";
}

function rawMergeAt(r: number, c: number): XlsxMerge | undefined {
  const s = sheet.value;
  if (!s) return undefined;
  return s.merges.find((m) => r >= m.r && r < m.r + m.rowspan && c >= m.c && c < m.c + m.colspan);
}

function mergeAnchor(r: number, c: number): { r: number; c: number } {
  const m = rawMergeAt(r, c);
  return m ? { r: m.r, c: m.c } : { r, c };
}

function mergeBounds(r: number, c: number): { r1: number; c1: number; r2: number; c2: number } {
  const m = rawMergeAt(r, c);
  if (!m) return { r1: r, c1: c, r2: r, c2: c };
  return { r1: m.r, c1: m.c, r2: m.r + m.rowspan - 1, c2: m.c + m.colspan - 1 };
}

/* ---------- 选择区域 ---------- */

const selRect = computed(() => {
  const a = selAnchor.value;
  const f = selFocus.value ?? a;
  if (!a || !f) return null;
  return {
    r1: Math.min(a.r, f.r),
    c1: Math.min(a.c, f.c),
    r2: Math.max(a.r, f.r),
    c2: Math.max(a.c, f.c),
  };
});

function clampSelection() {
  const s = sheet.value;
  if (!s) {
    selAnchor.value = null;
    selFocus.value = null;
    return;
  }
  const clamp = (p: { r: number; c: number }) => {
    const a = mergeAnchor(
      Math.max(0, Math.min(s.rowCount - 1, p.r)),
      Math.max(0, Math.min(s.colCount - 1, p.c)),
    );
    return { r: a.r, c: a.c };
  };
  if (!selAnchor.value) {
    selAnchor.value = { r: 0, c: 0 };
    selFocus.value = { r: 0, c: 0 };
    return;
  }
  selAnchor.value = clamp(selAnchor.value);
  selFocus.value = clamp(selFocus.value ?? selAnchor.value);
}

function isActiveCell(r: number, c: number): boolean {
  return !!selAnchor.value && selAnchor.value.r === r && selAnchor.value.c === c;
}

function isInRange(r: number, c: number): boolean {
  const rect = selRect.value;
  if (!rect) return false;
  const m = rawMergeAt(r, c);
  if (m) {
    return !(m.r + m.rowspan - 1 < rect.r1 || m.r > rect.r2 || m.c + m.colspan - 1 < rect.c1 || m.c > rect.c2);
  }
  return r >= rect.r1 && r <= rect.r2 && c >= rect.c1 && c <= rect.c2;
}

function cellClass(r: number, c: number): Record<string, boolean> {
  const cell = cellAt(r, c);
  const st = cell?.style;
  const isSel = isActiveCell(r, c);
  const numeric = cell?.kind === "number" || cell?.kind === "date";
  return {
    sel: isSel,
    inrange: !isSel && isInRange(r, c),
    num: numeric && !st?.align,
    date: cell?.kind === "date",
    err: cell?.kind === "error",
    wrap: !!st?.wrap,
    merged: mergeInfo.value.active.has(cellKey(r, c)),
  };
}

function colActive(c: number): boolean {
  const rect = selRect.value;
  return !!rect && c >= rect.c1 && c <= rect.c2;
}

function rowActive(r: number): boolean {
  const rect = selRect.value;
  return !!rect && r >= rect.r1 && r <= rect.r2;
}

function parseHexColor(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) {
    const v = Math.round(l * 255).toString(16).padStart(2, "0");
    return `#${v}${v}${v}`;
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const r = hue2rgb(p, q, h + 1 / 3);
  const g = hue2rgb(p, q, h);
  const b = hue2rgb(p, q, h - 1 / 3);
  return (
    "#" +
    [r, g, b]
      .map((x) => Math.round(x * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

/** 深色主题下提亮暗色字体，同时保留原有色相（状态绿/橙等保持可辨） */
function darkCellColor(hex: string): string {
  const rgb = parseHexColor(hex);
  if (!rgb) return hex;
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  if (l >= 0.56) return hex;
  return hslToHex(h, Math.min(s, 0.72), 0.74);
}

/** 深色主题下把浅色填充转成低透明度叠色，避免浅底变灰块、深字看不清 */
function darkCellFill(hex: string): string {
  const rgb = parseHexColor(hex);
  if (!rgb) return hex;
  const [, , l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const alpha = l > 0.85 ? 0.1 : l > 0.55 ? 0.16 : 0.32;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function cellStyle(r: number, c: number, frozen: boolean): Record<string, string> {
  const cell = cellAt(r, c);
  const st = cell?.style;
  const css: Record<string, string> = {};
  if (frozen) css.top = `${frozenTop(r)}px`;
  if (!st) return css;
  const dark = state.theme === "dark";
  if (st.fill) css["--cell-fill"] = dark ? darkCellFill(st.fill) : st.fill;
  if (st.color) css["--cell-color"] = dark ? darkCellColor(st.color) : st.color;
  if (st.bold) css.fontWeight = "650";
  if (st.italic) css.fontStyle = "italic";
  if (st.underline || st.strike) {
    css.textDecoration = [st.underline ? "underline" : "", st.strike ? "line-through" : ""]
      .filter(Boolean)
      .join(" ");
  }
  if (st.size) css.fontSize = `${Math.max(10, Math.min(24, st.size * 1.02))}px`;
  if (st.align) css.textAlign = st.align;
  if (st.valign) css.verticalAlign = st.valign;
  if (st.wrap) css.whiteSpace = "pre-wrap";
  return css;
}

function colName(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/* ---------- 公式栏 / 编辑 ---------- */

const activeCell = computed<XlsxCell | null>(() => {
  const a = selAnchor.value;
  if (!a) return null;
  return cellAt(a.r, a.c);
});

const selAddr = computed(() =>
  selAnchor.value ? `${colName(selAnchor.value.c)}${selAnchor.value.r + 1}` : "",
);

const selRangeAddr = computed(() => {
  const rect = selRect.value;
  if (!rect) return "";
  if (rect.r1 === rect.r2 && rect.c1 === rect.c2) return selAddr.value;
  return `${colName(rect.c1)}${rect.r1 + 1}:${colName(rect.c2)}${rect.r2 + 1}`;
});

const formulaText = computed(() => {
  const cell = activeCell.value;
  if (!cell) return "";
  return cell.formula ?? cell.text;
});

function editTextAt(r: number, c: number): string {
  const cell = cellAt(r, c);
  if (!cell) return "";
  return cell.formula ?? cell.text;
}

function isEditingCell(r: number, c: number): boolean {
  const ed = editing.value;
  return !!ed && ed.mode === "cell" && ed.r === r && ed.c === c;
}

function focusGrid() {
  void nextTick(() => gridWrap.value?.focus({ preventScroll: true }));
}

function startEdit(mode: "cell" | "formula", initial?: string, selectAll = false) {
  if (!editable.value || !sheet.value) return;
  if (!selAnchor.value) {
    selAnchor.value = { r: 0, c: 0 };
    selFocus.value = { r: 0, c: 0 };
  }
  const r = selAnchor.value.r;
  const c = selAnchor.value.c;
  const original = editTextAt(r, c);
  editing.value = { r, c, mode, original };
  draft.value = initial ?? original;
  void nextTick(() => {
    if (mode === "cell") {
      const el = gridWrap.value?.querySelector<HTMLInputElement>(".xv-cell-input");
      if (el) {
        el.focus({ preventScroll: true });
        if (selectAll) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
      }
    } else {
      const el = formulaInput.value;
      if (el) {
        el.focus({ preventScroll: true });
        if (selectAll) el.select();
      }
    }
  });
}

function startEditCell() {
  if (!editable.value || !selAnchor.value) return;
  startEdit("cell", editTextAt(selAnchor.value.r, selAnchor.value.c), false);
}

function onFormulaFocus() {
  if (!editable.value || !sheet.value || loadingSheet.value) return;
  if (editing.value) return;
  startEdit("formula", undefined, true);
}

function onFormulaInput(e: Event) {
  if (!editing.value) return;
  draft.value = (e.target as HTMLInputElement).value;
}

function onCellInput(e: Event) {
  draft.value = (e.target as HTMLInputElement).value;
}

function labelForInput(input: XlsxCellInput): string {
  if (input.kind === "formula") return "输入公式";
  if (input.kind === "blank") return "清除内容";
  return "编辑单元格";
}

function commitEdit(
  move: "down" | "up" | "right" | "left" | null = null,
  focusAfter = true,
): boolean {
  const ed = editing.value;
  if (!ed) return false;
  const raw = draft.value;
  editing.value = null;
  let ok = true;
  if (raw !== ed.original) {
    const cell = cellAt(ed.r, ed.c);
    const input = parseUserInput(raw, cell?.style);
    const result = guarded(() =>
      editCells(props.path, Math.min(activeIndex.value, (info.value?.sheets.length ?? 1) - 1), [{ r: ed.r, c: ed.c, value: input }], labelForInput(input)),
    );
    if (result) {
      applySessionResult(result);
    } else {
      ok = false;
    }
  }
  if (move && ok) {
    const delta: Record<string, [number, number]> = {
      down: [1, 0],
      up: [-1, 0],
      right: [0, 1],
      left: [0, -1],
    };
    const d = delta[move];
    if (d) moveActive(d[0], d[1], false);
  }
  if (focusAfter) focusGrid();
  return ok;
}

function cancelEdit() {
  editing.value = null;
  draft.value = "";
  focusGrid();
}

function onEditBlur(mode: "cell" | "formula") {
  if (editing.value && editing.value.mode === mode) {
    commitEdit(null, false);
  }
}

function onEditKeydown(e: KeyboardEvent) {
  if (!editing.value) return;
  if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    commitEdit(e.shiftKey ? "up" : "down");
  } else if (e.key === "Tab") {
    e.preventDefault();
    e.stopPropagation();
    commitEdit(e.shiftKey ? "left" : "right");
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    cancelEdit();
  }
}

/* ---------- 单元格坐标与选择移动 ---------- */

function moveActive(dr: number, dc: number, extend: boolean) {
  const s = sheet.value;
  if (!s) return;
  if (!selAnchor.value) {
    selAnchor.value = { r: 0, c: 0 };
    selFocus.value = { r: 0, c: 0 };
    return;
  }
  if (extend) {
    const f = selFocus.value ?? selAnchor.value;
    let nr = Math.max(0, Math.min(s.rowCount - 1, f.r + dr));
    let nc = Math.max(0, Math.min(s.colCount - 1, f.c + dc));
    const a = mergeAnchor(nr, nc);
    if (dr > 0 || dc > 0) {
      const b = mergeBounds(a.r, a.c);
      nr = b.r2;
      nc = b.c2;
    } else {
      nr = a.r;
      nc = a.c;
    }
    selFocus.value = { r: nr, c: nc };
  } else {
    const b = mergeBounds(selAnchor.value.r, selAnchor.value.c);
    let baseR = b.r1;
    let baseC = b.c1;
    if (dr > 0) baseR = b.r2;
    if (dc > 0) baseC = b.c2;
    let nr = baseR + dr;
    let nc = baseC + dc;
    if (dr === 0) nr = b.r1;
    if (dc === 0) nc = b.c1;
    nr = Math.max(0, Math.min(s.rowCount - 1, nr));
    nc = Math.max(0, Math.min(s.colCount - 1, nc));
    const a = mergeAnchor(nr, nc);
    selAnchor.value = { r: a.r, c: a.c };
    selFocus.value = { r: a.r, c: a.c };
  }
  ensureSelectionVisible();
}

function selectAllCells() {
  const s = sheet.value;
  if (!s) return;
  selAnchor.value = mergeAnchor(0, 0);
  selFocus.value = { r: s.rowCount - 1, c: s.colCount - 1 };
  ensureSelectionVisible();
}

function ensureCellVisible(r: number, c: number) {
  const s = sheet.value;
  const wrap = gridWrap.value;
  if (!s || !wrap) return;
  const f = freezeRows.value;
  if (r >= f) {
    const p = prefix.value;
    const rowTop = p[r] - p[f];
    const rowBottom = rowTop + rowH(r);
    const viewH = Math.max(40, wrap.clientHeight - HEADER_H - f);
    if (rowTop < wrap.scrollTop) wrap.scrollTop = rowTop;
    else if (rowBottom > wrap.scrollTop + viewH) wrap.scrollTop = rowBottom - viewH;
  }
  const cp = colPrefix.value;
  const left = cp[c] ?? 0;
  const right = left + (colWidths.value[c] ?? 68);
  const viewW = Math.max(60, wrap.clientWidth - 42);
  if (left < wrap.scrollLeft) wrap.scrollLeft = Math.max(0, left - 4);
  else if (right > wrap.scrollLeft + viewW) wrap.scrollLeft = right - viewW + 24;
}

function ensureSelectionVisible() {
  const a = selAnchor.value;
  const f = selFocus.value ?? a;
  if (!a) return;
  ensureCellVisible(a.r, a.c);
  if (f && (f.r !== a.r || f.c !== a.c)) ensureCellVisible(f.r, f.c);
}

/* ---------- 鼠标选择 ---------- */

function onCellMouseDown(r: number, c: number, e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (target && target.classList.contains("xv-cell-input")) return;
  if (!sheet.value) return;
  e.preventDefault();
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  gridWrap.value?.focus({ preventScroll: true });
  const a = mergeAnchor(r, c);
  if (e.shiftKey && selAnchor.value) {
    selFocus.value = { r: a.r, c: a.c };
  } else {
    selAnchor.value = { r: a.r, c: a.c };
    selFocus.value = { r: a.r, c: a.c };
    dragging = true;
  }
  ensureSelectionVisible();
}

function onCellMouseEnter(r: number, c: number) {
  if (!dragging || !selAnchor.value || !sheet.value) return;
  if (editing.value) return;
  const a = mergeAnchor(r, c);
  if (selFocus.value && selFocus.value.r === a.r && selFocus.value.c === a.c) return;
  selFocus.value = { r: a.r, c: a.c };
}

function onCellDblClick(r: number, c: number, e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (target && target.classList.contains("xv-cell-input")) return;
  if (!editable.value) return;
  e.preventDefault();
  if (editing.value) commitEdit(null, false);
  const a = mergeAnchor(r, c);
  selAnchor.value = { r: a.r, c: a.c };
  selFocus.value = { r: a.r, c: a.c };
  startEdit("cell", editTextAt(a.r, a.c), false);
}

function onRowHeaderDown(r: number, e: MouseEvent) {
  if (!sheet.value) return;
  e.preventDefault();
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  gridWrap.value?.focus({ preventScroll: true });
  const lastC = sheet.value.colCount - 1;
  if (e.shiftKey && selAnchor.value) {
    selAnchor.value = { r: selAnchor.value.r, c: 0 };
    selFocus.value = { r, c: lastC };
  } else {
    selAnchor.value = { r, c: 0 };
    selFocus.value = { r, c: lastC };
  }
  ensureSelectionVisible();
}

function onColHeaderDown(c: number, e: MouseEvent) {
  if (!sheet.value) return;
  e.preventDefault();
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  gridWrap.value?.focus({ preventScroll: true });
  const lastR = sheet.value.rowCount - 1;
  if (e.shiftKey && selAnchor.value) {
    selAnchor.value = { r: 0, c: selAnchor.value.c };
    selFocus.value = { r: lastR, c };
  } else {
    selAnchor.value = { r: 0, c };
    selFocus.value = { r: lastR, c };
  }
  ensureSelectionVisible();
}

function onCornerDown(e: MouseEvent) {
  if (!sheet.value) return;
  e.preventDefault();
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  gridWrap.value?.focus({ preventScroll: true });
  selectAllCells();
}

/* ---------- 选择目标 / 清空 / 剪贴板 ---------- */

function selectionTargets(): { r: number; c: number }[] {
  const s = sheet.value;
  const rect = selRect.value;
  if (!s || !rect) return [];
  const out: { r: number; c: number }[] = [];
  const seen = new Set<string>();
  const covered = new Set<string>();
  for (const m of s.merges) {
    if (m.rowspan <= 1 && m.colspan <= 1) continue;
    const endR = m.r + m.rowspan - 1;
    const endC = m.c + m.colspan - 1;
    if (endR < rect.r1 || m.r > rect.r2 || endC < rect.c1 || m.c > rect.c2) continue;
    const key = `${m.r}:${m.c}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ r: m.r, c: m.c });
    }
    for (let rr = m.r; rr <= endR; rr += 1) {
      for (let cc = m.c; cc <= endC; cc += 1) {
        if (rr !== m.r || cc !== m.c) covered.add(`${rr}:${cc}`);
      }
    }
  }
  for (let r = rect.r1; r <= rect.r2; r += 1) {
    for (let c = rect.c1; c <= rect.c2; c += 1) {
      const key = `${r}:${c}`;
      if (covered.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push({ r, c });
    }
  }
  return out;
}

function clearSelection(label = "清除内容") {
  if (!editable.value || !sheet.value) return;
  const targets = selectionTargets();
  const updates: XlsxCellUpdate[] = [];
  for (const t of targets) {
    const cell = cellAt(t.r, t.c);
    if (!cell) continue;
    if (cell.text === "" && !cell.formula) continue;
    updates.push({ r: t.r, c: t.c, value: { kind: "blank" } });
  }
  if (!updates.length) return;
  const result = guarded(() => editCells(props.path, activeIndex.value, updates, label));
  if (result) applySessionResult(result);
}

interface ClipCell {
  input: XlsxCellInput;
  /** 只有源单元格本身带样式/内容时才带完整样式，空单元格不覆盖目标样式 */
  style?: XlsxStylePatch;
  hasStyle: boolean;
}

interface InternalClip {
  cells: ClipCell[][];
  tsv: string;
}

let internalClip: InternalClip | null = null;

function escapeTsvCell(text: string): string {
  if (/[\t\r\n"]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function buildClipboard(): { cells: ClipCell[][]; tsv: string } | null {
  const rect = selRect.value;
  if (!rect) return null;
  const cells: ClipCell[][] = [];
  const lines: string[] = [];
  for (let r = rect.r1; r <= rect.r2; r += 1) {
    const rowCells: ClipCell[] = [];
    const rowTexts: string[] = [];
    for (let c = rect.c1; c <= rect.c2; c += 1) {
      const cell = cellAt(r, c);
      const m = rawMergeAt(r, c);
      if (m && (m.r !== r || m.c !== c)) {
        rowCells.push({ input: { kind: "blank" }, hasStyle: false });
        rowTexts.push("");
        continue;
      }
      if (!cell) {
        rowCells.push({ input: { kind: "blank" }, hasStyle: false });
        rowTexts.push("");
        continue;
      }
      const input = cellInputFromCell(cell);
      const hasStyle = !!cell.style;
      rowCells.push({
        input,
        hasStyle,
        style: hasStyle ? fullStylePatch(cell.style) : undefined,
      });
      rowTexts.push(cell.text);
    }
    cells.push(rowCells);
    lines.push(rowTexts.map(escapeTsvCell).join("\t"));
  }
  return { cells, tsv: lines.join("\n") };
}

function onCopy(e: ClipboardEvent) {
  if (editing.value || !sheet.value) return;
  const clip = buildClipboard();
  if (!clip) return;
  e.preventDefault();
  e.clipboardData?.setData("text/plain", clip.tsv);
  internalClip = clip;
}

function onCut(e: ClipboardEvent) {
  if (editing.value || !sheet.value) return;
  if (!editable.value) return;
  const clip = buildClipboard();
  if (!clip) return;
  e.preventDefault();
  e.clipboardData?.setData("text/plain", clip.tsv);
  internalClip = clip;
  clearSelection("剪切");
}

function parseTsv(text: string): string[][] {
  const raw = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (trimmed === "") return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

function onPaste(e: ClipboardEvent) {
  if (editing.value || !sheet.value) return;
  if (!editable.value) return;
  const text = e.clipboardData?.getData("text/plain") ?? "";
  e.preventDefault();
  if (!text && !internalClip) return;
  let cells: ClipCell[][];
  let useStyle = false;
  if (internalClip && text === internalClip.tsv) {
    cells = internalClip.cells;
    useStyle = true;
  } else {
    const matrix = parseTsv(text);
    if (!matrix.length) return;
    cells = matrix.map((row) =>
      row.map((v) => ({
        input: parseUserInput(v),
        hasStyle: false,
      })),
    );
  }
  if (!cells.length) return;
  const s = sheet.value;
  const start = selRect.value ? { r: selRect.value.r1, c: selRect.value.c1 } : { r: 0, c: 0 };
  const updates: XlsxCellUpdate[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    const r = start.r + i;
    if (r >= s.rowCount) break;
    for (let j = 0; j < cells[i].length; j += 1) {
      const c = start.c + j;
      if (c >= s.colCount) break;
      const src = cells[i][j];
      const u: XlsxCellUpdate = { r, c, value: src.input };
      if (useStyle && src.hasStyle && src.style) u.style = src.style;
      updates.push(u);
    }
  }
  if (!updates.length) return;
  const result = guarded(() => editCells(props.path, activeIndex.value, updates, "粘贴"));
  if (!result) return;
  applySessionResult(result);
  const maxCols = Math.max(...cells.map((r) => r.length));
  selAnchor.value = { r: start.r, c: start.c };
  selFocus.value = {
    r: Math.min(s.rowCount - 1, start.r + cells.length - 1),
    c: Math.min(s.colCount - 1, start.c + maxCols - 1),
  };
  ensureSelectionVisible();
}

/* ---------- 键盘 ---------- */

function onGridKey(e: KeyboardEvent) {
  const s = sheet.value;
  if (!s || loadingSheet.value) return;
  if (editing.value) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key;
  if (mod) {
    const lower = key.toLowerCase();
    if (lower === "z") {
      e.preventDefault();
      if (e.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (lower === "y") {
      e.preventDefault();
      doRedo();
      return;
    }
    if (lower === "b") {
      e.preventDefault();
      toggleBool("bold");
      return;
    }
    if (lower === "i") {
      e.preventDefault();
      toggleBool("italic");
      return;
    }
    if (lower === "u") {
      e.preventDefault();
      toggleBool("underline");
      return;
    }
    if (lower === "5") {
      e.preventDefault();
      toggleBool("strike");
      return;
    }
    if (lower === "a") {
      e.preventDefault();
      selectAllCells();
      return;
    }
    return;
  }
  if (key === "ArrowUp" || key === "ArrowDown" || key === "ArrowLeft" || key === "ArrowRight") {
    e.preventDefault();
    const dr = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
    const dc = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
    moveActive(dr, dc, e.shiftKey);
    return;
  }
  if (key === "Tab") {
    e.preventDefault();
    moveActive(0, e.shiftKey ? -1 : 1, false);
    return;
  }
  if (key === "Enter") {
    e.preventDefault();
    moveActive(e.shiftKey ? -1 : 1, 0, false);
    return;
  }
  if (key === "Home") {
    e.preventDefault();
    if (selAnchor.value) {
      selAnchor.value = { r: selAnchor.value.r, c: 0 };
      selFocus.value = { ...selAnchor.value };
      ensureSelectionVisible();
    }
    return;
  }
  if (key === "End") {
    e.preventDefault();
    if (selAnchor.value) {
      selAnchor.value = { r: selAnchor.value.r, c: s.colCount - 1 };
      selFocus.value = { ...selAnchor.value };
      ensureSelectionVisible();
    }
    return;
  }
  if (key === "PageDown" || key === "PageUp") {
    e.preventDefault();
    moveActive(key === "PageDown" ? 15 : -15, 0, e.shiftKey);
    return;
  }
  if (key === "Delete" || key === "Backspace") {
    e.preventDefault();
    clearSelection();
    return;
  }
  if (key === "F2") {
    e.preventDefault();
    startEditCell();
    return;
  }
  if (key === "Escape") {
    if (selAnchor.value) selFocus.value = { ...selAnchor.value };
    openMenu.value = false;
    return;
  }
  if (key.length === 1 && !e.altKey && !mod) {
    e.preventDefault();
    if (editable.value) startEdit("cell", key, false);
  }
}

function onWindowKeydownCapture(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  if (state.activePath !== props.path) return;
  if (!sheet.value && loadingInfo.value) return;
  const lower = e.key.toLowerCase();
  if (lower === "s") {
    e.preventDefault();
    e.stopPropagation();
    if (editing.value) commitEdit(null, false);
    void saveNow();
    return;
  }
  if ((lower === "z" || lower === "y") && !editing.value) {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
    e.preventDefault();
    e.stopPropagation();
    if (lower === "y" || e.shiftKey) doRedo();
    else doUndo();
  }
}

function onWindowMouseDown() {
  if (openMenu.value) openMenu.value = false;
}

function onWindowMouseUp() {
  dragging = false;
}

/* ---------- 格式工具栏 ---------- */

const activeStyle = computed<XlsxStyle>(() => activeCell.value?.style ?? {});

const colorValue = computed(() => {
  const c = activeStyle.value.color;
  if (c && /^#[0-9a-f]{6}$/i.test(c)) return c;
  return "#3a332c";
});

const fillValue = computed(() => {
  const f = activeStyle.value.fill;
  if (f && /^#[0-9a-f]{6}$/i.test(f)) return f;
  return "#fff2cc";
});

const sizeOptions = computed(() => {
  const list = [10, 11, 12, 13, 14, 16, 18, 20, 24];
  const cur = activeStyle.value.size;
  if (cur && !list.includes(Math.round(cur))) {
    list.push(Math.round(cur));
    list.sort((a, b) => a - b);
  }
  return list;
});

const NUM_FMT_PRESETS = [
  { value: "", label: "常规" },
  { value: "0", label: "整数" },
  { value: "0.00", label: "数值 0.00" },
  { value: "#,##0.00", label: "千分位" },
  { value: "0.00%", label: "百分比" },
  { value: "¥#,##0.00", label: "货币" },
  { value: "yyyy-mm-dd", label: "日期" },
  { value: "hh:mm", label: "时间" },
];

const numFmtOptions = computed(() => {
  const cur = activeStyle.value.numFmt ?? "";
  if (cur && !NUM_FMT_PRESETS.some((x) => x.value === cur)) {
    return [...NUM_FMT_PRESETS, { value: cur, label: cur }];
  }
  return NUM_FMT_PRESETS;
});

const activeMerged = computed(() => {
  const a = selAnchor.value;
  if (!sheet.value || !a) return undefined;
  return mergeInfoAt(sheet.value, a.r, a.c);
});

function applyStylePatch(patch: XlsxStylePatch, label: string) {
  if (!editable.value || !sheet.value) return;
  const targets = selectionTargets();
  if (!targets.length) return;
  const result = guarded(() => editStyles(props.path, activeIndex.value, targets, patch, label));
  if (result) applySessionResult(result);
}

function toggleBool(key: "bold" | "italic" | "underline" | "strike" | "wrap") {
  const next = !activeStyle.value[key];
  const labels: Record<string, string> = {
    bold: "加粗",
    italic: "斜体",
    underline: "下划线",
    strike: "删除线",
    wrap: "自动换行",
  };
  const patch: XlsxStylePatch = {};
  patch[key] = next;
  applyStylePatch(patch, labels[key]);
}

function setAlign(a: "left" | "center" | "right") {
  const next = activeStyle.value.align === a ? "" : a;
  const labels: Record<string, string> = { left: "左对齐", center: "居中对齐", right: "右对齐" };
  applyStylePatch({ align: next }, labels[a]);
}

function onSizeChange(e: Event) {
  const size = Number((e.target as HTMLSelectElement).value);
  if (!Number.isFinite(size)) return;
  applyStylePatch({ size }, "调整字号");
}

function onNumFmtChange(e: Event) {
  const value = (e.target as HTMLSelectElement).value;
  if (!value) applyStylePatch({ numFmt: "" }, "设为常规格式");
  else applyStylePatch({ numFmt: value }, "设置数字格式");
}

function onColorChange(kind: "color" | "fill", e: Event) {
  const value = (e.target as HTMLInputElement).value;
  applyStylePatch(kind === "color" ? { color: value } : { fill: value }, kind === "color" ? "设置字体颜色" : "设置填充颜色");
}

function clearColor(kind: "color" | "fill") {
  applyStylePatch(kind === "color" ? { color: "" } : { fill: "" }, kind === "color" ? "恢复默认字体色" : "清除填充颜色");
}

function clearFormat() {
  applyStylePatch(CLEAR_STYLE_PATCH, "清除格式");
}

/* ---------- 合并 / 行列 / 工作表 ---------- */

function doMergeToggle() {
  if (!editable.value || !sheet.value) return;
  const rect = selRect.value;
  if (!rect) return;
  let result: XlsxSheet | null = null;
  if (activeMerged.value) {
    const m = activeMerged.value;
    result = guarded(() => unmergeCells(props.path, activeIndex.value, m.r, m.c));
  } else {
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2) {
      showToast("请先选择要合并的单元格区域", "info", 1600);
      return;
    }
    if (freezeRows.value > 0 && rect.r1 < freezeRows.value && rect.r2 >= freezeRows.value) {
      showToast("冻结行与下方区域是分开渲染的，暂不支持跨冻结行合并", "info", 2400);
      return;
    }
    result = guarded(() => mergeCells(props.path, activeIndex.value, rect.r1, rect.c1, rect.r2, rect.c2));
  }
  if (result) applySessionResult(result);
}

const rowRangeForOp = computed(() => {
  const s = sheet.value;
  const rect = selRect.value;
  if (!s || !rect) return null;
  if (rect.r1 === 0 && rect.r2 === s.rowCount - 1 && s.rowCount > 1) {
    const r = selAnchor.value?.r ?? 0;
    return { r1: r, r2: r };
  }
  return { r1: rect.r1, r2: rect.r2 };
});

const colRangeForOp = computed(() => {
  const s = sheet.value;
  const rect = selRect.value;
  if (!s || !rect) return null;
  if (rect.c1 === 0 && rect.c2 === s.colCount - 1 && s.colCount > 1) {
    const c = selAnchor.value?.c ?? 0;
    return { c1: c, c2: c };
  }
  return { c1: rect.c1, c2: rect.c2 };
});

const rowOpCount = computed(() => {
  const r = rowRangeForOp.value;
  return r ? r.r2 - r.r1 + 1 : 0;
});

const colOpCount = computed(() => {
  const r = colRangeForOp.value;
  return r ? r.c2 - r.c1 + 1 : 0;
});

function finishMenuAction(fn: () => void) {
  openMenu.value = false;
  if (editing.value) commitEdit(null, false);
  fn();
}

function insertRowsAt(where: "above" | "below") {
  finishMenuAction(() => {
    const range = rowRangeForOp.value;
    if (!range || !sheet.value) return;
    const count = range.r2 - range.r1 + 1;
    const at = where === "above" ? range.r1 : range.r2 + 1;
    const result = guarded(() => insertRows(props.path, activeIndex.value, at, count));
    if (!result) return;
    const rect = selRect.value;
    applySessionResult(result);
    if (where === "above") {
      selAnchor.value = { r: at, c: rect?.c1 ?? 0 };
      selFocus.value = { r: at + count - 1, c: rect?.c2 ?? 0 };
    }
    clampSelection();
    ensureSelectionVisible();
  });
}

function deleteRowsAction() {
  finishMenuAction(() => {
    const range = rowRangeForOp.value;
    if (!range) return;
    const count = range.r2 - range.r1 + 1;
    const result = guarded(() => deleteRows(props.path, activeIndex.value, range.r1, count));
    if (!result) return;
    applySessionResult(result);
    clampSelection();
    ensureSelectionVisible();
  });
}

function insertColsAt(where: "left" | "right") {
  finishMenuAction(() => {
    const range = colRangeForOp.value;
    if (!range || !sheet.value) return;
    const count = range.c2 - range.c1 + 1;
    const at = where === "left" ? range.c1 : range.c2 + 1;
    const result = guarded(() => insertCols(props.path, activeIndex.value, at, count));
    if (!result) return;
    const rect = selRect.value;
    applySessionResult(result);
    if (where === "left") {
      selAnchor.value = { r: rect?.r1 ?? 0, c: at };
      selFocus.value = { r: rect?.r2 ?? 0, c: at + count - 1 };
    }
    clampSelection();
    ensureSelectionVisible();
  });
}

function deleteColsAction() {
  finishMenuAction(() => {
    const range = colRangeForOp.value;
    if (!range) return;
    const count = range.c2 - range.c1 + 1;
    const result = guarded(() => deleteCols(props.path, activeIndex.value, range.c1, count));
    if (!result) return;
    applySessionResult(result);
    clampSelection();
    ensureSelectionVisible();
  });
}

/* ---------- 撤销 / 重做 ---------- */

function afterHistory(entry: HistoryEntry | null) {
  if (!entry || !session) return;
  editing.value = null;
  info.value = cloneInfo(session.info);
  const maxIdx = Math.max(0, session.info.sheets.length - 1);
  const nextIdx = Math.min(Math.max(entry.sheetIndex, 0), maxIdx);
  activeIndex.value = nextIdx;
  if (session.loaded.has(nextIdx)) {
    const sh = session.sheets.get(nextIdx);
    if (sh) {
      sheet.value = cloneSheet(sh);
      clampSelection();
      syncDirty();
      updateStatus(false);
      void nextTick(() => {
        computeWindow();
        ensureSelectionVisible();
      });
      return;
    }
  }
  void fetchSheet(nextIdx);
  syncDirty();
}

function doUndo() {
  if (editing.value) commitEdit(null, false);
  if (!editable.value) return;
  afterHistory(undo(props.path));
}

function doRedo() {
  if (editing.value) commitEdit(null, false);
  if (!editable.value) return;
  afterHistory(redo(props.path));
}

/* ---------- 工作表标签 ---------- */

function nextSheetName(): string {
  const names = new Set((info.value?.sheets ?? []).map((s) => s.name));
  let n = 1;
  while (names.has(`Sheet${n}`)) n += 1;
  return `Sheet${n}`;
}

function enterRename(i: number) {
  if (!editable.value) return;
  renamingSheet.value = i;
  sheetNameDraft.value = info.value?.sheets[i]?.name ?? "";
  void nextTick(() => {
    const el = document.querySelector<HTMLInputElement>(".xv-sheet-rename-input");
    if (el) {
      el.focus();
      el.select();
    }
  });
}

function cancelRename() {
  renamingSheet.value = null;
  sheetNameDraft.value = "";
  focusGrid();
}

function commitRename(i: number) {
  if (renamingSheet.value !== i) return;
  const oldName = info.value?.sheets[i]?.name ?? "";
  const next = sheetNameDraft.value;
  renamingSheet.value = null;
  sheetNameDraft.value = "";
  if (next.trim() === oldName) {
    focusGrid();
    return;
  }
  const result = guarded(() => renameSheet(props.path, i, next));
  if (!result) {
    focusGrid();
    return;
  }
  if (session) info.value = cloneInfo(session.info);
  if (activeIndex.value === i) sheet.value = result;
  syncDirty();
  updateStatus(false);
  focusGrid();
}

function onAddSheet() {
  if (!editable.value || !session) return;
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  const res = guarded(() => addSheet(props.path, nextSheetName()));
  if (!res) return;
  info.value = cloneInfo(session.info);
  sheet.value = res.sheet;
  activeIndex.value = res.index;
  selAnchor.value = { r: 0, c: 0 };
  selFocus.value = { r: 0, c: 0 };
  syncDirty();
  updateStatus(false);
  winStart.value = 0;
  winEnd.value = 0;
  void nextTick(() => {
    if (gridWrap.value) {
      gridWrap.value.scrollTop = 0;
      gridWrap.value.scrollLeft = 0;
    }
    computeWindow();
    enterRename(res.index);
  });
}

function onDeleteSheet(i: number) {
  if (!editable.value || !session) return;
  if (editing.value) commitEdit(null, false);
  openMenu.value = false;
  const name = info.value?.sheets[i]?.name ?? "";
  if (!window.confirm(`确定删除工作表「${name}」吗？保存后将写入原文件（保存前可撤销）。`)) return;
  const currentActive = activeIndex.value;
  const res = guarded(() => deleteSheet(props.path, i));
  if (!res) return;
  info.value = cloneInfo(session.info);
  syncDirty();
  const nextActive =
    currentActive > i
      ? currentActive - 1
      : Math.min(currentActive, Math.max(0, session.info.sheets.length - 1));
  void fetchSheet(nextActive);
}

/* ---------- 生命周期 ---------- */

function onResize() {
  computeWindow();
}

watch(
  () => props.path,
  () => {
    activeIndex.value = 0;
    renamingSheet.value = null;
    openMenu.value = false;
    winStart.value = 0;
    winEnd.value = 0;
    void loadWorkbook();
  },
);

watch(
  () => state.xlsxEpoch,
  () => {
    if (state.activePath === props.path) void reloadAfterSave();
  },
);

watch(
  activeTab,
  (tab) => {
    if (tab && tab.path === props.path && tab.kind === "xlsx" && tab.dirty !== dirty.value) {
      dirty.value = tab.dirty;
      if (state.activePath === props.path) state.saveState = tab.dirty ? "dirty" : "saved";
    }
  },
);

watch(gridWrap, (el) => {
  resizeObs?.disconnect();
  resizeObs = null;
  if (el && "ResizeObserver" in window) {
    resizeObs = new ResizeObserver(() => computeWindow());
    resizeObs.observe(el);
  }
});

onMounted(() => {
  void loadWorkbook();
  window.addEventListener("resize", onResize);
  window.addEventListener("keydown", onWindowKeydownCapture, true);
  window.addEventListener("mousedown", onWindowMouseDown);
  window.addEventListener("mouseup", onWindowMouseUp);
});

onBeforeUnmount(() => {
  loadSeq += 1;
  window.removeEventListener("resize", onResize);
  window.removeEventListener("keydown", onWindowKeydownCapture, true);
  window.removeEventListener("mousedown", onWindowMouseDown);
  window.removeEventListener("mouseup", onWindowMouseUp);
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
  resizeObs?.disconnect();
  resizeObs = null;
  state.xlsx = null;
});
</script>

<template>
  <div class="xlsx-view" :class="{ 'xv-readonly': !editable }">
    <div class="md-toolbar xv-bar" role="toolbar" aria-label="表格工具栏">
      <div class="xv-bar-left">
        <span class="xv-file-chip"><Icon name="table" :size="15" /></span>
        <span class="xv-name" :title="fullName">{{ fullName }}</span>
        <span class="xv-badge" :class="{ ro: !editable, dirty: editable && dirty }">
          {{ !editable ? "只读 · 宏保护" : dirty ? "未保存" : "可编辑" }}
        </span>
        <span class="md-tb-divider" />
        <span class="xv-addr" :title="selRangeAddr ? `选区 ${selRangeAddr}` : '未选择单元格'">
          {{ selAddr || "—" }}
        </span>
        <span class="xv-fx">ƒx</span>
        <input
          ref="formulaInput"
          class="xv-formula-input"
          :value="editing ? draft : formulaText"
          :placeholder="editable ? '单击单元格查看内容或公式，点击此处编辑' : '单击单元格查看内容或公式'"
          :readonly="!editable || loadingSheet || !sheet"
          spellcheck="false"
          autocomplete="off"
          aria-label="公式栏"
          @input="onFormulaInput"
          @focus="onFormulaFocus"
          @keydown="onEditKeydown"
          @blur="onEditBlur('formula')"
        />
      </div>
      <div class="xv-bar-right">
        <button
          type="button"
          class="md-tb-item xv-tool xv-icononly"
          title="撤销 (Ctrl+Z)"
          aria-label="撤销"
          :disabled="!editable || !canUndoNow"
          @mousedown.prevent
          @click="doUndo"
        >
          <Icon name="undo" :size="14" />
        </button>
        <button
          type="button"
          class="md-tb-item xv-tool xv-icononly"
          title="重做 (Ctrl+Y)"
          aria-label="重做"
          :disabled="!editable || !canRedoNow"
          @mousedown.prevent
          @click="doRedo"
        >
          <Icon name="redo" :size="14" />
        </button>
        <button
          type="button"
          class="md-tb-item xv-tool xv-save-btn"
          :class="{ dirty: editable && dirty }"
          :title="editable ? '保存并写回原文件 (Ctrl+S)' : '只读工作簿，无法保存'"
          :disabled="!editable || loadingInfo || loadingSheet || state.saveState === 'saving'"
          @mousedown.prevent
          @click="saveNow"
        >
          <Icon name="save" :size="14" />
          <span>{{ editable ? saveLabel : "只读" }}</span>
        </button>
        <button
          type="button"
          class="md-tb-item xv-tool xv-icononly"
          title="重新读取工作簿"
          aria-label="重新加载"
          :disabled="loadingInfo || loadingSheet"
          @mousedown.prevent
          @click="reload"
        >
          <Icon name="refresh" :size="14" />
        </button>
        <button
          type="button"
          class="md-tb-item xv-tool xv-open-sys"
          title="用系统默认应用（Excel / WPS）打开"
          @mousedown.prevent
          @click="openInSystem"
        >
          <Icon name="external" :size="14" />
          <span>用系统应用打开</span>
        </button>
      </div>
    </div>

    <div class="xv-card">
      <!-- 格式工具栏：浮在网格卡片顶部 -->
      <div v-if="sheet" class="xv-fmtbar" role="toolbar" aria-label="格式工具栏">
        <div class="xv-fmt-group">
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.bold }"
            title="加粗 (Ctrl+B)"
            :disabled="!editable"
            @mousedown.prevent
            @click="toggleBool('bold')"
          >
            <Icon name="bold" :size="13" />
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.italic }"
            title="斜体 (Ctrl+I)"
            :disabled="!editable"
            @mousedown.prevent
            @click="toggleBool('italic')"
          >
            <Icon name="italic" :size="13" />
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.underline }"
            title="下划线 (Ctrl+U)"
            :disabled="!editable"
            @mousedown.prevent
            @click="toggleBool('underline')"
          >
            <span class="xv-u-ico">U</span>
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.strike }"
            title="删除线 (Ctrl+5)"
            :disabled="!editable"
            @mousedown.prevent
            @click="toggleBool('strike')"
          >
            <Icon name="strike" :size="13" />
          </button>
        </div>

        <span class="xv-fmt-sep" />

        <div class="xv-fmt-group">
          <select
            class="xv-fmt-select xv-size-select"
            title="字号"
            :value="activeStyle.size ?? 11"
            :disabled="!editable"
            @change="onSizeChange"
          >
            <option v-for="sz in sizeOptions" :key="sz" :value="sz">{{ sz }}</option>
          </select>
          <label class="xv-color-ctl" :class="{ on: !!activeStyle.color }" title="字体颜色">
            <span class="xv-color-a">A</span>
            <span class="xv-color-bar" :style="{ background: colorValue }" />
            <input
              class="xv-color-native"
              type="color"
              :value="colorValue"
              :disabled="!editable"
              aria-label="字体颜色"
              @change="onColorChange('color', $event)"
            />
          </label>
          <button
            v-if="activeStyle.color"
            type="button"
            class="xv-fmt-btn xv-mini"
            title="恢复默认字体色"
            :disabled="!editable"
            @mousedown.prevent
            @click="clearColor('color')"
          >
            ×
          </button>
          <label class="xv-color-ctl" :class="{ on: !!activeStyle.fill }" title="填充颜色">
            <span class="xv-color-fill-ico" :style="{ background: activeStyle.fill || 'transparent' }" />
            <input
              class="xv-color-native"
              type="color"
              :value="fillValue"
              :disabled="!editable"
              aria-label="填充颜色"
              @change="onColorChange('fill', $event)"
            />
          </label>
          <button
            v-if="activeStyle.fill"
            type="button"
            class="xv-fmt-btn xv-mini"
            title="清除填充颜色"
            :disabled="!editable"
            @mousedown.prevent
            @click="clearColor('fill')"
          >
            ×
          </button>
        </div>

        <span class="xv-fmt-sep" />

        <div class="xv-fmt-group">
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.align === 'left' }"
            title="左对齐"
            :disabled="!editable"
            @mousedown.prevent
            @click="setAlign('left')"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
              <path d="M4 6h16M4 12h10M4 18h16" />
            </svg>
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.align === 'center' }"
            title="居中对齐"
            :disabled="!editable"
            @mousedown.prevent
            @click="setAlign('center')"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
              <path d="M4 6h16M7 12h10M4 18h16" />
            </svg>
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.align === 'right' }"
            title="右对齐"
            :disabled="!editable"
            @mousedown.prevent
            @click="setAlign('right')"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
              <path d="M4 6h16M10 12h10M4 18h16" />
            </svg>
          </button>
          <button
            type="button"
            class="xv-fmt-btn"
            :class="{ on: activeStyle.wrap }"
            title="自动换行"
            :disabled="!editable"
            @mousedown.prevent
            @click="toggleBool('wrap')"
          >
            <span class="xv-wrap-ico">↵</span>
          </button>
        </div>

        <span class="xv-fmt-sep" />

        <div class="xv-fmt-group">
          <select
            class="xv-fmt-select xv-num-select"
            title="数字格式"
            :value="activeStyle.numFmt ?? ''"
            :disabled="!editable"
            @change="onNumFmtChange"
          >
            <option v-for="opt in numFmtOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </div>

        <span class="xv-fmt-sep" />

        <div class="xv-fmt-group">
          <button
            type="button"
            class="xv-fmt-btn xv-wide"
            :class="{ on: !!activeMerged }"
            :title="activeMerged ? '取消合并当前单元格' : '合并选中区域'"
            :disabled="!editable"
            @mousedown.prevent
            @click="doMergeToggle"
          >
            {{ activeMerged ? "取消合并" : "合并" }}
          </button>
        </div>

        <span class="xv-fmt-sep" />

        <div class="xv-fmt-group xv-menu-wrap">
          <button
            type="button"
            class="xv-fmt-btn xv-wide"
            title="插入或删除行列"
            :disabled="!editable || !sheet"
            @mousedown.stop.prevent
            @click.stop="openMenu = !openMenu"
          >
            <span>行列</span>
            <Icon name="chevron" :size="11" />
          </button>
          <div v-if="openMenu" class="xv-pop" role="menu" @mousedown.stop>
            <div class="xv-pop-title">行（{{ rowOpCount }}）</div>
            <button type="button" class="xv-pop-item" @click="insertRowsAt('above')">
              在上方插入{{ rowOpCount > 1 ? ` ${rowOpCount} 行` : "行" }}
            </button>
            <button type="button" class="xv-pop-item" @click="insertRowsAt('below')">
              在下方插入{{ rowOpCount > 1 ? ` ${rowOpCount} 行` : "行" }}
            </button>
            <button type="button" class="xv-pop-item danger" @click="deleteRowsAction">
              删除选中{{ rowOpCount > 1 ? ` ${rowOpCount} 行` : "行" }}
            </button>
            <div class="xv-pop-title">列（{{ colOpCount }}）</div>
            <button type="button" class="xv-pop-item" @click="insertColsAt('left')">
              在左侧插入{{ colOpCount > 1 ? ` ${colOpCount} 列` : "列" }}
            </button>
            <button type="button" class="xv-pop-item" @click="insertColsAt('right')">
              在右侧插入{{ colOpCount > 1 ? ` ${colOpCount} 列` : "列" }}
            </button>
            <button type="button" class="xv-pop-item danger" @click="deleteColsAction">
              删除选中{{ colOpCount > 1 ? ` ${colOpCount} 列` : "列" }}
            </button>
          </div>
        </div>

        <span class="xv-fmt-sep" />

        <button
          type="button"
          class="xv-fmt-btn xv-wide"
          title="清除选中区域全部格式"
          :disabled="!editable"
          @mousedown.prevent
          @click="clearFormat"
        >
          清除格式
        </button>
      </div>

      <!-- 整个工作簿加载失败 -->
      <div v-if="!info && error && !loadingInfo" class="xv-state">
        <div class="xv-state-ico"><Icon name="alert" :size="22" /></div>
        <div class="xv-state-title">无法打开这个工作簿</div>
        <div class="xv-state-msg">{{ error }}</div>
        <div class="xv-state-actions">
          <button type="button" class="xv-btn primary" @click="reload">重新加载</button>
          <button type="button" class="xv-btn" @click="openInSystem">用系统应用打开</button>
        </div>
      </div>

      <!-- 正在读取工作簿目录 -->
      <div v-else-if="!info" class="xv-state">
        <div class="xv-spinner" />
        <div class="xv-state-title">正在读取工作簿…</div>
        <div class="xv-state-msg">{{ fullName }}</div>
      </div>

      <template v-else>
        <div
          ref="gridWrap"
          class="xv-gridwrap"
          tabindex="0"
          role="grid"
          :aria-label="sheet ? `${sheet.name} 工作表` : '工作表'"
          @scroll.passive="onGridScroll"
          @keydown="onGridKey"
          @copy="onCopy"
          @cut="onCut"
          @paste="onPaste"
        >
          <table v-if="sheet" class="xv-table" :style="{ width: `${totalWidth}px` }">
            <colgroup>
              <col style="width: 42px" />
              <col v-for="c in colList" :key="c" :style="{ width: `${colWidths[c]}px` }" />
            </colgroup>
            <thead>
              <tr class="xv-header-row">
                <th
                  class="xv-corner"
                  title="全选工作表"
                  aria-label="全选工作表"
                  @mousedown="onCornerDown"
                />
                <th
                  v-for="c in colList"
                  :key="c"
                  class="xv-ch"
                  :data-col="c"
                  :class="{ active: colActive(c) }"
                  @mousedown="onColHeaderDown(c, $event)"
                >
                  {{ colName(c) }}
                </th>
              </tr>
            </thead>
            <tbody>
              <!-- 冻结行：常驻显示，滚动主区域时固定在列头下方 -->
              <tr
                v-for="r in frozenRowList"
                :key="`f-${r}`"
                class="xv-row xv-frozen-row"
                :style="{ height: `${rowH(r)}px` }"
              >
                <td
                  class="xv-rh"
                  :data-row="r"
                  :class="{ active: rowActive(r) }"
                  :style="{ top: `${frozenTop(r)}px` }"
                  @mousedown="onRowHeaderDown(r, $event)"
                >
                  {{ r + 1 }}
                </td>
                <template v-for="c in colList" :key="c">
                  <td
                    v-if="!isCovered(r, c)"
                    class="xv-td"
                    :data-r="r"
                    :data-c="c"
                    :class="[cellClass(r, c), { editing: isEditingCell(r, c) }]"
                    :style="cellStyle(r, c, true)"
                    :rowspan="spanOf(r, c).rowspan"
                    :colspan="spanOf(r, c).colspan"
                    @mousedown.stop="onCellMouseDown(r, c, $event)"
                    @mouseenter="onCellMouseEnter(r, c)"
                    @dblclick.stop="onCellDblClick(r, c, $event)"
                  >
                    <input
                      v-if="isEditingCell(r, c)"
                      class="xv-cell-input"
                      :value="draft"
                      spellcheck="false"
                      autocomplete="off"
                      @input="onCellInput"
                      @keydown.stop="onEditKeydown"
                      @blur="onEditBlur('cell')"
                    />
                    <span v-else class="xv-celltext">{{ cellText(r, c) }}</span>
                  </td>
                </template>
              </tr>

              <tr v-if="topPad > 0" class="xv-spacer" aria-hidden="true">
                <td :colspan="colCount + 1" :style="{ height: `${topPad}px` }" />
              </tr>

              <tr
                v-for="r in mainRows"
                :key="r"
                class="xv-row"
                :style="{ height: `${rowH(r)}px` }"
              >
                <td
                  class="xv-rh"
                  :data-row="r"
                  :class="{ active: rowActive(r) }"
                  @mousedown="onRowHeaderDown(r, $event)"
                >
                  {{ r + 1 }}
                </td>
                <template v-for="c in colList" :key="c">
                  <td
                    v-if="!isCovered(r, c)"
                    class="xv-td"
                    :data-r="r"
                    :data-c="c"
                    :class="[cellClass(r, c), { editing: isEditingCell(r, c) }]"
                    :style="cellStyle(r, c, false)"
                    :rowspan="spanOf(r, c).rowspan"
                    :colspan="spanOf(r, c).colspan"
                    @mousedown.stop="onCellMouseDown(r, c, $event)"
                    @mouseenter="onCellMouseEnter(r, c)"
                    @dblclick.stop="onCellDblClick(r, c, $event)"
                  >
                    <input
                      v-if="isEditingCell(r, c)"
                      class="xv-cell-input"
                      :value="draft"
                      spellcheck="false"
                      autocomplete="off"
                      @input="onCellInput"
                      @keydown.stop="onEditKeydown"
                      @blur="onEditBlur('cell')"
                    />
                    <span v-else class="xv-celltext">{{ cellText(r, c) }}</span>
                  </td>
                </template>
              </tr>

              <tr v-if="bottomPad > 0" class="xv-spacer" aria-hidden="true">
                <td :colspan="colCount + 1" :style="{ height: `${bottomPad}px` }" />
              </tr>
            </tbody>
          </table>

          <!-- 工作表解析失败 -->
          <div v-else-if="error" class="xv-state xv-state-inline">
            <div class="xv-state-ico"><Icon name="alert" :size="22" /></div>
            <div class="xv-state-title">无法打开这个工作表</div>
            <div class="xv-state-msg">{{ error }}</div>
            <div class="xv-state-actions">
              <button type="button" class="xv-btn primary" @click="reload">重新加载</button>
              <button type="button" class="xv-btn" @click="openInSystem">用系统应用打开</button>
            </div>
          </div>

          <!-- 正在解析当前工作表 -->
          <div v-else class="xv-state xv-state-inline">
            <div class="xv-spinner" />
            <div class="xv-state-title">正在读取工作表…</div>
            <div class="xv-state-msg">{{ info.sheets[activeIndex]?.name }}</div>
          </div>
        </div>

        <div class="xv-sheetbar">
          <div class="xv-sheets" role="tablist" aria-label="工作表">
            <template v-for="(s, i) in info.sheets" :key="i">
              <div
                v-if="renamingSheet === i"
                class="xv-sheet xv-sheet-editing on"
                role="tab"
                :aria-selected="true"
              >
                <span class="xv-sheet-dot" aria-hidden="true" />
                <input
                  class="xv-sheet-rename-input"
                  v-model="sheetNameDraft"
                  spellcheck="false"
                  autocomplete="off"
                  @mousedown.stop
                  @click.stop
                  @dblclick.stop
                  @keydown.stop="
                    $event.key === 'Enter'
                      ? commitRename(i)
                      : $event.key === 'Escape'
                        ? cancelRename()
                        : undefined
                  "
                  @blur="commitRename(i)"
                />
              </div>
              <button
                v-else
                type="button"
                role="tab"
                :aria-selected="i === activeIndex"
                :data-sheet="i"
                class="xv-sheet"
                :class="{ on: i === activeIndex }"
                :title="editable ? `切换到工作表：${s.name}（双击重命名）` : `切换到工作表：${s.name}`"
                @click="switchSheet(i)"
                @dblclick.stop="enterRename(i)"
              >
                <span class="xv-sheet-dot" aria-hidden="true" />
                <span class="xv-sheet-name">{{ s.name }}</span>
                <span
                  v-if="editable && info.sheets.length > 1"
                  class="xv-sheet-x"
                  role="button"
                  title="删除工作表"
                  @mousedown.stop
                  @click.stop="onDeleteSheet(i)"
                >
                  ×
                </span>
              </button>
            </template>
            <button
              v-if="editable"
              type="button"
              class="xv-sheet-add"
              title="新建工作表"
              aria-label="新建工作表"
              @mousedown.prevent
              @click="onAddSheet"
            >
              <Icon name="plus" :size="13" />
            </button>
          </div>
          <div class="xv-meta">
            <span v-if="sheet">{{ sheet.rowCount }} 行 × {{ sheet.colCount }} 列</span>
            <span
              v-if="sheet && sheet.truncated"
              class="xv-trunc"
              title="工作表超出编辑上限，仅展示前 2000 行 × 100 列"
            >
              已截断
            </span>
            <span
              v-if="sheet && sheet.freeze && sheet.freeze.rows > 0"
              class="xv-freeze-hint"
              :title="`已冻结顶部 ${sheet.freeze.rows} 行`"
            >
              冻结 {{ sheet.freeze.rows }} 行
            </span>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
