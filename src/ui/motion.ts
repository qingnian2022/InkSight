import { animate, createSpring, createTimeline, stagger, utils } from "animejs";

/**
 * anime.js 动效层（Arke 亚克力主题配套）。
 * - 入场时间线：框架玻璃 → 侧栏 → 纸面 → 状态栏 依次滑入
 * - 切文档：旧正文淡出上移 → 新正文子块交错上浮，标签指示条弹簧滑动
 * - 侧栏折叠 / 展开：内部内容横向滑入
 * - Toast：弹簧弹出 / 收短
 * - 主题切换：柔光遮罩盖住换色瞬间
 * 全部尊重 prefers-reduced-motion。
 */

export function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const spring = () => createSpring({ stiffness: 240, damping: 22 });

let entrancePlayed = false;

const ENTRANCE_ITEMS =
  ".titlebar, .act-rail, .sidebar, .main, .statusbar, .titlebar-controls > *, .rich-editor .milkdown .ProseMirror > *, .editor-host .cm-line";

/**
 * 清掉入场动画留在元素上的内联 transform / opacity。
 * anime.js 动画结束后会把 `transform: translateY(0px)` 留在行内样式里，
 * 而 transform（以及 backdrop-filter）会给 position: fixed 的后代新建包含块，
 * 导致浮层坐标被二次偏移（例如列宽菜单飞到屏幕外点不到）。
 */
function clearEntranceStyles() {
  for (const el of document.querySelectorAll<HTMLElement>(ENTRANCE_ITEMS)) {
    el.style.removeProperty("transform");
    el.style.removeProperty("opacity");
  }
}

/** 启动入场：各分区依次滑入，正文段落交错上浮 */
export function playEntrance() {
  if (entrancePlayed || reducedMotion()) return;
  entrancePlayed = true;
  try {
    runEntrance();
  } catch {
    // 动效失败不能把界面卡在 opacity: 0
    for (const sel of [".titlebar", ".act-rail", ".sidebar", ".main", ".statusbar"]) {
      const el = document.querySelector<HTMLElement>(sel);
      if (el) utils.set(el, { opacity: 1, x: 0, y: 0 });
    }
    for (const el of document.querySelectorAll<HTMLElement>(
      ".titlebar-controls > *, .rich-editor .milkdown .ProseMirror > *, .editor-host .cm-line",
    )) {
      utils.set(el, { opacity: 1, y: 0 });
    }
    clearEntranceStyles();
  }
}

function runEntrance() {
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

  const tl = createTimeline({
    defaults: { ease: "out(3)" },
    onComplete: () => clearEntranceStyles(),
  });

  const titlebar = q(".titlebar");
  if (titlebar) {
    utils.set(titlebar, { opacity: 0, y: -10 });
    tl.add(titlebar, { opacity: 1, y: 0, duration: 460 }, 0);
  }

  const rail = q(".act-rail");
  if (rail) {
    utils.set(rail, { opacity: 0, x: -12 });
    tl.add(rail, { opacity: 1, x: 0, duration: 480 }, 60);
  }

  const sidebar = q(".sidebar");
  if (sidebar) {
    utils.set(sidebar, { opacity: 0, x: -18 });
    tl.add(sidebar, { opacity: 1, x: 0, duration: 560 }, 110);
  }

  const main = q(".main");
  if (main) {
    utils.set(main, { opacity: 0, y: 14 });
    tl.add(main, { opacity: 1, y: 0, duration: 640 }, 160);
  }

  const statusbar = q(".statusbar");
  if (statusbar) {
    utils.set(statusbar, { opacity: 0, y: 10 });
    tl.add(statusbar, { opacity: 1, y: 0, duration: 460 }, 260);
  }

  // 标题栏里的控件按钮错落弹出
  const controls = document.querySelectorAll<HTMLElement>(".titlebar-controls > *:not(.win-btns)");
  if (controls.length) {
    utils.set(controls, { opacity: 0, y: -6 });
    tl.add(controls, { opacity: 1, y: 0, duration: 420, delay: stagger(36) }, 240);
  }

  // 正文段落交错上浮
  const blocks = document.querySelectorAll<HTMLElement>(
    ".rich-editor .milkdown .ProseMirror > *, .editor-host .cm-line",
  );
  const list = [...blocks].slice(0, 24);
  if (list.length) {
    utils.set(list, { opacity: 0, y: 14 });
    tl.add(
      list,
      {
        opacity: [0, 1],
        y: [14, 0],
        duration: 620,
        ease: "out(3)",
        delay: stagger(34),
      },
      360,
    );
  }
}


let docEnterTimer = 0;

/** 文档切换开始 / 新文档入场 / 新编辑器挂载完成：表格交互层等浮层据此立即收起，避免切换过程中遗留悬浮菜单 */
export const DOC_SWITCH_EVENT = "md-rust:doc-switch";
export const DOC_ENTERED_EVENT = "md-rust:doc-entered";
export const EDITOR_READY_EVENT = "md-rust:editor-ready";

/**
 * 切换文档前：只同步通知浮层（表格工具条等）立刻收起。
 * 这里不再 animate 并 await 旧正文淡出：那会让每次切换都白等 160ms 才换内容，
 * 连点标签时还会有排队感；旧 DOM 会在新文档挂载时直接销毁，过渡交给新正文的快速入场。
 */
export function playDocLeave(): Promise<void> {
  window.dispatchEvent(new CustomEvent(DOC_SWITCH_EVENT));
  return Promise.resolve();
}

/**
 * 切换文档后：新正文子块快速错峰上浮（260ms · 前 6 块 stagger 16ms，其余统一 96ms 延迟）。
 * 之前 620ms + 48ms 错峰会让长文档后半部分要等近 1 秒才可见，切换显得拖沓。
 *
 * 这里刻意用「给 .rich-editor-body 挂 doc-entering 类 + CSS 动画（见 acrylic.css）」而不是
 * 直接给 .ProseMirror 的子块写内联样式：新编辑器是异步挂载的，ProseMirror 还会把顶层
 * 子块整批重渲染一次，挂类名能让最终落地的节点自动带上错峰入场动画，也不会和
 * ProseMirror 自身的 DOM 观察互相触发。
 */
export function playDocEnter() {
  // 新文档开始入场：通知浮层继续保持隐藏（抑制状态等新编辑器真正挂载完成、发出 editor-ready 后解除）
  window.dispatchEvent(new CustomEvent(DOC_ENTERED_EVENT));
  const body = document.querySelector<HTMLElement>(".rich-editor .rich-editor-body");
  if (!body) return;
  window.clearTimeout(docEnterTimer);
  body.classList.remove("doc-entering");
  // 强制回流，保证重复切换时动画能重新开始
  void body.offsetWidth;
  body.classList.add("doc-entering");
  docEnterTimer = window.setTimeout(() => body.classList.remove("doc-entering"), 520);
}

let indicatorAnim: ReturnType<typeof animate> | null = null;

/** 标签指示条：弹簧滑动到当前激活标签的 left / width（900ms · spring，与样式预览一致） */
export function slideTabIndicator(
  el: HTMLElement | null,
  left: number,
  width: number,
  withMotion: boolean,
) {
  if (!el) return;
  indicatorAnim?.cancel?.();
  indicatorAnim = null;
  utils.set(el, { opacity: 1 });
  if (!withMotion || reducedMotion()) {
    utils.set(el, { left, width });
    return;
  }
  indicatorAnim = animate(el, {
    left,
    width,
    duration: 900,
    ease: spring(),
  });
}

/** 侧栏折叠 / 展开：内部内容横向滑入 */
export function playSidebarToggle(expanding: boolean) {
  if (reducedMotion()) return;
  const parts = document.querySelectorAll<HTMLElement>(".sidebar .rail-head, .sidebar .tree, .sidebar > *");
  if (!parts.length) return;
  animate(parts, {
    opacity: [0, 1],
    x: [expanding ? -16 : 10, 0],
    duration: 520,
    ease: expanding ? spring() : "out(3)",
    delay: stagger(30),
    onComplete: () => {
      for (const el of parts) {
        el.style.removeProperty("transform");
        el.style.removeProperty("opacity");
      }
    },
  });
}

/** 按压回弹：按钮 / 开关点下时轻微内缩再弹回 */
export function pulse(el: Element | null) {
  if (!el || reducedMotion()) return;
  animate(el, {
    scale: [1, 0.92, 1],
    duration: 420,
    ease: spring(),
  });
}

/** Toast 弹出 */
export function toastEnter(el: Element) {
  if (reducedMotion()) return;
  animate(el, {
    opacity: [0, 1],
    y: [16, 0],
    scale: [0.94, 1],
    duration: 560,
    ease: spring(),
  });
}

/** Toast 收起 */
export function toastLeave(el: Element, done: () => void) {
  if (reducedMotion()) {
    done();
    return;
  }
  animate(el, {
    opacity: [1, 0],
    y: [0, 8],
    scale: [1, 0.97],
    duration: 180,
    ease: "in(3)",
    onComplete: done,
  });
}

/** 设置弹窗打开：卡片上浮 + 弹簧放大 */
export function popIn(el: Element | null) {
  if (!el || reducedMotion()) return;
  animate(el, {
    opacity: [0, 1],
    y: [14, 0],
    scale: [0.97, 1],
    duration: 480,
    ease: "out(3)",
  });
}

type ViewTransitionLike = {
  finished: Promise<void>;
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
  skipTransition?: () => void;
};
type DocWithViewTransition = Document & {
  startViewTransition?: (callback: () => void) => ViewTransitionLike;
};

let veilToken = 0;
let veiling = false;

/**
 * 深浅色切换过渡。
 *
 * 优先用 View Transitions API：旧界面整页快照与新界面直接交叉淡入淡出（220ms），
 * 不会出现「先盖一层整屏纯色再揭开」那种闪屏感，也不会在换色瞬间跳色。
 * 不支持的内核才退回柔光遮罩，且遮罩颜色固定为切换前的画布色，避免揭幕时整屏突然换色。
 */
export function veilSwitch(apply: () => void) {
  if (reducedMotion()) {
    apply();
    return;
  }
  const doc = document as DocWithViewTransition;
  const token = ++veilToken;

  if (typeof doc.startViewTransition === "function") {
    veiling = true;
    try {
      const transition = doc.startViewTransition(() => {
        apply();
      });
      const done = () => {
        if (veilToken === token) veiling = false;
      };
      transition.finished.then(done, done);
      // 兜底：过渡被浏览器跳过/异常时也解除状态
      window.setTimeout(done, 900);
      return;
    } catch {
      if (veilToken === token) veiling = false;
      apply();
      return;
    }
  }

  if (veiling) {
    apply();
    return;
  }
  veiling = true;
  const veil = document.createElement("div");
  veil.className = "theme-veil";
  const oldCanvas = getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim();
  if (oldCanvas) veil.style.background = oldCanvas;
  document.body.appendChild(veil);
  animate(veil, {
    opacity: [0, 1],
    duration: 150,
    ease: "out(2)",
    onComplete: () => {
      apply();
      animate(veil, {
        opacity: [1, 0],
        duration: 260,
        ease: "out(3)",
        delay: 20,
        onComplete: () => {
          veil.remove();
          veiling = false;
        },
      });
    },
  });
}
