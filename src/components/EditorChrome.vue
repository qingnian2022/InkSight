<script setup lang="ts">
import { state } from "../store";
import WidthPicker from "./WidthPicker.vue";
import Icon from "./Icon.vue";
</script>

<template>
  <div class="editor-chrome">
    <WidthPicker />
    <button
      class="md-tb-item md-tb-text editor-chrome-outline"
      :class="{ active: state.outlineOpen }"
      :aria-pressed="state.outlineOpen"
      title="大纲 Ctrl+Shift+O"
      aria-label="大纲"
      @click="state.outlineOpen = !state.outlineOpen"
    >
      <Icon name="outline" :size="16" />
      <span class="md-tb-label">大纲</span>
    </button>
  </div>
</template>