<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { EDITOR_WIDTHS, setEditorWidth, state, type EditorWidth } from "../store";
import Icon from "./Icon.vue";

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const btnRef = ref<HTMLElement | null>(null);
const menuRef = ref<HTMLElement | null>(null);
// 菜单 Teleport 到 body：祖先的 backdrop-filter / transform 会成为 fixed 的包含块，
// 之前标签栏入场动画在 .wp-wrap 上留下 transform: translateY(0)，导致菜单坐标被二次偏移、飞到屏幕外点不到。
const menuPos = ref({ top: 0, left: 0 });
const MENU_W = 196;

function place() {
  const btn = btnRef.value;
  const menu = menuRef.value;
  if (!btn) return;
  const r = btn.getBoundingClientRect();
  const w = menu?.offsetWidth || MENU_W;
  const h = menu?.offsetHeight || 0;
  const pad = 8;
  const left = Math.min(Math.max(pad, Math.round(r.right - w)), Math.max(pad, window.innerWidth - w - pad));
  let top = Math.round(r.bottom + 6);
  if (h && top + h > window.innerHeight - pad) {
    top = Math.max(pad, Math.round(r.top - h - 6));
  }
  menuPos.value = { top, left };
}

function toggle() {
  if (open.value) {
    open.value = false;
    return;
  }
  open.value = true;
  nextTick(place);
}
const currentLabel = computed(
  () => EDITOR_WIDTHS.find((w) => w.key === state.editorWidth)?.label ?? "标准",
);

function pick(key: EditorWidth) {
  setEditorWidth(key);
  open.value = false;
}

function onDocMouseDown(e: MouseEvent) {
  if (!open.value) return;
  const t = e.target as Node;
  if (root.value?.contains(t) || menuRef.value?.contains(t)) return;
  open.value = false;
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") open.value = false;
}

function onViewportChange() {
  if (open.value) open.value = false;
}

onMounted(() => {
  document.addEventListener("mousedown", onDocMouseDown);
  window.addEventListener("keydown", onKey);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("blur", onViewportChange);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocMouseDown);
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("resize", onViewportChange);
  window.removeEventListener("blur", onViewportChange);
});
</script>

<template>
  <div ref="root" class="wp-wrap">
    <button
      class="md-tb-item md-tb-text wp-btn"
      :aria-expanded="open"
      title="正文列宽"
      aria-label="正文列宽"
      ref="btnRef"
      @click="toggle"
    >
      <Icon name="columns" :size="16" />
      <span class="md-tb-label">{{ currentLabel }}</span>
      <Icon name="chevron" :size="11" />
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="menuRef"
        class="wp-menu"
        role="menu"
        aria-label="列宽选项"
        :style="{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }"
      >
        <button
          v-for="opt in EDITOR_WIDTHS"
          :key="opt.key"
          class="wp-item"
          :class="{ active: state.editorWidth === opt.key }"
          role="menuitem"
          @click="pick(opt.key)"
        >
          <span class="wp-check">{{ state.editorWidth === opt.key ? "✓" : "" }}</span>
          <span>{{ opt.label }}</span>
          <kbd>{{ opt.hint }}</kbd>
        </button>
      </div>
    </Teleport>
  </div>
</template>