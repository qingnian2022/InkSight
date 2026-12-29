<script setup lang="ts">
import { computed, ref } from "vue";
import { activeTab, isUntitledPath, saveActive, state, toggleReadonly } from "../store";
import { checkForUpdates, updateState } from "../update";
import { openSettings } from "../settings";
import { pulse } from "../ui/motion";
import Icon from "./Icon.vue";

/** 左下角设置入口：和标题栏原入口一致，点击弹一下并打开设置 */
function onSettingsClick(event: MouseEvent) {
  pulse(event.currentTarget as Element | null);
  openSettings();
}

/** 版本号（构建时注入，不需要额外 IPC） */
const appVersion = ref("");

void import("@tauri-apps/api/app")
  .then((m) => m.getVersion())
  .then((v) => {
    appVersion.value = v;
  })
  .catch(() => {
    appVersion.value = "";
  });

const updateLabel = computed(() => {
  if (updateState.busy) return updateState.message || "更新中…";
  if (updateState.available) return `有新版本 v${updateState.available}`;
  return "检查更新";
});

const statusText = computed(() => {
  switch (state.saveState) {
    case "dirty":
      return "未保存";
    case "saving":
      return "保存中…";
    case "error":
      return "保存失败，点此重试";
    default:
      return "已保存";
  }
});

const dotClass = computed(() => (state.saveState === "saved" ? "" : state.saveState));
const chars = computed(() => state.charCount.toLocaleString("zh-CN"));
const isXlsx = computed(() => activeTab.value?.kind === "xlsx");

const xlsxSummary = computed(() => {
  const x = state.xlsx;
  if (!x) return "正在读取工作簿…";
  if (x.loading) return `工作表 ${x.sheetIndex}/${x.sheets} · 读取中…`;
  return `工作表 ${x.sheetIndex}/${x.sheets} · ${x.sheetName} · ${x.rows} 行 × ${x.cols} 列${
    x.truncated ? "（已截断）" : ""
  }`;
});

function formatSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const xlsxEditable = computed(() => state.xlsx?.editable !== false);
const xlsxStatusText = computed(() => {
  if (state.xlsx && !xlsxEditable.value) return "只读（宏保护）";
  return statusText.value;
});
const xlsxTitle = computed(() => {
  const x = state.xlsx;
  const size = x ? formatSize(x.size) : "";
  if (!xlsxEditable.value) {
    return `只读预览：为保护宏内容不写回原文件${size ? ` · ${size}` : ""}`;
  }
  return `点击立即保存写回原文件 Ctrl+S${size ? ` · ${size}` : ""} · ${x?.sheets ?? 0} 个工作表`;
});
const path = computed(() => {
  const full = state.activePath;
  if (!full) return "";
  // 未命名文档还没有磁盘路径，显示提示语而不是内部哨兵
  if (isUntitledPath(full)) return "未命名（保存后创建）";
  const root = state.root.replace(/[\\/]+$/, "");
  if (root && full.startsWith(root)) {
    return full.slice(root.length).replace(/^[\\/]+/, "");
  }
  return full;
});
</script>

<template>
  <footer class="statusbar" :class="{ dirty: state.saveState === 'dirty' }">
    <button
      class="status-settings"
      title="设置 Ctrl+,"
      aria-label="设置"
      aria-haspopup="dialog"
      @click="onSettingsClick"
    >
      <Icon name="settings" :size="14" aria-hidden="true" />
    </button>
    <span class="status-sep" />

    <button
      v-if="isXlsx"
      class="status-btn status-xlsx-ro"
      :class="{ readonly: !xlsxEditable }"
      :title="xlsxTitle"
      @click="xlsxEditable && saveActive()"
    >
      <span class="status-dot" :class="xlsxEditable ? dotClass : 'xstatus-ro'" />
      <span class="status-text" :class="{ error: state.saveState === 'error' }">
        {{ xlsxStatusText }}
      </span>
    </button>
    <button v-else class="status-btn" title="点击立即保存 Ctrl+S" @click="saveActive">
      <span class="status-dot" :class="dotClass" />
      <span class="status-text" :class="{ error: state.saveState === 'error' }">
        {{ statusText }}
      </span>
    </button>

    <span class="status-sep" />

    <button
      v-if="state.activePath && state.editorMode === 'source' && !isXlsx"
      class="status-btn readonly-btn"
      :title="state.readonly ? '切换为可编辑（Ctrl+Shift+E）' : '切换为只读（Ctrl+Shift+E）'"
      :aria-pressed="state.readonly"
      @click="toggleReadonly"
    >
      {{ state.readonly ? "只读" : "可编辑" }}
    </button>

    <div class="status-group grow">
      <template v-if="isXlsx">
        <span class="status-text xlsx-summary" :title="xlsxSummary">{{ xlsxSummary }}</span>
      </template>
      <template v-else>
        <span>{{ chars }} 字</span>
      </template>
      <template v-if="state.notice">
        <span>·</span>
        <span class="status-text notice" :title="state.notice">{{ state.notice }}</span>
      </template>
      <template v-else-if="state.error">
        <span>·</span>
        <span class="status-text error" :title="state.error">{{ state.error }}</span>
      </template>
    </div>

    <div class="status-group">
      <span v-if="path" class="path" :title="state.activePath">{{ path }}</span>
      <span v-if="path" class="status-sep" />
      <template v-if="isXlsx">
        <span>XLSX</span>
      </template>
      <template v-else-if="path">
        <span>行 {{ state.cursor.line }}，列 {{ state.cursor.col }}</span>
        <span class="status-sep" />
        <span>UTF-8</span>
        <span>LF</span>
      </template>
      <span v-if="appVersion" class="status-sep" />
      <span v-if="appVersion" class="ver">v{{ appVersion }}</span>
      <button
        class="status-btn update-btn"
        :class="{ busy: updateState.busy, hot: !!updateState.available }"
        :title="updateState.error || '检查是否有新版本'"
        :disabled="updateState.checking || updateState.busy"
        @click="checkForUpdates"
      >
        <span
          class="update-dot"
          :class="{ active: updateState.checking || updateState.busy, hot: !!updateState.available, err: !!updateState.error }"
        />
        {{ updateLabel }}
      </button>
    </div>
  </footer>
</template>