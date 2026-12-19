<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { EditorView } from "@milkdown/prose/view";
import {
  autoFitTable,
  currentTableAlign,
  runTableCmd,
  setTableAlign,
  type TableAlign,
} from "../editor/tableCmds";
import { state } from "../store";
import { DOC_ENTERED_EVENT, DOC_SWITCH_EVENT, EDITOR_READY_EVENT } from "../ui/motion";
import { showToast } from "../ui/toast";
import Icon from "./Icon.vue";

/**
 * 表格交互层：
 * - 玻璃工具条悬在表格卡片上方右侧，独立一行，绝不遮挡表头
 * - 鼠标悬停表格或光标进入表格都会激活；离开 300ms 后整体隐藏
 * 命令走 prosemirror-tables / tableCmds。
 */
const props = defineProps<{ view: EditorView | null }>();

const show = ref(false);
const pos = ref({ top: 0, left: 0 });
/** 当前列的对齐方式（工具条高亮用） */
const align = ref<TableAlign | "">("");
/** 表格贴近可视区顶边、上方放不下工具条时先隐身（避免压住表头） */
const toolbarHidden = ref(false);
/** 工具条本体：用它实测宽度，横向夹取才不会越出编辑区 */
const toolbarEl = ref<HTMLElement | null>(null);
let toolbarHalf = 0;
let hideTimer: number | undefined;
let leaveTimer: number | undefined;
let refreshTimer: number | undefined;
let scrollEl: HTMLElement | null = null;
/** 鼠标悬停的表格块 */
let hoverBlock: HTMLElement | null = null;
/** 当前正在展示交互层的表格块（用来挂 tbl-on / tbl-foot-open 类） */
let activeBlock: HTMLElement | null = null;
/** 切换文档期间抑制交互层：旧的选区 / 悬停引用在淡出与重建期间仍可能触发更新 */
let switching = false;

type Area = { top: number; bottom: number; left: number; right: number };

/**
 * 富文本**真正可见**的区域：工具条与底部操作栏都是 fixed，必须夹在这里面。
 * 注意 `.milkdown` 顶部有一条 sticky 的编辑器工具栏（高约 42–44px），
 * 正文是从它下面穿过去的——直接拿 `.milkdown` 的 rect 会把浮层画到那条工具栏上。
 */
function editorArea(block: HTMLElement): Area {
  const scroller = block.closest<HTMLElement>(".milkdown");
  const rect = (scroller ?? document.documentElement).getBoundingClientRect();
  const bar =
    scroller?.querySelector<HTMLElement>(".milkdown-top-bar") ??
    block.closest(".rich-editor")?.querySelector<HTMLElement>(".milkdown-top-bar");
  // sticky 时 bar.bottom 贴住 rect.top + 高度；滚走时 bar.bottom 会小于 rect.top，
  // 用 max 兼容两种状态，都不需要写死 44。
  const top = bar
    ? Math.max(rect.top, Math.min(bar.getBoundingClientRect().bottom, rect.bottom))
    : rect.top;
  return { top, bottom: rect.bottom, left: rect.left, right: rect.right };
}

/** 表格是否还与可视区相交：整块滚出视野时不该留下悬空的工具条 */
function blockVisible(block: HTMLElement): boolean {
  const area = editorArea(block);
  const rect = block.getBoundingClientRect();
  return rect.bottom > area.top + 4 && rect.top < area.bottom - 4;
}

/** 光标所在表格块 */
function anchorBlock(): HTMLElement | null {
  const sel = window.getSelection();
  const node = sel?.anchorNode;
  if (!node) return null;
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  const block = el?.closest<HTMLElement>(".milkdown-table-block") ?? null;
  if (!block || !props.view?.dom.contains(block)) return null;
  return block;
}

function setActiveBlock(block: HTMLElement | null) {
  if (activeBlock === block) return;
  activeBlock?.classList.remove("tbl-on");
  activeBlock = block;
  activeBlock?.classList.add("tbl-on");
}

function hideLayer() {
  show.value = false;
  toolbarHidden.value = false;
  setActiveBlock(null);
}

function place(block: HTMLElement) {
  // 全部用视口坐标 + position: fixed，滚动 / 宿主换算都不会出错；
  // 但固定定位不受任何祖先 overflow 裁剪，所以坐标必须自己夹进富文本可视区。
  if (!blockVisible(block)) {
    hideLayer();
    return;
  }

  setActiveBlock(block);

  const area = editorArea(block);
  const blockRect = block.getBoundingClientRect();
  const toolbarH = 32;

  const clampY = (y: number, h: number) =>
    Math.min(Math.max(y, area.top + 6), Math.max(area.top + 6, area.bottom - h - 6));

  // 工具条：靠表格卡片右侧对齐，悬在卡片上沿外 8px（独立一行，不压表头）
  const measured = toolbarEl.value?.offsetWidth ?? 0;
  if (measured > 0) toolbarHalf = measured / 2;
  const half = toolbarHalf || 300;
  const rawCenter = blockRect.right - half;
  const minLeft = area.left + half + 4;
  const maxLeft = area.right - half - 4;
  const toolbarLeft =
    maxLeft > minLeft
      ? Math.min(Math.max(rawCenter, minLeft), maxLeft)
      : (area.left + area.right) / 2;
  const wantTop = blockRect.top - toolbarH - 8;
  const toolbarTop = clampY(wantTop, toolbarH);
  // 上方没位置（表格贴近可视区顶边）时隐藏工具条，避免压住表头
  toolbarHidden.value = toolbarTop > wantTop + 0.5;

  pos.value = { top: toolbarTop, left: toolbarLeft };

  align.value = currentTableAlign();
}

function update() {
  if (!props.view || switching) return;
  const selBlock = anchorBlock();
  if (hoverBlock && (!hoverBlock.isConnected || !props.view.dom.contains(hoverBlock))) {
    hoverBlock = null;
  }
  const block = selBlock ?? hoverBlock;
  if (block && blockVisible(block)) {
    window.clearTimeout(hideTimer);
    if (!show.value) {
      show.value = true;
      void nextTick(() => place(block));
    } else {
      place(block);
    }
    watchScroll(block);
  } else if (show.value) {
    window.clearTimeout(hideTimer);
    // 隐藏前再确认一次：合成事件/输入法可能触发中间态的 selectionchange
    hideTimer = window.setTimeout(() => {
      const s = anchorBlock();
      const h = hoverBlock && hoverBlock.isConnected ? hoverBlock : null;
      if (!s && !h) hideLayer();
    }, 300);
  }
}

/** 表格在滚动容器里，滚动时跟随移动 */
function watchScroll(block: HTMLElement) {
  const scroller = block.closest<HTMLElement>(".milkdown");
  if (scroller && scroller !== scrollEl) {
    scrollEl?.removeEventListener("scroll", onScroll);
    scrollEl = scroller;
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
  }
}

function onScroll() {
  if (!show.value || switching) return;
  const block = anchorBlock() ?? hoverBlock;
  if (block) place(block);
}

/** 开始切换文档：立即收起工具栏并清掉旧引用，直到新文档入场完成 */
function onDocSwitch() {
  switching = true;
  hoverBlock = null;
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  hideLayer();
}

/** 新文档开始入场：继续保持抑制，直到新编辑器挂载完成（editor-ready） */
function onDocEntered() {
  hoverBlock = null;
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  hideLayer();
}

/** 新编辑器已挂载完成：解除抑制，等新的悬停 / 选区再自然出现 */
function onEditorReady() {
  hoverBlock = null;
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  hideLayer();
  switching = false;
}

/** 鼠标悬停表格即激活交互层；移到工具条 / 底部操作栏上时保持显示 */
function onPointerOver(e: MouseEvent) {
  if (!props.view) return;
  const t = e.target as Element | null;
  if (!t || typeof t.closest !== "function") return;
  if (t.closest(".tbl-layer")) {
    window.clearTimeout(leaveTimer);
    return;
  }
  if (switching) return;
  const block = t.closest<HTMLElement>(".milkdown-table-block");
  if (block && props.view.dom.contains(block)) {
    window.clearTimeout(leaveTimer);
    const changed = hoverBlock !== block;
    hoverBlock = block;
    if (changed || !show.value) update();
    return;
  }
  if (hoverBlock) {
    window.clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => {
      hoverBlock = null;
      update();
    }, 260);
  }
}

function run(cmd: Parameters<typeof runTableCmd>[0]) {
  runTableCmd(cmd);
  requestAnimationFrame(update);
}

function applyAlign(next: TableAlign) {
  setTableAlign(next);
  requestAnimationFrame(update);
}

function fitColumns() {
  autoFitTable();
  requestAnimationFrame(update);
}

/** 把表格读成 GFM Markdown 文本 */
function tableToMarkdown(block: HTMLElement): string {
  const table = block.querySelector<HTMLTableElement>("table.children");
  if (!table) return "";
  const rows = Array.from(table.querySelectorAll("tr"));
  if (!rows.length) return "";
  const grid = rows.map((tr) =>
    Array.from(tr.children).map((cell) => {
      const el = cell as HTMLElement;
      const text = (el.innerText || el.textContent || "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return text.replace(/\|/g, "\\|");
    }),
  );
  const width = Math.max(...grid.map((r) => r.length));
  const norm = grid.map((r) => [...r, ...Array<string>(Math.max(0, width - r.length)).fill("")]);
  const aligns = Array.from(rows[0].children).map((cell) => {
    const a = (cell as HTMLElement).style.textAlign;
    return a === "center" ? ":---:" : a === "right" ? "---:" : "---";
  });
  while (aligns.length < width) aligns.push("---");
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const out = [line(norm[0]), line(aligns)];
  for (let i = 1; i < norm.length; i += 1) out.push(line(norm[i]));
  return out.join("\n");
}

async function copyMarkdown() {
  const block = activeBlock ?? anchorBlock();
  if (!block) return;
  const md = tableToMarkdown(block);
  if (!md) return;
  try {
    await navigator.clipboard.writeText(md);
    showToast("已复制表格 Markdown");
  } catch {
    showToast("复制失败：剪贴板不可用", "error");
  }
}

onMounted(() => {
  document.addEventListener("selectionchange", update);
  document.addEventListener("mouseover", onPointerOver);
  window.addEventListener("resize", update);
  window.addEventListener(DOC_SWITCH_EVENT, onDocSwitch);
  window.addEventListener(DOC_ENTERED_EVENT, onDocEntered);
  window.addEventListener(EDITOR_READY_EVENT, onEditorReady);
  // PM 更新文档会重建节点、重映射选区，selectionchange 可能给出中间态；
  // 低频轮询让显示状态自愈（只读 selection，成本可忽略）
  refreshTimer = window.setInterval(update, 400);
});

// 兜底：不经 playDocLeave 的 activePath 变化（如直接打开文件）也先收起浮层
watch(
  () => state.activePath,
  () => {
    if (switching) return;
    switching = true;
    hoverBlock = null;
    window.clearTimeout(hideTimer);
    window.clearTimeout(leaveTimer);
    hideLayer();
  },
);

onBeforeUnmount(() => {
  document.removeEventListener("selectionchange", update);
  document.removeEventListener("mouseover", onPointerOver);
  window.removeEventListener("resize", update);
  window.removeEventListener(DOC_SWITCH_EVENT, onDocSwitch);
  window.removeEventListener(DOC_ENTERED_EVENT, onDocEntered);
  window.removeEventListener(EDITOR_READY_EVENT, onEditorReady);
  scrollEl?.removeEventListener("scroll", onScroll);
  window.clearInterval(refreshTimer);
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  setActiveBlock(null);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="show && view" class="tbl-layer">
    <div
      ref="toolbarEl"
      class="tbl-toolbar"
      :class="{ 'is-hidden': toolbarHidden }"
      role="toolbar"
      aria-label="表格工具"
      :style="{ top: `${pos.top}px`, left: `${pos.left}px` }"
    >
      <button class="tbl-btn" title="在上方插入行" @mousedown.prevent @click="run('rowBefore')">
        <Icon name="plus" :size="13" />上行
      </button>
      <button class="tbl-btn" title="在下方插入行" @mousedown.prevent @click="run('rowAfter')">
        <Icon name="plus" :size="13" />下行
      </button>
      <span class="tbl-sep" />
      <button class="tbl-btn" title="在左侧插入列" @mousedown.prevent @click="run('colBefore')">
        <Icon name="plus" :size="13" />左列
      </button>
      <button class="tbl-btn" title="在右侧插入列" @mousedown.prevent @click="run('colAfter')">
        <Icon name="plus" :size="13" />右列
      </button>
      <span class="tbl-sep" />
      <button class="tbl-btn danger" title="删除当前行" @mousedown.prevent @click="run('delRow')">
        删行
      </button>
      <button class="tbl-btn danger" title="删除当前列" @mousedown.prevent @click="run('delCol')">
        删列
      </button>
      <span class="tbl-sep" />
      <button
        class="tbl-btn"
        :class="{ active: align === 'left' }"
        title="当前列左对齐（保存为 :---）"
        @mousedown.prevent
        @click="applyAlign('left')"
      >
        左
      </button>
      <button
        class="tbl-btn"
        :class="{ active: align === 'center' }"
        title="当前列居中（保存为 :---:）"
        @mousedown.prevent
        @click="applyAlign('center')"
      >
        中
      </button>
      <button
        class="tbl-btn"
        :class="{ active: align === 'right' }"
        title="当前列右对齐（保存为 ---:）"
        @mousedown.prevent
        @click="applyAlign('right')"
      >
        右
      </button>
      <span class="tbl-sep" />
      <button class="tbl-btn" title="列宽自适应内容" @mousedown.prevent @click="fitColumns">
        <Icon name="refresh" :size="12" />自适应
      </button>
      <span class="tbl-sep" />
      <button class="tbl-btn" title="复制为 Markdown" @mousedown.prevent @click="copyMarkdown">
        复制 MD
      </button>
      <span class="tbl-sep" />
      <button class="tbl-btn danger" title="删除整个表格" @mousedown.prevent @click="run('delTable')">
        <Icon name="close" :size="12" />表格
      </button>
    </div>
    </div>
  </Teleport>
</template>