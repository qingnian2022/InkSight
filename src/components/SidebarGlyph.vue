<script setup lang="ts">
/**
 * 侧栏开合指示图标：左侧栏位 + 方向箭头。
 * 展开态箭头朝左（点击收起）；收起态栏位收窄、箭头翻向右侧（点击展开）。
 */
withDefaults(defineProps<{ collapsed?: boolean; size?: number }>(), {
  collapsed: false,
  size: 17,
});
</script>

<template>
  <span
    class="st-glyph"
    :class="{ collapsed }"
    :style="{ width: `${size}px`, height: `${size}px` }"
    aria-hidden="true"
  >
    <svg viewBox="0 0 24 24" fill="none">
      <rect class="st-pane" x="4" y="5.4" width="4.8" height="13.2" rx="1.7" />
      <rect class="st-frame" x="3" y="4.5" width="18" height="15" rx="3.2" />
      <path class="st-divider" d="M9.2 4.8v14.4" />
      <path class="st-arrow" d="M16.8 8.7 14 11.5l2.8 2.8" />
    </svg>
  </span>
</template>