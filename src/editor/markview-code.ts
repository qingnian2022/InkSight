import { $prose } from "@milkdown/kit/utils";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { languages as codeLanguages } from "@codemirror/language-data";
import { showToast } from "../ui/toast";
import {
  CODE_COLLAPSE_LINES,
  ICON_CHECK,
  ICON_CHEVRON_DOWN,
  ICON_CHEVRON_UP,
  ICON_COPY,
} from "./code-icons";

/**
 * 富文本代码块外观 / 交互，对齐 markview-vue 的 CodeBlock：
 * - 顶栏 36px：左侧小写语言名（点击仍可切换语言），右侧「展开/收起」+「复制」图标按钮
 * - 超过 15 行的代码块默认折叠到 400px，顶栏出现箭头，点击展开 / 收起
 * - 复制按钮 28×28 纯图标：点击后变对勾 2 秒，并弹「复制成功 / 复制失败」提示
 *
 * Crepe 的代码块是 node view（自己的 Vue 组件 + CodeMirror），拿不到它的模板，
 * 所以这里用 ProseMirror 插件在它挂载后补上折叠按钮、复制状态与提示。
 */

export const MV_CODE_COPY_ICON = ICON_COPY;

interface BlockState {
  lines: number;
  collapsible: boolean;
  expanded: boolean;
  toggle: HTMLButtonElement | null;
  /** 折叠按钮上一次渲染的状态：避免每次 sync 都重写 innerHTML 触发 DOM 观察死循环 */
  applied: boolean | null;
}

const states = new WeakMap<HTMLElement, BlockState>();
const boundCopyButtons = new WeakSet<HTMLButtonElement>();
const copyResetTimers = new WeakMap<HTMLButtonElement, number>();

/** 刚点下、还在等剪贴板结果的复制按钮（失败时用来弹「复制失败」） */
let pendingCopy: { button: HTMLButtonElement; timer: number } | null = null;

function setCopyIcon(button: HTMLButtonElement, icon: string) {
  const slot = button.querySelector<HTMLElement>(".milkdown-icon");
  if (slot) slot.innerHTML = icon;
}

/** Crepe 的 config.onCopy：剪贴板写入成功后才回调 */
export function onMarkviewCodeCopied() {
  if (!pendingCopy) {
    showToast("复制成功");
    return;
  }

  window.clearTimeout(pendingCopy.timer);
  const { button } = pendingCopy;
  pendingCopy = null;
  showToast("复制成功");

  const prev = copyResetTimers.get(button);
  if (prev) window.clearTimeout(prev);
  setCopyIcon(button, ICON_CHECK);
  button.title = "已复制";
  button.setAttribute("aria-label", "已复制");
  button.classList.add("is-copied");
  copyResetTimers.set(
    button,
    window.setTimeout(() => {
      copyResetTimers.delete(button);
      setCopyIcon(button, ICON_COPY);
      button.title = "复制";
      button.setAttribute("aria-label", "复制");
      button.classList.remove("is-copied");
    }, 2000),
  );
}

function bindCopyButton(button: HTMLButtonElement) {
  if (!button.title) button.title = "复制";
  if (!button.hasAttribute("aria-label")) button.setAttribute("aria-label", "复制");
  if (boundCopyButtons.has(button)) return;
  boundCopyButtons.add(button);

  button.addEventListener("click", () => {
    if (pendingCopy) window.clearTimeout(pendingCopy.timer);
    const timer = window.setTimeout(() => {
      pendingCopy = null;
      showToast("复制失败", "error");
    }, 800);
    pendingCopy = { button, timer };
  });
}

function applyState(block: HTMLElement, state: BlockState) {
  const collapsed = state.collapsible && !state.expanded;
  block.classList.toggle("is-collapsible", state.collapsible);
  block.classList.toggle("is-collapsed", collapsed);

  const toggle = state.toggle;
  if (!toggle) return;
  if (state.applied === collapsed) return;
  state.applied = collapsed;
  const label = collapsed ? "展开" : "收起";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.innerHTML = collapsed ? ICON_CHEVRON_DOWN : ICON_CHEVRON_UP;
}

function ensureToggle(block: HTMLElement, group: HTMLElement, state: BlockState) {
  if (!state.collapsible) {
    state.toggle?.remove();
    state.toggle = null;
    state.applied = null;
    applyState(block, state);
    return;
  }

  let toggle = state.toggle;
  if (!toggle || !toggle.isConnected) {
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "mv-code-toggle";
    toggle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      state.expanded = !state.expanded;
      applyState(block, state);
    });
    // 折叠按钮在复制按钮左边（markview 的 extra 槽位）
    group.insertBefore(toggle, group.firstChild);
    state.toggle = toggle;
    state.applied = null;
  }
  applyState(block, state);
}

function syncBlock(dom: HTMLElement, lines: number) {
  const block = dom.classList.contains("milkdown-code-block")
    ? dom
    : (dom.closest(".milkdown-code-block") as HTMLElement | null);
  if (!block) return;

  // 还没进入视口时 Crepe 只渲染 <pre> 占位，等 CodeMirror 初始化出 .tools 后再补
  const group = block.querySelector<HTMLElement>(".tools .tools-button-group");
  if (!group) return;

  const copy = block.querySelector<HTMLButtonElement>(".tools .copy-button");
  if (copy) bindCopyButton(copy);

  let state = states.get(block);
  if (!state) {
    state = { lines: 0, collapsible: false, expanded: false, toggle: null, applied: null };
    states.set(block, state);
  }

  const collapsible = lines > CODE_COLLAPSE_LINES;
  if (!collapsible) state.expanded = false;
  state.lines = lines;
  state.collapsible = collapsible;
  ensureToggle(block, group, state);
}

function sync(view: EditorView) {
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== "code_block") return true;
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement) {
      const text = node.textContent;
      syncBlock(dom, text.length === 0 ? 1 : text.split("\n").length);
    }
    return false;
  });
  syncPicker(view);
}

/* ---- 语言下拉：当前语言高亮 ----
 * Crepe 的 LanguagePicker 只拿「规范名」去比（TypeScript === TypeScript），
 * 而文档围栏里一般写的是别名（```ts / ```js / ```py），结果打开下拉后
 * 没有任何一项带 aria-selected="true"：既看不到当前语言在哪，也不会滚到它。
 * 这里用 CodeMirror 同一份语言表把别名换算成规范名，给对应项补上标记。 */

const aliasToCanonical = new Map<string, string>();
for (const lang of codeLanguages) {
  aliasToCanonical.set(lang.name.toLowerCase(), lang.name);
  for (const alias of lang.alias) {
    const key = alias.toLowerCase();
    if (!aliasToCanonical.has(key)) aliasToCanonical.set(key, lang.name);
  }
}

/** 已经处理过「首次滚动定位」的 picker 浮层（每次打开都是新节点） */
const locatedPickers = new WeakSet<HTMLElement>();

function rawLanguageOf(view: EditorView, block: HTMLElement): string {
  let raw = "";
  view.state.doc.descendants((node, pos) => {
    if (raw) return false;
    if (node.type.name !== "code_block") return true;
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement && (dom === block || dom.contains(block) || block.contains(dom))) {
      raw = String(node.attrs.language ?? "");
      return false;
    }
    return true;
  });
  return raw.trim();
}

function syncPicker(view: EditorView) {
  const picker = view.dom.querySelector<HTMLElement>(".language-picker");
  const wrapper = picker?.querySelector<HTMLElement>(".list-wrapper");
  if (!picker || !wrapper) return;
  const block = picker.closest<HTMLElement>(".milkdown-code-block");
  if (!block) return;

  const raw = rawLanguageOf(view, block);
  if (!raw) return;
  const canonical = (aliasToCanonical.get(raw.toLowerCase()) ?? raw).toLowerCase();

  let current: HTMLElement | null = null;
  const items = wrapper.querySelectorAll<HTMLElement>(".language-list-item[data-language]");
  for (const item of items) {
    if ((item.dataset.language ?? "").toLowerCase() === canonical) {
      current = item;
      if (item.getAttribute("aria-selected") !== "true") item.setAttribute("aria-selected", "true");
    } else if (item.getAttribute("aria-selected") === "true") {
      item.setAttribute("aria-selected", "false");
    }
  }

  // 首次打开：把当前语言滚到列表可视区正中（用相对位移，不牵动外层页面滚动）
  if (current && !locatedPickers.has(wrapper)) {
    locatedPickers.add(wrapper);
    const list = wrapper.querySelector<HTMLElement>(".language-list");
    if (list) {
      const lr = list.getBoundingClientRect();
      const ir = current.getBoundingClientRect();
      list.scrollTop += ir.top - lr.top - (list.clientHeight - ir.height) / 2;
    }
  }
}

export const markviewCodePlugin = $prose(
  () =>
    new Plugin({
      key: new PluginKey("mv-code-block"),
      view(editorView) {
        let destroyed = false;
        let scheduled = false;

        const run = () => {
          scheduled = false;
          if (!destroyed) sync(editorView);
        };
        const schedule = () => {
          if (scheduled || destroyed) return;
          scheduled = true;
          queueMicrotask(run);
        };

        // Crepe 的代码块会在进入视口后才挂载 .tools（CodeMirror 初始化），
        // 这不会触发 ProseMirror 的 update，只能靠 DOM 变动通知
        const observer = new MutationObserver(schedule);
        observer.observe(editorView.dom, { childList: true, subtree: true });
        schedule();

        return {
          update() {
            schedule();
          },
          destroy() {
            destroyed = true;
            observer.disconnect();
            if (pendingCopy) {
              window.clearTimeout(pendingCopy.timer);
              pendingCopy = null;
            }
          },
        };
      },
    }),
);