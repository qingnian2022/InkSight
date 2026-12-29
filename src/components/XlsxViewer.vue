<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  errorText,
  fileName,
  openExternal,
  xlsxInfo,
  xlsxSheet,
  type XlsxCell,
  type XlsxInfo,
  type XlsxMerge,
  type XlsxSheet,
} from "../api";
import { state } from "../store";
import { showToast } from "../ui/toast";
import Icon from "./Icon.vue";

const props = defineProps<{ path: string }>();

/* ---------- 工作簿缓存（同一会话内切换标签/工作表不重复解析） ---------- */

interface WorkbookCache {
  info: XlsxInfo;
  sheets: Map<number, XlsxSheet>;
}
const cache = new Map<string, WorkbookCache>();

/* ---------- 响应式状态 ---------- */

const info = ref<XlsxInfo | null>(null);
const sheet = ref<XlsxSheet | null>(null);
const activeIndex = ref(0);
const loadingInfo = ref(false);
const loadingSheet = ref(false);
const error = ref("");
const selected = ref<{ r: number; c: number } | null>(null);
const gridWrap = ref<HTMLElement | null>(null);
const winStart = ref(0);
const winEnd = ref(0);

let loadSeq = 0;
let scrollRaf = 0;
let resizeObs: ResizeObserver | null = null;

const HEADER_H = 28;
const OVERSCAN = 8;

const fullName = computed(() => info.value?.fileName ?? fileName(props.path));

/* ---------- 读取工作簿 / 工作表 ---------- */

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
  };
}

async function loadWorkbook(force = false) {
  const path = props.path;
  const seq = ++loadSeq;
  error.value = "";
  loadingInfo.value = true;
  loadingSheet.value = false;
  sheet.value = null;
  selected.value = null;
  if (force) cache.delete(path);
  const cached = cache.get(path);
  if (!cached) {
    info.value = null;
    updateStatus(true);
  }
  try {
    let entry = cached;
    if (!entry) {
      const inf = await xlsxInfo(path);
      entry = { info: inf, sheets: new Map() };
      cache.set(path, entry);
    }
    if (seq !== loadSeq || props.path !== path) return;
    info.value = entry.info;
    if (activeIndex.value >= entry.info.sheets.length) activeIndex.value = 0;
    loadingInfo.value = false;
    await fetchSheet(activeIndex.value, entry, seq);
  } catch (err) {
    if (seq !== loadSeq || props.path !== path) return;
    info.value = null;
    sheet.value = null;
    error.value = errorText(err);
    loadingInfo.value = false;
    loadingSheet.value = false;
    updateStatus(false);
  }
}

async function fetchSheet(index: number, entry?: WorkbookCache, seq?: number) {
  const path = props.path;
  const mySeq = seq ?? loadSeq;
  const cacheEntry = entry ?? cache.get(path);
  if (!cacheEntry) return;
  activeIndex.value = index;
  selected.value = null;
  error.value = "";
  sheet.value = null;
  loadingSheet.value = true;
  updateStatus(true);
  try {
    let sh = cacheEntry.sheets.get(index);
    if (!sh) {
      sh = await xlsxSheet(path, index);
      if (cache.get(path) === cacheEntry) cacheEntry.sheets.set(index, sh);
    }
    if (mySeq !== loadSeq || props.path !== path) return;
    sheet.value = sh;
    loadingSheet.value = false;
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

async function switchSheet(index: number) {
  if (!info.value) return;
  if (index === activeIndex.value && sheet.value) return;
  await fetchSheet(index);
}

async function reload() {
  cache.delete(props.path);
  activeIndex.value = 0;
  await loadWorkbook(true);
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
  // 只读预览：按单元格内容宽度做「只增不减」的轻量自适应，避免默认窄列把金额/表头截成省略号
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
      const fs = Math.max(10, Math.min(18, (cell.style?.size ?? 12) * 1.02));
      let textW = 0;
      for (const ch of text) {
        textW += ch.charCodeAt(0) > 0x2e7f ? fs : fs * 0.58;
      }
      if (cell.style?.bold) textW *= 1.06;
      const need = Math.min(220, Math.ceil(textW + 22));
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
  const m = new Map<number, XlsxRowLike>();
  if (sheet.value) for (const row of sheet.value.rows) m.set(row.r, row);
  return m;
});
type XlsxRowLike = XlsxSheet["rows"][number];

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
  // 冻结行会常驻 DOM，限制上限避免异常文件一次性渲染过多行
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
      // 冻结区的合并必须完整落在冻结行内，避免跨区 rowspan 与占位行冲突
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

function cellClass(r: number, c: number): Record<string, boolean> {
  const cell = cellAt(r, c);
  const st = cell?.style;
  const isSel = !!selected.value && selected.value.r === r && selected.value.c === c;
  const numeric = cell?.kind === "number" || cell?.kind === "date";
  return {
    sel: isSel,
    num: numeric && !st?.align,
    date: cell?.kind === "date",
    err: cell?.kind === "error",
    wrap: !!st?.wrap,
    merged: mergeInfo.value.active.has(cellKey(r, c)),
  };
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
  if (st.size) css.fontSize = `${Math.max(10, Math.min(18, st.size * 1.02))}px`;
  if (st.align) css.textAlign = st.align;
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

/* ---------- 选中 / 公式栏 ---------- */

const selCell = computed<XlsxCell | null>(() => {
  const sel = selected.value;
  if (!sel) return null;
  return cellAt(sel.r, sel.c);
});

const selAddr = computed(() =>
  selected.value ? `${colName(selected.value.c)}${selected.value.r + 1}` : "",
);

const formulaText = computed(() => {
  const cell = selCell.value;
  if (!cell) return "";
  return cell.formula ?? cell.text;
});

function mergeAnchor(r: number, c: number): { r: number; c: number } {
  const s = sheet.value;
  if (!s) return { r, c };
  for (const m of s.merges) {
    if (r >= m.r && r < m.r + m.rowspan && c >= m.c && c < m.c + m.colspan) {
      return { r: m.r, c: m.c };
    }
  }
  return { r, c };
}

function selectCell(r: number, c: number) {
  const a = mergeAnchor(r, c);
  selected.value = { r: a.r, c: a.c };
}

function ensureSelectedVisible() {
  const sel = selected.value;
  const s = sheet.value;
  const wrap = gridWrap.value;
  if (!sel || !s || !wrap) return;
  const f = freezeRows.value;
  if (sel.r >= f) {
    const p = prefix.value;
    const rowTop = p[sel.r] - p[f];
    const rowBottom = rowTop + rowH(sel.r);
    const viewH = Math.max(40, wrap.clientHeight - HEADER_H - f);
    if (rowTop < wrap.scrollTop) wrap.scrollTop = rowTop;
    else if (rowBottom > wrap.scrollTop + viewH) wrap.scrollTop = rowBottom - viewH;
  }
  const cp = colPrefix.value;
  const left = cp[sel.c] ?? 0;
  const right = left + (colWidths.value[sel.c] ?? 68);
  const viewW = Math.max(60, wrap.clientWidth - 42);
  if (left < wrap.scrollLeft) wrap.scrollLeft = left;
  else if (right > wrap.scrollLeft + viewW) wrap.scrollLeft = right - viewW;
}

function onGridKey(e: KeyboardEvent) {
  const s = sheet.value;
  if (!s) return;
  const keys = [
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
  ];
  if (!keys.includes(e.key)) return;
  e.preventDefault();
  if (!selected.value) {
    selected.value = { r: 0, c: 0 };
    return;
  }
  let { r, c } = selected.value;
  if (e.key === "ArrowUp") r = Math.max(0, r - 1);
  else if (e.key === "ArrowDown") r = Math.min(s.rowCount - 1, r + 1);
  else if (e.key === "ArrowLeft") c = Math.max(0, c - 1);
  else if (e.key === "ArrowRight") c = Math.min(s.colCount - 1, c + 1);
  else if (e.key === "Home") c = 0;
  else if (e.key === "End") c = s.colCount - 1;
  else if (e.key === "PageDown") r = Math.min(s.rowCount - 1, r + 15);
  else if (e.key === "PageUp") r = Math.max(0, r - 15);
  const a = mergeAnchor(r, c);
  selected.value = a;
  ensureSelectedVisible();
}

/* ---------- 生命周期 ---------- */

function onResize() {
  computeWindow();
}

onMounted(() => {
  void loadWorkbook();
  window.addEventListener("resize", onResize);
});

onBeforeUnmount(() => {
  loadSeq += 1;
  window.removeEventListener("resize", onResize);
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
  resizeObs?.disconnect();
  resizeObs = null;
  state.xlsx = null;
});

watch(
  () => props.path,
  () => {
    activeIndex.value = 0;
    selected.value = null;
    winStart.value = 0;
    winEnd.value = 0;
    void loadWorkbook();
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
</script>

<template>
  <div class="xlsx-view">
    <div class="md-toolbar xv-bar" role="toolbar" aria-label="表格工具栏">
      <div class="xv-bar-left">
        <span class="xv-file-chip"><Icon name="table" :size="15" /></span>
        <span class="xv-name" :title="fullName">{{ fullName }}</span>
        <span class="xv-badge">只读</span>
        <span class="md-tb-divider" />
        <span class="xv-addr" :title="selAddr ? `单元格 ${selAddr}` : '未选择单元格'">
          {{ selAddr || "—" }}
        </span>
        <span class="xv-fx">ƒx</span>
        <span class="xv-formula" :title="formulaText || undefined">
          {{ formulaText || "单击单元格查看内容或公式" }}
        </span>
      </div>
      <div class="xv-bar-right">
        <button
          type="button"
          class="md-tb-item xv-tool xv-icononly"
          title="重新读取工作簿"
          aria-label="重新加载"
          :disabled="loadingInfo || loadingSheet"
          @click="reload"
        >
          <Icon name="refresh" :size="14" />
        </button>
        <button
          type="button"
          class="md-tb-item xv-tool"
          title="用系统默认应用（Excel / WPS）打开"
          @click="openInSystem"
        >
          <Icon name="external" :size="14" />
          <span>用系统应用打开</span>
        </button>
      </div>
    </div>

    <div class="xv-card">
      <!-- 整个工作簿加载失败 -->
      <div v-if="!info && error && !loadingInfo" class="xv-state">
        <div class="xv-state-ico"><Icon name="alert" :size="22" /></div>
        <div class="xv-state-title">无法预览这个工作簿</div>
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
        >
          <table v-if="sheet" class="xv-table" :style="{ width: `${totalWidth}px` }">
            <colgroup>
              <col style="width: 42px" />
              <col v-for="c in colList" :key="c" :style="{ width: `${colWidths[c]}px` }" />
            </colgroup>
            <thead>
              <tr class="xv-header-row">
                <th class="xv-corner" aria-hidden="true" />
                <th
                  v-for="c in colList"
                  :key="c"
                  class="xv-ch"
                  :class="{ active: selected && selected.c === c }"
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
                  :class="{ active: selected && selected.r === r }"
                  :style="{ top: `${frozenTop(r)}px` }"
                >
                  {{ r + 1 }}
                </td>
                <template v-for="c in colList" :key="c">
                  <td
                    v-if="!isCovered(r, c)"
                    class="xv-td"
                    :class="cellClass(r, c)"
                    :style="cellStyle(r, c, true)"
                    :rowspan="spanOf(r, c).rowspan"
                    :colspan="spanOf(r, c).colspan"
                    @click="selectCell(r, c)"
                  >
                    <span class="xv-celltext">{{ cellText(r, c) }}</span>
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
                <td class="xv-rh" :class="{ active: selected && selected.r === r }">
                  {{ r + 1 }}
                </td>
                <template v-for="c in colList" :key="c">
                  <td
                    v-if="!isCovered(r, c)"
                    class="xv-td"
                    :class="cellClass(r, c)"
                    :style="cellStyle(r, c, false)"
                    :rowspan="spanOf(r, c).rowspan"
                    :colspan="spanOf(r, c).colspan"
                    @click="selectCell(r, c)"
                  >
                    <span class="xv-celltext">{{ cellText(r, c) }}</span>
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
            <div class="xv-state-title">无法预览这个工作表</div>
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
            <button
              v-for="(s, i) in info.sheets"
              :key="i"
              type="button"
              role="tab"
              :aria-selected="i === activeIndex"
              class="xv-sheet"
              :class="{ on: i === activeIndex }"
              :title="`切换到工作表：${s.name}`"
              @click="switchSheet(i)"
            >
              <span class="xv-sheet-dot" aria-hidden="true" />
              {{ s.name }}
            </button>
          </div>
          <div class="xv-meta">
            <span v-if="sheet">{{ sheet.rowCount }} 行 × {{ sheet.colCount }} 列</span>
            <span
              v-if="sheet && sheet.truncated"
              class="xv-trunc"
              title="工作表超出预览上限，仅展示前 2000 行 × 100 列"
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