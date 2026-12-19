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
      ".titlebar-controls > *, .tabbar-actions > *, .rich-editor .milkdown .ProseMirror > *, .editor-host .cm-line",
    )) {
      utils.set(el, { opacity: 1, y: 0 });
    }
  }
}

function runEntrance() {
  const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

  const tl = createTimeline({ defaults: { ease: "out(3)" } });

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
  const controls = document.querySelectorAll<HTMLElement>(
    ".titlebar-controls > *:not(.win-btns), .tabbar-actions > *",
  );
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

function editorContentEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    ".rich-editor .milkdown .ProseMirror, .editor-host .cm-content",
  );
}

let docLeaveAnim: ReturnType<typeof animate> | null = null;
let docEnterTimer = 0;

/**
 * 切换文档前：旧文档快速淡出并上移（160ms · inQuad，与样式预览一致）。
 * 在 store.activate / closeTab 真正换 activePath 之前 await，保证「先淡出旧内容、再换新内容」。
 */
export function playDocLeave(): Promise<void> {
  const host = editorContentEl();
  if (!host || reducedMotion() || host.offsetParent === null) return Promise.resolve();
  docLeaveAnim?.cancel?.();
  utils.set(host, { opacity: 1, y: 0 });
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    // 注意：anime v5 在动画初始化阶段会立即触发一次 onCancel，
    // 所以这里不能把 onCancel 当作结束信号，只认 onComplete + 超时兜底。
    docLeaveAnim = animate(host, {
      opacity: [1, 0],
      y: [0, -10],
      duration: 160,
      ease: "inQuad",
      onComplete: finish,
    });
    // 兜底：动画被打断/异常时也不让切换卡住
    window.setTimeout(finish, 280);
  });
}

/**
 * 切换文档后：新正文子块交错上浮（620ms · stagger 48ms · outExpo，与样式预览一致）。
 *
 * 这里刻意用「给 .rich-editor-body 挂 doc-entering 类 + CSS 动画（见 acrylic.css）」而不是
 * 直接给 .ProseMirror 的子块写内联样式：新编辑器是异步挂载的，ProseMirror 还会把顶层
 * 子块整批重渲染一次，挂类名能让最终落地的节点自动带上错峰入场动画，也不会和
 * ProseMirror 自身的 DOM 观察互相触发。
 */
export function playDocEnter() {
  const body = document.querySelector<HTMLElement>(".rich-editor .rich-editor-body");
  if (!body) return;
  window.clearTimeout(docEnterTimer);
  body.classList.remove("doc-entering");
  // 强制回流，保证重复切换时动画能重新开始
  void body.offsetWidth;
  body.classList.add("doc-entering");
  docEnterTimer = window.setTimeout(() => body.classList.remove("doc-entering"), 1600);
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

let veiling = false;

/**
 * 主题切换柔光遮罩：先亮起一层柔光盖住界面，换色完成后淡出，
 * 避免半透明玻璃层直接跳色。
 */
export function veilSwitch(apply: () => void) {
  if (reducedMotion() || veiling) {
    apply();
    return;
  }
  veiling = true;
  const veil = document.createElement("div");
  veil.className = "theme-veil";
  document.body.appendChild(veil);
  animate(veil, {
    opacity: [0, 1],
    duration: 170,
    ease: "out(2)",
    onComplete: () => {
      apply();
      animate(veil, {
        opacity: [1, 0],
        duration: 320,
        ease: "out(3)",
        delay: 40,
        onComplete: () => {
          veil.remove();
          veiling = false;
        },
      });
    },
  });
}
