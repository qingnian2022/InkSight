<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { openConfirm } from "../ui/confirmPrompt";
import { popIn, pulse, veilSwitch } from "../ui/motion";
import {
  ACCENT_THEMES,
  accentSwatch,
  notify,
  openAccountDialog,
  setAccent,
  setTheme,
  state,
} from "../store";
import { closeSettings, settingsStore } from "../settings";
import Icon from "./Icon.vue";
import SyncMenu from "./SyncMenu.vue";

const cardEl = ref<HTMLElement | null>(null);
let lastFocus: HTMLElement | null = null;

/** 卡片内可聚焦控件（排除隐藏元素与禁用项） */
function focusableInCard(): HTMLElement[] {
  const card = cardEl.value;
  if (!card) return [];
  return Array.from(
    card.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.offsetParent !== null);
}

/** 把笔记里引用本地小图的地址转成内嵌 base64：同步到别的机器也能显示 */
async function repairImages() {
  if (!state.root) {
    notify("先打开一个知识库");
    return;
  }
  const ok = await openConfirm({
    title: "修复图片引用",
    message: "把较小的图片保存进文档？",
    detail: "小于 512 KB 的图片会直接保存到文档中，同步到其他设备也能正常显示；较大的图片保持不变。此操作会修改笔记文件。",
    okText: "开始修复",
  });
  if (!ok) return;
  try {
    const report = await invoke<{
      filesScanned: number;
      imagesFound: number;
      inlined: number;
      skippedLarge: number;
      missing: number;
      filesChanged: number;
    }>("repair_images", { vault: state.root, maxBytes: 512 * 1024 });
    notify(
      `已保存 ${report.inlined} 张 · 跳过 ${report.skippedLarge} 张大图 · 缺失 ${report.missing} 张`,
    );
  } catch (err) {
    notify(String(err));
  }
}

/**
 * 设置：外观 / 文档修复 / 同步 / 账号。
 */
function onKey(event: KeyboardEvent) {
  if (!settingsStore.open || state.accountOpen) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeSettings();
    return;
  }
  if (event.key !== "Tab") return;
  // 焦点留在设置卡片内循环
  const card = cardEl.value;
  if (!card) return;
  const items = focusableInCard();
  if (!items.length) {
    event.preventDefault();
    card.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === card || active === first || !card.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !card.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

/** 账号弹窗层级已抬到设置之上（4600 > 4500），可以叠着打开，关掉后回到设置 */
function manageAccount() {
  openAccountDialog();
}

onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));

// 打开设置：记录来源焦点、移入卡片、卡片上浮弹入；关闭时把焦点还回去
watch(
  () => settingsStore.open,
  async (open) => {
    if (open) {
      lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      await nextTick();
      popIn(cardEl.value);
      cardEl.value?.focus();
    } else if (lastFocus) {
      const target = lastFocus;
      lastFocus = null;
      if (document.contains(target)) target.focus();
    }
  },
);

/** 切换深浅色：先用柔光遮罩盖住，再换色淡出（anime.js） */
function pickTheme(theme: "light" | "dark") {
  if (state.theme === theme) return;
  veilSwitch(() => setTheme(theme));
}

/** 切换主题色：点在色点上弹一下（anime.js） */
function pickAccent(key: (typeof ACCENT_THEMES)[number]["key"], event: MouseEvent) {
  pulse(event.currentTarget as Element | null);
  setAccent(key);
}
</script>

<template>
  <div v-if="settingsStore.open" class="settings-mask" @pointerdown.self="closeSettings">
    <div
      ref="cardEl"
      class="settings-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      tabindex="-1"
    >
      <header class="settings-head">
        <h2 id="settings-title" class="settings-title">设置</h2>
        <button type="button" class="tool-btn" title="关闭" aria-label="关闭设置" @click="closeSettings">
          <Icon name="close" :size="14" aria-hidden="true" />
        </button>
      </header>

      <div class="settings-body">
      <section class="settings-sec">
        <h3>外观</h3>

        <div class="settings-row">
          <div class="settings-row-text">
            <span>主题</span>
            <small>浅色或深色，作用于整个界面</small>
          </div>
          <div class="settings-seg" role="group" aria-label="深浅色主题">
            <button
              type="button"
              :class="{ on: state.theme === 'light' }"
              :aria-pressed="state.theme === 'light'"
              @click="pickTheme('light')"
            >浅色</button>
            <button
              type="button"
              :class="{ on: state.theme === 'dark' }"
              :aria-pressed="state.theme === 'dark'"
              @click="pickTheme('dark')"
            >深色</button>
          </div>
        </div>

        <div class="settings-row">
          <div class="settings-row-text">
            <span>主题色</span>
            <small>用于选中项、开关和主要按钮</small>
          </div>
          <div class="settings-dots" role="group" aria-label="主题色">
            <button
              v-for="theme in ACCENT_THEMES"
              :key="theme.key"
              type="button"
              class="settings-dot"
              :class="{ on: state.accent === theme.key }"
              :style="{ '--swatch': accentSwatch(theme.key) }"
              :title="theme.label"
              :aria-label="`主题色：${theme.label}`"
              :aria-pressed="state.accent === theme.key"
              @click="pickAccent(theme.key, $event)"
            />
          </div>
        </div>
      </section>

      <section class="settings-sec">
        <h3>文档修复</h3>
        <div class="settings-row">
          <div class="settings-row-text">
            <span>图片引用</span>
            <small>把较小图片保存进文档，同步到其他设备也能显示</small>
          </div>
          <button type="button" class="settings-btn" @click="repairImages">开始修复</button>
        </div>
      </section>

      <section class="settings-sec">
        <h3>同步</h3>
        <SyncMenu inline />
      </section>

      <section class="settings-sec">
        <h3>账号</h3>
        <div class="settings-row static">
          <div class="settings-row-text">
            <span>{{ state.serverToken ? state.serverUsername || state.serverEmail : "未登录" }}</span>
            <small>{{ state.serverToken ? "已登录，服务器同步可用" : "登录后可用服务器同步" }}</small>
          </div>
          <button class="settings-btn" @click="manageAccount">管理账号…</button>
        </div>
      </section>
      </div>
    </div>
  </div>
</template>
