<script setup lang="ts">
import { getCurrentWindow } from "@tauri-apps/api/window";
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { activate, closeTab, newDoc, state } from "../store";
import { slideTabIndicator } from "../ui/motion";
import Icon from "./Icon.vue";
import SidebarGlyph from "./SidebarGlyph.vue";

/* ---------- 激活标签指示条：anime.js 弹簧滑动（和样式预览同一套：left / width，900ms spring） ---------- */
const indicatorEl = ref<HTMLElement | null>(null);

function placeIndicator(withMotion = false) {
  const tab = trackEl.value?.querySelector<HTMLElement>(".tab.active");
  const indicator = indicatorEl.value;
  if (!indicator) return;
  // 空态（没有打开任何文档）时隐藏指示条，否则会残留上一次的胶囊
  if (!tab || tab.offsetWidth <= 0) {
    indicator.style.opacity = "0";
    return;
  }
  slideTabIndicator(indicator, tab.offsetLeft, tab.offsetWidth, withMotion);
}

// 切换文档 → 弹簧滑动；新增 / 关闭 / 改名 / 脏标记变化 → 无动画直接对齐
watch(
  () => [
    state.activePath,
    state.tabs.length,
    state.tabs.map((t) => `${t.path}\u0001${t.name}\u0001${t.dirty ? 1 : 0}`).join("\u0002"),
    state.railCollapsed,
  ],
  async (now, prev) => {
    const activeChanged = !prev || now[0] !== prev[0];
    await nextTick();
    requestAnimationFrame(() => placeIndicator(activeChanged));
  },
);

/** 中键关闭标签：和浏览器/编辑器一致 */
function onTabAux(event: MouseEvent, path: string) {
  if (event.button !== 1) return;
  event.preventDefault();
  void closeTab(path);
}

/** 标签键盘操作：左右 / Home / End 在标签间移动焦点，Enter / 空格激活 */
function onTabKey(event: KeyboardEvent, path: string) {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    activate(path);
    return;
  }
  const tabs = Array.from(trackEl.value?.querySelectorAll<HTMLElement>(".tab") ?? []);
  if (!tabs.length) return;
  const idx = tabs.findIndex((el) => el.dataset.path === path);
  let next = -1;
  if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
  else if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = tabs.length - 1;
  if (next < 0) return;
  event.preventDefault();
  tabs[next]?.focus();
}

/* ---------- 细滚动条：覆盖在标签栏底部，不占高度 ---------- */
const barEl = ref<HTMLElement | null>(null);
const trackEl = ref<HTMLElement | null>(null);
const thumbW = ref(0);
const thumbX = ref(0);
const thumbVisible = ref(false);
let hideTimer = 0;
let resizeObs: ResizeObserver | null = null;
let stripObs: ResizeObserver | null = null;
let hovering = false;

function syncThumb(): boolean {
  const el = trackEl.value;
  if (!el) return false;
  const max = el.scrollWidth - el.clientWidth;
  // 内容放得下 → 不显示细条
  if (max <= 4) {
    thumbW.value = 0;
    thumbVisible.value = false;
    return false;
  }
  const track = Math.max(0, el.clientWidth - 20);
  const w = Math.max(28, Math.round((el.clientWidth / el.scrollWidth) * track));
  thumbW.value = w;
  thumbX.value = Math.round((el.scrollLeft / max) * Math.max(0, track - w));
  return true;
}

function reveal(sticky = false) {
  if (!syncThumb()) return;
  thumbVisible.value = true;
  window.clearTimeout(hideTimer);
  if (!sticky) {
    hideTimer = window.setTimeout(() => {
      if (!hovering) thumbVisible.value = false;
    }, 900);
  }
}

function onMove() {
  reveal(true);
}

function onEnter() {
  hovering = true;
  reveal(true);
}

function onLeave() {
  hovering = false;
  window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    thumbVisible.value = false;
  }, 220);
}

function onScroll() {
  reveal();
}

/** 滚轮横向滚动标签：普通滚轮用 deltaY，触控板横向用 deltaX */
function onWheel(event: WheelEvent) {
  const el = trackEl.value;
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 4) return;
  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  if (!delta) return;
  event.preventDefault();
  el.scrollLeft = Math.max(0, Math.min(max, el.scrollLeft + delta));
  reveal();
}

/** 拖动细滚动条 */
function onThumbDown(event: PointerEvent) {
  const el = trackEl.value;
  if (!el) return;
  event.preventDefault();
  const startX = event.clientX;
  const startLeft = el.scrollLeft;
  const track = Math.max(1, el.clientWidth - 20 - thumbW.value);
  const max = el.scrollWidth - el.clientWidth;
  const move = (e: PointerEvent) => {
    const dx = e.clientX - startX;
    el.scrollLeft = startLeft + (dx / track) * max;
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

onMounted(() => {
  const track = trackEl.value;
  const bar = barEl.value;
  if (!track) return;
  track.addEventListener("scroll", onScroll, { passive: true });
  track.addEventListener("wheel", onWheel, { passive: false });
  bar?.addEventListener("pointerenter", onEnter);
  bar?.addEventListener("pointerleave", onLeave);
  bar?.addEventListener("pointermove", onMove);
  if ("ResizeObserver" in window) {
    resizeObs = new ResizeObserver(() => {
      if (!syncThumb()) thumbVisible.value = false;
    });
    resizeObs.observe(track);
  }
  syncThumb();
  // 首次摆好指示条（字体 / 布局稳定后再对一次）
  void nextTick(() => {
    requestAnimationFrame(() => placeIndicator(false));
    window.setTimeout(() => placeIndicator(false), 260);
  });
  // 标签条尺寸变化（窗口缩放、标签宽度变化）时无动画重新对齐
  if ("ResizeObserver" in window) {
    stripObs = new ResizeObserver(() => placeIndicator(false));
    const strip = track?.querySelector<HTMLElement>(".tab-strip");
    if (strip) stripObs.observe(strip);
    stripObs.observe(track);
  }
});

onBeforeUnmount(() => {
  const track = trackEl.value;
  const bar = barEl.value;
  track?.removeEventListener("scroll", onScroll);
  track?.removeEventListener("wheel", onWheel);
  bar?.removeEventListener("pointerenter", onEnter);
  bar?.removeEventListener("pointerleave", onLeave);
  bar?.removeEventListener("pointermove", onMove);
  window.clearTimeout(hideTimer);
  resizeObs?.disconnect();
  stripObs?.disconnect();
});

/** 双击标签栏空白处：最大化/还原（仅桌面版） */
function onBarDoubleClick(event: MouseEvent) {
  if (!("__TAURI_INTERNALS__" in window)) return;
  if ((event.target as HTMLElement).closest(".tab, button")) return;
  void getCurrentWindow().toggleMaximize();
}
</script>

<template>
  <div
    ref="barEl"
    class="tabbar"
    role="tablist"
    aria-label="已打开的文件"
    @dblclick="onBarDoubleClick"
  >
    <button
      v-if="state.railCollapsed"
      class="tool-btn rail-toggle sidebar-collapse-btn"
      title="展开侧栏 Ctrl+\"
      aria-label="展开侧栏"
      @click="state.railCollapsed = false"
    >
      <SidebarGlyph :collapsed="true" :size="15" />
    </button>

    <div ref="trackEl" class="tabbar-track">
      <span ref="indicatorEl" class="tab-indicator" aria-hidden="true" />
      <TransitionGroup name="tab" tag="div" class="tab-strip">
      <div
        v-for="tab in state.tabs"
        :key="tab.path"
        class="tab"
        :class="{ active: tab.path === state.activePath, dirty: tab.dirty, 'xlsx-tab': tab.kind === 'xlsx' }"
        role="tab"
        :data-path="tab.path"
        :tabindex="tab.path === state.activePath ? 0 : -1"
        :aria-selected="tab.path === state.activePath"
        :aria-label="`${tab.name}${tab.dirty ? '，未保存' : ''}`"
        :title="tab.path"
        @click="activate(tab.path)"
        @auxclick="onTabAux($event, tab.path)"
        @keydown="onTabKey($event, tab.path)"
      >
        <Icon :name="tab.kind === 'xlsx' ? 'table' : 'file'" :size="14" aria-hidden="true" />
        <span v-if="tab.dirty" class="dot" title="未保存" aria-hidden="true" />
        <span class="name" :data-text="tab.name" aria-hidden="true"><span class="name-text">{{ tab.name }}</span></span>
        <button
          class="close"
          :tabindex="tab.path === state.activePath ? 0 : -1"
          :aria-label="`关闭 ${tab.name}`"
          title="关闭 Ctrl+W"
          @click.stop="closeTab(tab.path)"
        >
          <Icon name="close" :size="11" aria-hidden="true" />
        </button>
      </div>
      </TransitionGroup>

      <button class="tab-new" title="新建文档 Ctrl+N" aria-label="新建文档" @click="() => newDoc()">
        <Icon name="plus" :size="15" />
      </button>
    </div>

    <div
      class="tabbar-thumb"
      :class="{ visible: thumbVisible }"
      :style="{ width: `${thumbW}px`, transform: `translateX(${thumbX}px)` }"
      @pointerdown="onThumbDown"
    />
  </div>
</template>
