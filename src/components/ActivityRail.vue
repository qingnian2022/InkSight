<script setup lang="ts">
import { setModule, state, type WorkModule } from "../store";
import { ensureSession } from "../terminal";
import { railVisible, visibleModules } from "../settings";
import { pulse } from "../ui/motion";
import Icon from "./Icon.vue";
import SidebarGlyph from "./SidebarGlyph.vue";

/**
 * 工作台模块导航：位于标题栏，图标 + 文字横向排布。
 * 它不参与折叠 —— Ctrl+\ 只收起侧栏，模块入口始终在，保证任何模块随时一键可达。
 */
function pick(key: WorkModule) {
  setModule(key);
  // 同模块重复点击不会触发 watch，这里补一次「保证有会话」；不碰笔记页 Dock 的开关
  if (key === "terminal") ensureSession();
}

function toggleRail(event: MouseEvent) {
  pulse(event.currentTarget as Element | null);
  state.railCollapsed = !state.railCollapsed;
}
</script>

<template>
  <nav v-if="railVisible" class="act-rail" aria-label="工作台模块">
    <button
      v-for="m in visibleModules"
      :key="m.key"
      class="act-btn"
      :class="{ on: state.module === m.key }"
      :aria-pressed="state.module === m.key"
      :title="`${m.label} · ${m.hint}`"
      :aria-label="m.label"
      @click="pick(m.key)"
    >
      <Icon :name="m.icon" :size="17" />
      <span class="act-label">{{ m.label }}</span>
    </button>

    <span class="act-sep" />

    <button
      class="act-btn sidebar-toggle"
      :class="{ collapsed: state.railCollapsed }"
      :aria-pressed="state.railCollapsed"
      :aria-expanded="!state.railCollapsed"
      :title="state.railCollapsed ? '展开侧栏 Ctrl+\\' : '收起侧栏 Ctrl+\\'"
      :aria-label="state.railCollapsed ? '展开侧栏' : '收起侧栏'"
      @click="toggleRail"
    >
      <SidebarGlyph :collapsed="state.railCollapsed" :size="18" />
    </button>
  </nav>
</template>
