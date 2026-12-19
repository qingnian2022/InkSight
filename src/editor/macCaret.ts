import type { EditorView } from "@milkdown/prose/view";

/**
 * 自绘 macOS 风格编辑光标。
 *
 * Crepe 自带的虚拟光标（prosemirror-virtual-cursor）颜色、形态不好控，
 * 这里在 CSS 里把它隐藏掉，改为自己叠一条 3px、圆角胶囊、带一点柔光的闪烁光标：
 * - 只在正文编辑器聚焦、且是收起的光标（没有选区）时显示
 * - 正在输入 / 移动光标时保持常亮，停手后才开始柔和闪烁
 * - 正文滚动、窗口失焦、光标滚出可视区、或焦点落在输入框（图注等）时自动隐藏
 */
export function attachMacCaret(view: EditorView): () => void {
  const el = document.createElement("div");
  el.className = "ink-caret";
  el.setAttribute("aria-hidden", "true");
  document.body.appendChild(el);

  let disposed = false;
  let raf = 0;
  let visible = false;
  let lastDoc: unknown = null;
  let lastHead = -1;
  let lastFrom = -1;
  let lastTo = -1;

  const setVisible = (next: boolean) => {
    if (next === visible) return;
    visible = next;
    el.classList.toggle("is-on", next);
    // 动画会覆盖 opacity：隐藏时必须同时摘掉闪烁类
    if (!next) el.classList.remove("is-blinking");
  };

  /** 重新开始闪烁（打字时光标保持常亮，停手后才闪） */
  const restartBlink = () => {
    el.classList.remove("is-blinking");
    // 强制回流：让 CSS 动画从第一帧重新播放
    void el.offsetWidth;
    el.classList.add("is-blinking");
  };

  let scroller: HTMLElement | null = null;
  const findScroller = (): HTMLElement | null => {
    if (scroller && scroller.isConnected) return scroller;
    let node = view.dom.parentElement;
    scroller = null;
    while (node) {
      const cs = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(cs.overflowY)) {
        scroller = node;
        break;
      }
      node = node.parentElement;
    }
    return scroller;
  };

  const place = () => {
    raf = 0;
    if (disposed) return;
    const sel = view.state.selection;
    const active = document.activeElement;
    const inInput =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      (active instanceof HTMLElement && !!active.closest("input, textarea"));
    const focused =
      document.hasFocus() &&
      view.editable !== false &&
      !inInput &&
      (view.hasFocus() || (active instanceof HTMLElement && view.dom.contains(active)));

    const syncMarks = () => {
      lastDoc = view.state.doc;
      lastHead = sel.head;
      lastFrom = sel.from;
      lastTo = sel.to;
    };

    // 有选区 / 节点选择（非文本光标）时隐藏
    if (!focused || !sel.empty || "node" in sel) {
      setVisible(false);
      syncMarks();
      return;
    }

    let coords: { left: number; right: number; top: number; bottom: number };
    try {
      coords = view.coordsAtPos(sel.head);
    } catch {
      setVisible(false);
      syncMarks();
      return;
    }
    const rawH = coords.bottom - coords.top;
    if (!Number.isFinite(coords.left) || !Number.isFinite(rawH) || rawH <= 0) {
      setVisible(false);
      syncMarks();
      return;
    }

    // 视口裁切
    if (
      coords.bottom <= 0 ||
      coords.top >= window.innerHeight ||
      coords.left < -1 ||
      coords.left > window.innerWidth + 1
    ) {
      setVisible(false);
      syncMarks();
      return;
    }
    // 滚动容器裁切（滚出正文区域的部分不该浮在外面）
    const box = findScroller();
    if (box) {
      const sr = box.getBoundingClientRect();
      if (
        coords.top < sr.top - 1 ||
        coords.bottom > sr.bottom + 1 ||
        coords.left < sr.left - 1 ||
        coords.left > sr.right + 1
      ) {
        setVisible(false);
        syncMarks();
        return;
      }
    }

    // macOS 光标比行框略短，上下留一点呼吸感，圆头更明显
    const inset = Math.min(3, rawH * 0.1);
    const top = coords.top + inset;
    const height = Math.max(6, rawH - inset * 2);
    const w = el.offsetWidth || 3;

    el.style.left = `${Math.round((coords.left - w / 2) * 100) / 100}px`;
    el.style.top = `${Math.round(top * 100) / 100}px`;
    el.style.height = `${Math.round(height * 100) / 100}px`;

    const changed =
      view.state.doc !== lastDoc || sel.head !== lastHead || sel.from !== lastFrom || sel.to !== lastTo;
    if (changed || !el.classList.contains("is-blinking")) restartBlink();
    syncMarks();
    setVisible(true);
  };

  const schedule = () => {
    if (disposed || raf) return;
    raf = requestAnimationFrame(place);
  };

  const onSelectionChange = () => schedule();
  const onFocusChange = () => schedule();

  document.addEventListener("selectionchange", onSelectionChange);
  view.dom.addEventListener("focusin", onFocusChange);
  view.dom.addEventListener("focusout", onFocusChange);
  view.dom.addEventListener("compositionstart", onFocusChange);
  view.dom.addEventListener("compositionend", onFocusChange);
  view.dom.addEventListener("input", onFocusChange);
  window.addEventListener("scroll", schedule, true);
  window.addEventListener("resize", schedule);
  window.addEventListener("focus", onFocusChange);
  window.addEventListener("blur", onFocusChange);

  const mo = new MutationObserver(schedule);
  mo.observe(view.dom, { subtree: true, childList: true, characterData: true });

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(schedule);
    ro.observe(view.dom);
  }

  schedule();

  return () => {
    disposed = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    mo.disconnect();
    ro?.disconnect();
    document.removeEventListener("selectionchange", onSelectionChange);
    view.dom.removeEventListener("focusin", onFocusChange);
    view.dom.removeEventListener("focusout", onFocusChange);
    view.dom.removeEventListener("compositionstart", onFocusChange);
    view.dom.removeEventListener("compositionend", onFocusChange);
    view.dom.removeEventListener("input", onFocusChange);
    window.removeEventListener("scroll", schedule, true);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("focus", onFocusChange);
    window.removeEventListener("blur", onFocusChange);
    el.remove();
  };
}