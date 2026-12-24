import { reactive } from "vue";

/** 界面设置：目前只保留设置弹窗的开关状态。 */
export const settingsStore = reactive({
  open: false,
});

export function openSettings() {
  settingsStore.open = true;
}

export function closeSettings() {
  settingsStore.open = false;
}