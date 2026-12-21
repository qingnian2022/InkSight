<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { Crepe } from "@milkdown/crepe";
import { editorViewCtx } from "@milkdown/core";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { EditorView } from "@milkdown/prose/view";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
import { codeTheme } from "../editor/code-theme";
import { markviewCodePlugin, onMarkviewCodeCopied } from "../editor/markview-code";
import { ICON_CHEVRON_DOWN, ICON_CLOSE, ICON_COPY, ICON_SEARCH } from "../editor/code-icons";
import { calloutPlugin, insertCallout, type CalloutType } from "../editor/callouts";
import { headingFoldPlugin, toggleFoldAtCursor } from "../editor/heading-fold";
import { foldBlockPlugin, insertFoldBlock } from "../editor/fold-block";
import { remarkSplitCallout } from "../editor/remark-split-callout";
import { remarkFlattenQuote } from "../editor/remark-flatten-quote";
import { deleteQuoteBlockAtEdge } from "../editor/block-delete";
import { toggleList } from "../editor/list-commands";
import { attachToolbarTips } from "../editor/toolbar-tips";
import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import { attachOverlayScrollbar } from "../editor/overlay-scrollbar";
import { attachMacCaret } from "../editor/macCaret";
import { noNestedQuote } from "../editor/quote-normalize";
import { listNormalizePlugin } from "../editor/list-normalize";
import { buildColorTopBarItems, closeColorPalette } from "../editor/color-commands";
import { coloredTextCleanup, coloredTextSchema, mergeInlineColorHtml } from "../editor/inline-html";
import { normalizeEmphasis } from "../editor/normalize-emphasis";
import { ANY_MARKER_RE } from "../editor/markers";
import { tableSchemaOverride } from "../editor/table-schema";
import { attachToolbarOverflow } from "../editor/toolbarOverflow";
import { setPmCtx } from "../editor/pmCtxRef";
import { setPmView } from "../editor/pmViewRef";
import { activeTab, finishTabReload, isUntitledPath, markDirty, state } from "../store";
import { openImageLightbox } from "../ui/imageLightbox";
import ColorPalette from "./ColorPalette.vue";
import TableToolbar from "./TableToolbar.vue";
import EditorChrome from "./EditorChrome.vue";

/**
 * 拖拽 / 粘贴图片：落盘进知识库。默认实现会把 blob: 写进 Markdown，
 * 重启和换机器都会失效。
 */
/** 小于这个体积的图片直接内嵌成 data URL：字节就在 .md 里，跟着 git 走到哪都能显示 */
const INLINE_IMAGE_MAX = 512 * 1024;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadImage(file: File): Promise<string> {
  // 截图、示意图这类小图内嵌，彻底摆脱「assets 目录没同步过来」的问题
  if (file.size <= INLINE_IMAGE_MAX) {
    return readAsDataUrl(file);
  }
  const root = state.root;
  const docPath = state.activePath;
  if (!root || !docPath || isUntitledPath(docPath)) {
    return URL.createObjectURL(file);
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  return invoke<string>("asset_import_bytes", {
    vault: root,
    docPath,
    fileName: file.name || "image.png",
    bytes,
  });
}

/**
 * 把文档里的图片地址转成 webview 可加载的 asset:// 地址。
 * - http(s) / data / blob：原样返回
 * - 绝对路径（盘符 / 根开头）：直接转
 * - 相对路径（assets/xxx、../img/a.png）：以当前文档所在目录为基准解析
 *   （Markdown 相对路径以文档文件为基准，不是知识库根）
 */
function resolveImageUrl(url: string): string {
  if (!url || /^(https?|data|blob):/i.test(url)) return url;
  const tab = activeTab.value;
  if (!tab || isUntitledPath(tab.path)) return url;

  let abs = url;
  if (!/^[a-zA-Z]:[\\/]/.test(url) && !url.startsWith("/") && !url.startsWith("\\")) {
    const parts = tab.path.split(/[\\/]/);
    parts.pop(); // 去掉文件名，得到文档所在目录
    for (const seg of url.split(/[\\/]/)) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    abs = parts.join("\\");
  }
  return convertFileSrc(abs);
}

/**
 * 语雀式块级编辑：Milkdown Crepe。
 * - 顶部固定工具栏（TopBar）；选中文字的气泡工具栏（Toolbar）已关闭
 * - 块左侧拖拽手柄 + 「/」唤起插入菜单（BlockEdit）
 * - 存储仍是 Markdown 文本：进 Markdown、出 Markdown，store 不用改
 *
 * 与源码模式的差别只在渲染层，而保存时会被序列化器重排，所以两种模式
 * 可以在同一篇文档上来回切，但不要指望 rich 模式保持字节原样。
 */

const host = ref<HTMLElement | null>(null);
const pmView = shallowRef<EditorView | null>(null);
// Crepe 顶栏节点：挂载后把列宽 / 大纲按钮 Teleport 进去，和格式工具处在同一行
const topBarEl = shallowRef<HTMLElement | null>(null);
let crepe: Crepe | null = null;
let boundPath = "";
let seq = 0;
// 只有真的动过键盘才写回，避免「切进来看看」就把全文重排一遍
let edited = false;
let detachOverflow: (() => void) | null = null;
let detachKeyGuard: (() => void) | null = null;
let detachTableBreak: (() => void) | null = null;
let detachQuoteCopy: (() => void) | null = null;
let detachScrollbar: (() => void) | null = null;
let detachCaret: (() => void) | null = null;
let detachTips: (() => void) | null = null;

/**
 * 删除键兜底：提示块 / 折叠块里只剩隐藏标记时，Backspace/Delete 直接删整块。
 * 用 DOM 捕获阶段监听，绕开 Crepe 内置 keymap 抢先处理的问题。
 */
function attachDeleteGuard(view: EditorView) {
  detachKeyGuard?.();
  const handler = (event: KeyboardEvent) => {
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    const done = deleteQuoteBlockAtEdge(view.state, (tr) => view.dispatch(tr as never), event.key);
    if (!done) return;
    event.preventDefault();
    event.stopPropagation();
  };
  view.dom.addEventListener("keydown", handler, true);
  detachKeyGuard = () => view.dom.removeEventListener("keydown", handler, true);
}

/** 光标是否在表格单元格内（PM 结构判断，比 DOM 选区可靠） */
function selectionInTableCell(view: EditorView) {
  const $from = view.state.selection.$from;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const role = ($from.node(depth).type.spec as { tableRole?: string }).tableRole;
    if (role === "cell" || role === "header") return true;
  }
  return false;
}

/**
 * 表格单元格内换行：Milkdown 的 Shift+Enter 插入 hardbreak，
 * 但 GFM 表格序列化会把 hardbreak 写成一个空格，重开文档换行就没了。
 * 改成插入 <br> html atom——它在表格单元格里能正确往返 Markdown。
 * 捕获阶段拦截，避免 Crepe 内置 keymap 先插入 hardbreak。
 */
function attachTableBreakGuard(view: EditorView) {
  detachTableBreak?.();
  const handler = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.shiftKey || event.altKey)) return;
    if (event.defaultPrevented || !view.editable) return;
    if (!selectionInTableCell(view)) return;
    const { state } = view;
    const htmlType = state.schema.nodes.html;
    if (!htmlType) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const tr = state.tr
      .replaceSelectionWith(htmlType.create({ value: "<br>" }))
      .scrollIntoView();
    view.dispatch(tr);
  };
  view.dom.addEventListener("keydown", handler, true);
  detachTableBreak = () => view.dom.removeEventListener("keydown", handler, true);
}

const QUOTE_MARKER_RE = new RegExp(ANY_MARKER_RE.source, "gi");

function escapeHtml(text: string) {
  return text.replace(/[&<>]/g, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;",
  );
}

/** 选区是否碰到引用块（整块选中或只在块内选一段文字都算） */
function selectionInQuote(view: EditorView) {
  const { from, to, empty } = view.state.selection;
  if (empty) return false;
  let hit = false;
  view.state.doc.nodesBetween(from, to, (node) => {
    if (node.type.name === "blockquote") hit = true;
  });
  return hit;
}

/**
 * 引用组件复制：Milkdown 的 clipboard 插件会把非纯文本选区重新序列化成
 * Markdown，于是每行都带上 "> "。这里在引用内直接写纯文本，粘贴只得到内容。
 */
function attachQuoteCopyGuard(view: EditorView) {
  detachQuoteCopy?.();
  const handler = (event: ClipboardEvent) => {
    if (!event.clipboardData || !selectionInQuote(view)) return;
    const { from, to } = view.state.selection;
    const text = view.state.doc
      .textBetween(from, to, "\n", "\n")
      .replace(QUOTE_MARKER_RE, "")
      .replace(/^[/\s]+/, "")
      .trim();
    if (!text) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.clipboardData.setData("text/plain", text);
    event.clipboardData.setData(
      "text/html",
      `<meta charset="utf-8">${escapeHtml(text).replace(/\n/g, "<br>")}`,
    );
  };
  view.dom.addEventListener("copy", handler, true);
  detachQuoteCopy = () => view.dom.removeEventListener("copy", handler, true);
}

/** 点击正文图片 → 语雀式暗色放大预览 */
function onHostClick(e: MouseEvent) {
  const el = e.target as HTMLElement | null;
  const img = el?.closest?.("img") as HTMLImageElement | null;
  if (!img || !host.value?.contains(img)) return;
  e.preventDefault();
  openImageLightbox(img.currentSrc || img.src, img.alt || "");
}

/* ---------- 表格：Tab / Shift+Tab 在单元格间跳 ---------- */

/** 光标所在的表格单元格（不在表格里返回 null） */
function cellFromSelection(): HTMLElement | null {
  const sel = window.getSelection();
  const node = sel?.anchorNode;
  if (!node) return null;
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const cell = el?.closest?.("td, th") ?? null;
  return cell && pmView.value?.dom.contains(cell) ? (cell as HTMLElement) : null;
}

/** 相邻单元格：先横向，末尾转到下一行行首（反向同理） */
function siblingCell(cell: HTMLElement, dir: 1 | -1): HTMLElement | null {
  const row = cell.parentElement;
  if (!row) return null;
  const cells = Array.from(row.children) as HTMLElement[];
  const i = cells.indexOf(cell);
  if (i < 0) return null;
  const next = cells[i + dir];
  if (next) return next;
  const nextRow = (dir > 0 ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null;
  if (!nextRow) return null;
  const line = Array.from(nextRow.children) as HTMLElement[];
  return dir > 0 ? line[0] ?? null : line[line.length - 1] ?? null;
}

/* ---------- 表格：单击单元格直接进文字末尾 ---------- */

/**
 * Crepe 的表格 node view 在 pointerdown 里把被点的单元格做成 NodeSelection（整格选中），
 * 所以第一次点击不能直接打字，要再点一次。这里把它降级成格内文字末尾的光标。
 * 只处理「单击产生的 NodeSelection」，拖选 / 双击 / 多格选区一概不动。
 */
function onCellMouseUp(e: MouseEvent) {
  const view = pmView.value;
  if (!view || !view.editable) return;
  if (!(view.state.selection instanceof NodeSelection)) return;
  const el = e.target as HTMLElement | null;
  const cell = el?.closest?.("td, th") as HTMLElement | null;
  if (!cell || !view.dom.contains(cell)) return;
  try {
    const pos = view.posAtDOM(cell, cell.childNodes.length);
    const $pos = view.state.doc.resolve(Math.min(pos, view.state.doc.content.size));
    // bias -1：从单元格末尾往回找最近的文字位置
    view.dispatch(view.state.tr.setSelection(TextSelection.near($pos, -1)));
  } catch {
    /* 单元格刚重建时偶发取不到位置，保持原样即可 */
  }
}

function onEditorKeydown(e: KeyboardEvent) {
  if (e.key !== "Tab" || e.defaultPrevented) return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const view = pmView.value;
  if (!view) return;
  const cell = cellFromSelection();
  if (!cell) return;
  const target = siblingCell(cell, e.shiftKey ? -1 : 1);
  // 末尾单元格不拦截：交给默认行为，避免把焦点困在表格里
  if (!target) return;
  e.preventDefault();
  try {
    const pos = view.posAtDOM(target, 0);
    const $pos = view.state.doc.resolve(Math.min(pos, view.state.doc.content.size));
    view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)));
  } catch {
    /* 单元格刚被重建时偶发取不到位置，忽略即可，下一次 Tab 会正常 */
  }
  view.focus();
}

async function teardown() {
  detachOverflow?.();
  detachOverflow = null;
  detachKeyGuard?.();
  detachKeyGuard = null;
  detachTableBreak?.();
  detachTableBreak = null;
  detachQuoteCopy?.();
  detachQuoteCopy = null;
  detachScrollbar?.();
  detachScrollbar = null;
  detachCaret?.();
  detachCaret = null;
  detachTips?.();
  detachTips = null;
  topBarEl.value = null;
  if (!crepe) return;
  const old = crepe;
  const path = boundPath;
  const touched = edited;
  crepe = null;
  boundPath = "";
  edited = false;

  try {
    if (touched && path && state.tabs.some((t) => t.path === path)) {
      markDirty(path, old.getMarkdown());
    }
  } catch {
    /* 尚未 create 完成时不要读内容 */
  }

  await old.destroy();
}

/** 清掉斜杠菜单残留的「/xxx」查询文字（Crepe 选完菜单不会自动删） */
function clearSlashQuery(view: EditorView) {
  const { state } = view;
  const { $from, from } = state.selection;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
  const hit = /[/／][^\s/／]*$/.exec(before);
  if (!hit) return;
  view.dispatch(state.tr.delete(from - hit[0].length, from));
}

/* ---------- 行内勾选：纯文本字符，可在任意行内位置使用 ---------- */

const CHECK_OFF = "☐";
const CHECK_ON = "☑";

/** 在光标处插入一个勾选字符（列表项、引用、段落里都能用） */
function slashInlineCheck(ctx: any) {
  try {
    const view = ctx.get(editorViewCtx) as EditorView;
    window.setTimeout(() => {
      try {
        clearSlashQuery(view);
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.insertText(CHECK_OFF + " ", from, to));
        view.focus();
      } catch {
        /* 忽略 */
      }
    }, 0);
  } catch {
    /* 忽略 */
  }
}

/** 点中 ☐/☑ 本身才切换，其余位置的点击不受影响 */
function onCheckClick(view: EditorView, event: MouseEvent) {
  const info = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!info) return;
  let $pos;
  try {
    $pos = view.state.doc.resolve(info.pos);
  } catch {
    return;
  }
  const parent = $pos.parent;
  if (!parent.isTextblock) return;
  const text = parent.textContent;
  const offset = $pos.parentOffset;
  const at = (index: number) =>
    index >= 0 && index < text.length && (text[index] === CHECK_OFF || text[index] === CHECK_ON);
  const index = at(offset) ? offset : at(offset - 1) ? offset - 1 : -1;
  if (index < 0) return;

  event.preventDefault();
  event.stopPropagation();
  const start = $pos.start() + index;
  const next = text[index] === CHECK_ON ? CHECK_OFF : CHECK_ON;
  view.dispatch(view.state.tr.insertText(next, start, start + 1));
}

/** 斜杠菜单：插入提示块（延后一帧，等 Crepe 自己的菜单清理完成） */
function slashCallout(ctx: any, type: CalloutType) {  try {
    const view = ctx.get(editorViewCtx) as EditorView;
    window.setTimeout(() => {
      try {
        clearSlashQuery(view);
        if (insertCallout(view as any, type)) view.focus();
      } catch {
        /* 忽略 */
      }
    }, 0);
  } catch {
    /* 上下文未就绪时忽略 */
  }
}

/** 斜杠菜单：折叠 / 展开当前标题 */
function slashFold(ctx: any) {
  try {
    const view = ctx.get(editorViewCtx) as EditorView;
    window.setTimeout(() => {
      try {
        clearSlashQuery(view);
        toggleFoldAtCursor(view as any);
      } catch {
        /* 忽略 */
      }
    }, 0);
  } catch {
    /* 同上 */
  }
}

/** 斜杠菜单：插入折叠块 */
function slashFoldBlock(ctx: any) {
  try {
    const view = ctx.get(editorViewCtx) as EditorView;
    window.setTimeout(() => {
      try {
        clearSlashQuery(view);
        if (insertFoldBlock(view as any)) view.focus();
      } catch {
        /* 忽略 */
      }
    }, 0);
  } catch {
    /* 同上 */
  }
}

/** 就地重载时用来还原阅读位置与光标 */
let snapshot: { scrollTop: number; pos: number } | null = null;
/** 还原滚动位置时盖一层，避免先显示文档顶部再跳下去 */
const scrollMask = ref(false);

function scrollerOf(view: EditorView): HTMLElement | null {
  let el: HTMLElement | null = view.dom as HTMLElement;
  while (el) {
    const cs = getComputedStyle(el);
    if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) return el;
    el = el.parentElement;
  }
  return null;
}

function captureView() {
  const view = pmView.value;
  if (!view) return;
  snapshot = {
    scrollTop: scrollerOf(view)?.scrollTop ?? 0,
    pos: view.state.selection.from,
  };
}

function restoreView(view: EditorView) {
  if (!snapshot) return;
  const { scrollTop, pos } = snapshot;
  snapshot = null;
  const scroller = scrollerOf(view);
  if (scroller) scroller.scrollTop = scrollTop;
  const safe = Math.min(Math.max(pos, 1), view.state.doc.content.size);
  try {
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(safe))));
    view.focus();
  } catch {
    /* 内容变短时忽略 */
  }
  if (scroller) scroller.scrollTop = scrollTop;
}

async function mount() {
  const mine = ++seq;
  const isReload = !!boundPath && state.tabReloading?.path === boundPath;
  if (isReload) captureView();
  await teardown();
  if (mine !== seq) return;

  await nextTick();
  const tab = activeTab.value;
  if (!host.value || !tab || !state.activePath) {
    setPmView(null);
    setPmCtx(null);
    pmView.value = null;
    return;
  }

  const path = tab.path;
  const instance = new Crepe({
    root: host.value,
    defaultValue: tab.content,
    featureConfigs: {
      [Crepe.Feature.TopBar]: {
        headingOptions: [
          { label: "正文", level: null },
          { label: "标题 1", level: 1 },
          { label: "标题 2", level: 2 },
          { label: "标题 3", level: 3 },
          { label: "标题 4", level: 4 },
          { label: "标题 5", level: 5 },
          { label: "标题 6", level: 6 },
        ],
          // 「文字颜色」按钮（语雀式：A 直接染色 + ▾ 弹色板，自制弹层）
          // 语雀式布局：重排默认分组——
          //   标题下拉 | 加粗 斜体 删除线 A ▾ | 列表×3 | 链接 图片 表格 | 行内代码 代码块 公式 | 引用 分割线
          buildTopBar: (builder) => {
            const formatting = builder.getGroup("formatting").group;
            // 行内代码从文本样式组挪到代码块一组（语雀把代码类收在块级区域）
            const codeIndex = formatting.items.findIndex((item) => item.key === "code");
            if (codeIndex >= 0) {
              const codeItem = formatting.items.splice(codeIndex, 1)[0];
              builder.getGroup("block").group.items.unshift(codeItem);
            }
            // 颜色双按钮放文本样式组末尾（加粗 / 斜体 / 删除线之后，语雀同款位置）
            formatting.items.push(...buildColorTopBarItems());

            // 列表按钮：直接改写内置项的 onRun，实现「再点取消 / 互相转换」
            // （不能改 items 数组：渲染器持有原引用，重新 addItem 会留下重复按钮）
            const listItems = builder.getGroup("list").group.items;
            const bulletItem = listItems.find((i) => i.key === "bullet-list");
            const orderedItem = listItems.find((i) => i.key === "ordered-list");
            if (bulletItem) {
              bulletItem.onRun = (ctx) => {
                toggleList(ctx, "bullet");
              };
            }
            if (orderedItem) {
              orderedItem.onRun = (ctx) => {
                toggleList(ctx, "ordered");
              };
            }
          },
      },
      // 「/」插入菜单的中文文案（图标沿用默认）
      [Crepe.Feature.BlockEdit]: {
        textGroup: {
          label: "文本",
          text: { label: "正文" },
          h1: { label: "标题 1" },
          h2: { label: "标题 2" },
          h3: { label: "标题 3" },
          h4: { label: "标题 4" },
          h5: { label: "标题 5" },
          h6: { label: "标题 6" },
          quote: { label: "引用" },
          divider: { label: "分割线" },
        },
        listGroup: {
          label: "列表",
          bulletList: { label: "无序列表" },
          orderedList: { label: "有序列表" },
          taskList: { label: "任务列表" },
        },
        advancedGroup: {
          label: "插入",
          image: { label: "图片" },
          codeBlock: { label: "代码块" },
          table: { label: "表格" },
          math: { label: "公式" },
        },
        // 「/」菜单：列表项同样换成支持取消/转换的实现，再追加「语雀块」分组
        buildMenu: (builder) => {
          const slashLists = builder.getGroup("list").group.items;
          slashLists.forEach((item) => {
            if (item.key === "bullet-list") item.onRun = (ctx) => { toggleList(ctx, "bullet"); };
            if (item.key === "ordered-list") item.onRun = (ctx) => { toggleList(ctx, "ordered"); };
          });

          const group = builder.addGroup("yz-block", "语雀块");
          const items: { key: string; type: CalloutType; label: string }[] = [
            { key: "callout-note", type: "note", label: "提示块 · 说明" },
            { key: "callout-tip", type: "tip", label: "提示块 · 提示" },
            { key: "callout-important", type: "important", label: "提示块 · 重要" },
            { key: "callout-warning", type: "warning", label: "提示块 · 注意" },
            { key: "callout-caution", type: "caution", label: "提示块 · 警告" },
          ];
          items.forEach((item) => {
            group.addItem(item.key, {
              label: item.label,
              icon: "",
              onRun: (ctx) => slashCallout(ctx, item.type),
            });
          });
          group.addItem("fold-heading", {
            label: "折叠标题",
            icon: "",
            onRun: (ctx) => slashFold(ctx),
          });
          group.addItem("fold-block", {
            label: "折叠块",
            icon: "",
            onRun: (ctx) => slashFoldBlock(ctx),
          });
          group.addItem("inline-check", {
            label: "行内勾选 ☐",
            icon: "",
            onRun: (ctx) => slashInlineCheck(ctx),
          });
        },
      },
      [Crepe.Feature.Placeholder]: {
        text: "开始写作，输入 / 唤起插入菜单",
        mode: "block",
      },
      [Crepe.Feature.ImageBlock]: {
        inlineUploadButton: "上传",
        inlineConfirmButton: "确定",
        inlineUploadPlaceholderText: "或粘贴图片链接",
        blockUploadButton: "上传图片",
        blockConfirmButton: "确定",
        blockCaptionPlaceholderText: "写图注",
        blockUploadPlaceholderText: "或粘贴图片链接",
        // 本地图片（相对/绝对路径）转 asset:// 显示；http(s) 原样
        proxyDomURL: resolveImageUrl,
        onUpload: uploadImage,
      },
      [Crepe.Feature.CodeMirror]: {
        // 配色换成 GitHub Light / Dark（对齐 markview-vue 的代码块）
        theme: codeTheme,
        copyText: "复制",
        copyIcon: ICON_COPY,
        onCopy: onMarkviewCodeCopied,
        // 语言选择器的图标也统一成同一套 lucide 线性图标
        expandIcon: ICON_CHEVRON_DOWN,
        searchIcon: ICON_SEARCH,
        clearSearchIcon: ICON_CLOSE,
        searchPlaceholder: "搜索语言",
        noResultText: "没有匹配的语言",
        previewLabel: "预览",
        previewLoading: "加载中…",
      },
    },
    features: {
      // 语雀的顶部工具栏；默认关闭，需要显式打开
      [Crepe.Feature.TopBar]: true,
      [Crepe.Feature.BlockEdit]: true,
      // 未列出的 Crepe 功能默认开启，必须显式关掉气泡工具栏
      [Crepe.Feature.Toolbar]: false,
      [Crepe.Feature.ListItem]: true,
      [Crepe.Feature.Table]: true,
      [Crepe.Feature.CodeMirror]: true,
      [Crepe.Feature.ImageBlock]: true,
      [Crepe.Feature.Latex]: true,
      [Crepe.Feature.Placeholder]: true,
      [Crepe.Feature.Cursor]: true,
      [Crepe.Feature.AI]: false,
      [Crepe.Feature.LinkTooltip]: false,
    },
  });

  // 内联 HTML 彩色文字（<font>/<span style="color:...">）渲染支持
  // normalizeEmphasis 先跑：把同步/导入里的全角星号、`**加粗**` 反引号包法救回来
  instance.editor.use(normalizeEmphasis).use(mergeInlineColorHtml).use(coloredTextSchema).use(coloredTextCleanup);

  // 提示块 / 折叠块：把「标题 + 正文」的软换行拆成两个段落
  instance.editor.use(remarkSplitCallout);
  // 打开文档时就把嵌套引用拍平（`> > 文字` → `> 文字`）
  instance.editor.use(remarkFlattenQuote);

  // 表格 schema 放宽（允许只有表头的表格）：必须在 Crepe/preset-gfm 之后注册才生效
  instance.editor.use(tableSchemaOverride);

  // 语雀式提示块（> [!TIP]）与标题折叠
  instance.editor.use(calloutPlugin).use(headingFoldPlugin).use(foldBlockPlugin).use(noNestedQuote).use(listNormalizePlugin);
  // 代码块：折叠 / 复制按钮状态 / 复制提示（对齐 markview-vue 的 CodeBlock）
  instance.editor.use(markviewCodePlugin);

  let ready = false;

  instance.on((listener) => {
    listener.updated(() => {
      // create 期间的初始化 dispatch 不算用户编辑
      if (!ready) return;
      edited = true;
      markDirty(path, instance.getMarkdown());
    });
  });

  await instance.create();
  ready = true;

  if (mine !== seq) {
    await instance.destroy();
    return;
  }

  instance.setReadonly(state.readonly);
  crepe = instance;
  boundPath = path;
  topBarEl.value = host.value?.querySelector<HTMLElement>(".milkdown-top-bar") ?? null;

  if (isReload) {
    instance.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      restoreView(view);
    });
    finishTabReload(path);
  }

  // 把 ProseMirror 视图与 Milkdown Ctx 挂出来，
  // 表格工具条 / 右键表格命令从这里取
  instance.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    pmView.value = view;
    setPmView(view);
    setPmCtx(ctx);

    // 自绘 macOS 风格光标（Crepe 自带虚拟光标已在 CSS 中隐藏）
    detachCaret?.();
    detachCaret = attachMacCaret(view);

    // 行内勾选：点中 ☐/☑ 字符即切换
    view.dom.addEventListener("mousedown", (event) => onCheckClick(view, event), true);

    // 阅读位置：按文档路径记在本地，再次打开时回到上次离开的地方
    if (!isReload) {
      const scroller = scrollerOf(view);
      if (scroller) {
        const key = "md-rust.scroll:" + path;
        const saved = Number(localStorage.getItem(key) ?? "0");
        if (saved > 0) {
          // 先盖住，避免看到"文档从顶部跳到中间"的中间态
          scrollMask.value = true;
          // 等一帧排版稳定再设，否则图片还没占位会把位置夹小
          window.setTimeout(() => {
            scroller.scrollTop = Math.min(saved, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
            requestAnimationFrame(() => {
              scrollMask.value = false;
            });
          }, 120);
        }
        let saveTimer = 0;
        scroller.addEventListener(
          "scroll",
          () => {
            if (saveTimer) window.clearTimeout(saveTimer);
            saveTimer = window.setTimeout(() => {
              try {
                localStorage.setItem(key, String(Math.round(scroller.scrollTop)));
              } catch {
                // 存不下不影响阅读
              }
            }, 200);
          },
          { passive: true },
        );
      }
    }

    attachDeleteGuard(view);
    attachTableBreakGuard(view);
    attachQuoteCopyGuard(view);
    // 原生滚动条会占掉右缘、让 sticky 工具栏露出空白，改用悬浮滚动条
    if (host.value) {
      detachScrollbar?.();
      detachScrollbar = attachOverlayScrollbar(host.value);
    }
  });

  // 功能提示要在收纳前绑定（收纳会把节点搬进 ⋯ 菜单，序号会变）
  if (host.value) {
    detachTips?.();
    detachTips = attachToolbarTips(host.value);
  }

  // 工具栏渐进收纳：宽度不够时把靠后的命令收进 ⋯ 菜单
  const inner = host.value?.querySelector<HTMLElement>(".top-bar-inner");
  if (inner) {
    detachOverflow?.();
    detachOverflow = attachToolbarOverflow(inner, {
      itemSelector: ".top-bar-item",
      dividerSelector: ".top-bar-divider",
      keepFirst: 1,
      gap: 2,
      // 宽度不够时不再收进 ⋯，而是整体换成两行左对齐，避免按钮叠到右侧 chrome 上
      wrapWhenNarrow: true,
    });
  }

  // 通知浮层（表格工具条等）：新文档编辑器已挂载完成，可以解除「切换中」抑制
  window.dispatchEvent(new CustomEvent("md-rust:editor-ready"));
}

onMounted(mount);

onBeforeUnmount(() => {
  // 让还在 await create 的那次 mount 失效，否则会在已卸载的 DOM 上留一个编辑器
  seq += 1;
  setPmView(null);
  setPmCtx(null);
  pmView.value = null;
  void teardown();
});

watch(
  [() => state.activePath, () => state.tabReloadToken],
  ([path], [prevPath]) => {
    // 同一文档的重载走 snapshot 恢复，切文件则不恢复
    if (path !== prevPath) snapshot = null;
    closeColorPalette();
    void mount();
  },
);

watch(
  () => state.readonly,
  (readonly) => crepe?.setReadonly(readonly),
);
</script>

<template>
  <div class="rich-editor" @click="onHostClick" @mouseup="onCellMouseUp" @keydown="onEditorKeydown">
    <div ref="host" class="rich-editor-body" data-rich-editor />
    <div v-if="scrollMask" class="editor-scroll-mask" aria-hidden="true" />
    <ColorPalette />
    <TableToolbar :view="pmView" />
    <Teleport v-if="topBarEl" :to="topBarEl">
      <EditorChrome />
    </Teleport>
  </div>
</template>
