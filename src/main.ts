import { createApp } from "vue";
import { invoke } from "@tauri-apps/api/core";
import "md-editor-v3/lib/style.css";
import "md-editor-v3/lib/preview.css";
import "@xterm/xterm/css/xterm.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/acrylic.css";
import App from "./App.vue";
import { installBrowserLocks } from "./ui/browserLocks";

// 先关掉 WebView 自带的浏览器行为，再挂载应用
installBrowserLocks();

/**
 * 亚克力透明：Tauri 桌面端由 Rust 侧给窗口套上系统 Acrylic（背后是真实桌面/窗口）；
 * 成功时给 <html> 加 .acrylic-on 撤掉 CSS 兜底壁纸；失败（或浏览器 dev）保留壁纸。
 */
function initAcrylic() {
  if (!("__TAURI_INTERNALS__" in window)) return;
  document.documentElement.classList.add("is-tauri");

  const syncTheme = () => {
    const dark = document.documentElement.dataset.theme === "dark";
    void invoke("acrylic_set_theme", { dark }).catch(() => {});
  };

  void invoke<boolean>("acrylic_state")
    .then((on) => {
      document.documentElement.classList.toggle("acrylic-on", on === true);
      if (on) syncTheme();
    })
    .catch(() => {});

  // 深浅色切换时同步系统亚克力的着色
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
}

initAcrylic();

createApp(App).mount("#app");