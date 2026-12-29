/**
 * 开发预览入口（浏览器里看 UI 用，不参与 tauri 构建）：
 *   npx vite 后访问 /preview.html
 *   ?theme=dark 深色   ?outline=1 大纲   ?novault=1 空库
 *   ?menu=1 打开右键菜单（真实事件链路）：
 *     无 target  → 编辑器内（编辑动作菜单）
 *     target=body        → 应用菜单
 *     target=file        → 目录树文件节点菜单
 *     target=dir         → 目录树文件夹节点菜单
 *     target=tree-empty  → 目录树空白区域菜单
 *   ?prompt=1 命名弹窗   ?scroll=1 滚到底
 */
import { createApp, h } from "vue";
import App from "./App.vue";
import { setAutoSave, setEditorWidth, state } from "./store";
import { openNamePrompt } from "./ui/namePrompt";
import { openTemplatePicker } from "./ui/templatePicker";
import { openImageLightbox } from "./ui/imageLightbox";
import { getPmCtx } from "./editor/pmCtxRef";
import { insertAtBoundary, runTableCmd } from "./editor/tableCmds";
import type { SyncStatus } from "./api";
import { editorViewCtx } from "@milkdown/core";
import { NodeSelection, TextSelection } from "@milkdown/prose/state";
// 直接拿 ProseMirror 视图实例做编程式选区（绕开 headless 无法真实点击的限制）

import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/acrylic.css";
import "./styles/xlsx.css";

const q = new URLSearchParams(location.search);
// 把运行时错误写进 title，headless dump-dom 可以直接读
window.addEventListener("error", (e) => {
  document.title = "ERR:" + e.message + " | " + (e.error?.stack ?? "").slice(0, 1600);
});
window.addEventListener("unhandledrejection", (e) => {
  document.title = "REJ:" + String((e as PromiseRejectionEvent).reason);
});
const dark = q.get("theme") === "dark";
localStorage.setItem("md-rust.theme", dark ? "dark" : "light");
document.documentElement.dataset.theme = dark ? "dark" : "light";

// ?ctx=1 —— 打开文件右键菜单（目检「存为模板」）
if (q.get("ctx") === "1") {
  setTimeout(() => {
    const rows = [...document.querySelectorAll<HTMLElement>(".tree-row")];
    const row = rows.find((r) => r.dataset.path && !r.classList.contains("dir"));
    row?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 210, clientY: 300 }),
    );
  }, 1500);
}

// ?wp=1 —— 展开列宽菜单（目检 fixed 定位）
if (q.get("wp") === "1") {
  setTimeout(() => {
    (document.querySelector<HTMLElement>(".wp-btn") ?? null)?.click();
  }, 1600);
}

// ?ovf=1 —— 把富文本工具栏压窄并展开 ⋯ 溢出菜单（目检）
if (q.get("ovf") === "1") {
  setTimeout(() => {
    const inner = document.querySelector<HTMLElement>(".top-bar-inner");
    const bar = inner?.parentElement as HTMLElement | null;
    if (bar) bar.style.width = "420px";
    setTimeout(() => (document.querySelector<HTMLElement>(".toolbar-more") ?? null)?.click(), 300);
  }, 1600);
}

// ?tpl=1 —— 打开模板选择器；?lightbox=1 —— 打开图片灯箱
if (q.get("tpl") === "1") {
  setTimeout(() => {
    void openTemplatePicker(state.root);
  }, 600);
}
if (q.get("lightbox") === "1") {
  setTimeout(() => {
    openImageLightbox(
      "data:image/svg+xml;utf8," +
        encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" rx="12" fill="#e8e8ec"/><text x="320" y="190" text-anchor="middle" font-size="22" fill="#86868b">示例图片</text></svg>`,
        ),
      "示例图注（读取 alt 文本）",
    );
  }, 600);
}

// ?accent=%230f5a8a —— 临时换主色，用于候选配色对比；不落盘
const accent = q.get("accent");
if (accent) document.documentElement.style.setProperty("--accent", decodeURIComponent(accent));
// ?at=purple|blue|pink —— 主题色（正式 token 体系），?acmenu=1 打开选择器弹层
const at = q.get("at");
if (at === "purple" || at === "blue" || at === "pink") {
  // 同时写 localStorage，App 的 init() 会按正式链路再应用一次
  localStorage.setItem("md-rust.accent", at);
  document.documentElement.dataset.accent = at;
  state.accent = at;
}
if (q.get("acmenu") === "1") {
  setTimeout(() => {
    document.querySelector<HTMLElement>(".accent-picker .tool-btn")?.click();
  }, 1600);
}
// ?hr=1 —— 在正文插一条 <hr>，用于目检 Markdown 分隔线样式
if (q.get("hr") === "1") {
  setTimeout(() => {
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) return;
    const title = pm.querySelector("h2");
    const hr = document.createElement("hr");
    title?.after(hr);
  }, 2600);
}

// ?whitescan=1 —— 暗色下扫描仍为纯白底的元素，定位漏映射的容器
if (q.get("whitescan") === "1") {
  setTimeout(() => {
    const hits: string[] = [];
    document.querySelectorAll<HTMLElement>("body *").forEach((el) => {
      const bg = getComputedStyle(el).backgroundColor;
      if (bg === "rgb(255, 255, 255)" && el.clientWidth > 0 && el.clientHeight > 0) {
        const id = el.className && typeof el.className === "string"
          ? el.tagName.toLowerCase() + "." + el.className.split(/\s+/).slice(0, 2).join(".")
          : el.tagName.toLowerCase();
        if (!hits.includes(id)) hits.push(id);
      }
    });
    document.title = "WHITE(" + hits.length + "): " + hits.slice(0, 14).join(" ; ");
  }, 2600);
}
if (q.get("cssprobe") === "1") {
  setTimeout(() => {
    const cs = getComputedStyle(document.documentElement);
    const get = (k: string) => cs.getPropertyValue(k).trim();
    const bg = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      return el ? getComputedStyle(el).backgroundColor : "none";
    };
    const div = document.querySelector<HTMLElement>(".md-tb-divider");
    const divCss = div ? getComputedStyle(div) : null;
    document.title = [
      "theme=" + document.documentElement.dataset.theme,
      "accent=" + document.documentElement.dataset.accent,
      "accentVar=" + get("--accent"),
      "surface=" + get("--surface"),
      "canvas=" + get("--canvas"),
      "text=" + get("--text-primary"),
      "titlebar=" + get("--titlebar-bg"),
      "| el.sidebar=" + bg(".sidebar"),
      "el.main=" + bg(".main"),
      "el.pm=" + bg(".ProseMirror"),
      "el.titlebar=" + bg(".titlebar"),
      "el.statusbar=" + bg(".statusbar"),
      "dividerH=" + (divCss?.height ?? "none"),
      "dividerBg=" + (divCss?.backgroundImage ?? "none").slice(0, 120),
    ].join(" ");
  }, 2500);
}

const doc = `# 写作工作台

把碎片记下来，再慢慢长出结构。这个知识库就是一个普通文件夹，没有数据库，也没有锁定格式。

## 今天的想法

- **先写，再整理**：不要在写第一段的时候就想目录
- 引用要能追溯来源，链接比摘要更可靠

## 加粗兼容回归（dev-preview）

**标题。**后面紧跟正文，这是中文标点闭合的失败形态。

**为什么不推荐 **这种星号内侧带空格的写法也要能加粗。

＊＊全角星号＊＊来自导出工具，也应显示为加粗。

**<font style="color:rgb(16, 188, 97);">彩色前半</font>****<font style="color:rgb(16, 188, 97);">彩色后半</font>**这是被彩色标签切开的加粗。

**卸载（unmount）\`Continuation\`**回来继续执行，跨行内代码也要加粗。

**<font style="color:rgb(16, 188, 97);">这个角色就是 Orchestrator（编排</font>****<font style="color:rgb(16, 188, 97);">）。</font>**

> 写作不是表达已经想清楚的东西，而是想清楚的过程。

## 素材

| 主题 | 来源 | 状态 |
|---|---|---|
| 卡片笔记 | 《How to Take Smart Notes》 | 在读 |
| 认知负荷 | Nielsen Norman Group | 已读 |

\`\`\`ts
type Note = { id: string; title: string };

export function wordCount(note: Note) {
  return note.title.length;
}
\`\`\`
`;

state.root = "D:/Notes/知识库";
state.tree = [
  { name: "写作", path: "D:/Notes/知识库/写作", isDir: true, children: [
    { name: "写作工作台", path: "D:/Notes/知识库/写作/写作工作台.md", isDir: false },
    { name: "卡片笔记法", path: "D:/Notes/知识库/写作/卡片笔记法.md", isDir: false },
  ]},
  { name: "读书清单", path: "D:/Notes/知识库/读书清单.md", isDir: false },
];
state.expanded = new Set(["D:/Notes/知识库/写作"]);
state.tabs = [
  { path: "D:/Notes/知识库/写作/写作工作台.md", name: "写作工作台", content: doc, dirty: true },
];
state.activePath = "D:/Notes/知识库/写作/写作工作台.md";
state.readonly = false;
state.editorMode = "rich";
state.charCount = 684;
state.saveState = "dirty";

// ?a=1 —— A 方案样张：嵌套目录 / 置顶 / 搜索 / 各类正文块一次看全
if (q.get("a") === "1") {
  const root = "D:/Notes/知识库";
  const aDoc = `# 写作工作台

把碎片记下来，再慢慢长出结构。这个知识库就是一个普通文件夹，**没有数据库**，也没有锁定格式；光标停在哪一行，哪一行才显示 \`Markdown\` 源码。

写作不是表达已经想清楚的东西，而是想清楚的过程。你可以用 [卡片笔记法](${root}/写作/卡片笔记法.md) 把想法连成网，也可以随手标一个值得回看的短语，再把 ~~已经过时的旧结论~~ 划掉。

## 今天的想法

- **先写，再整理**：不要在写第一段的时候就想目录
  - 先把脑子里的话全部倒出来，不评判
  - 回头再给每一段起一个能当标题的句子
- 引用要能追溯来源，链接比摘要更可靠。
- 一张卡片只讲一件事，标题写成一句完整的话。

### 先把入口收窄

1. 每天只开一个工作台，把当天所有碎片都丢进去。
2. 晚上花 10 分钟，把碎片拆成独立的卡片笔记。
3. 每周回顾一次，把相关的卡片连成一篇长文。

## 待办与清单

- [x] 把「写作工作台」的骨架搭起来
- [ ] 整理《卡片笔记法》的三条核心原则
  - [x] 原子化：一张卡片只留一个想法
  - [ ] 建立索引：给每张卡片一个明确标题
- [ ] 把下周的三个选题排进日历

> 写作不是表达已经想清楚的东西，而是想清楚的过程。

> [!TIP] 发布前检查
> 确认 version 已改、tag 已推。

> [!WARNING] 注意
> 粘贴外部 Markdown 时，全角星号与反引号包裹的加粗会被自动修正。

> [!NOTE] 说明
> 普通说明块，带一行正文。

> [!FOLD] 附属资料
> 这里是被折叠的内容，点右侧箭头收起。

## 素材表

| 主题 | 来源 | 状态 | 备注 |
|---|---|---|---|
| 卡片笔记 | 《How to Take Smart Notes》 | 在读 | 重点看第 2 章 |
| 认知负荷 | Nielsen Norman Group | 已读 | 整理成 3 张卡片 |

## 代码块

\`\`\`ts
type Note = { id: string; title: string };

export function wordCount(note: Note) {
  return note.title.trim().length;
}
\`\`\`
`;
  const file = (dir: string, name: string) => ({ name, path: `${root}/${dir}/${name}.md`, isDir: false });
  const pinnedDoc = file("写作", "写作工作台");
  const pinnedRead = file("读书笔记", "2026 阅读清单");
  state.root = root;
  state.pinned = [pinnedDoc.path, pinnedRead.path];
  state.tree = [
    { name: "置顶", path: "::pinned::", isDir: true, isVirtual: true, children: [pinnedDoc, pinnedRead] },
    { name: "写作", path: `${root}/写作`, isDir: true, children: [
      file("写作", "写作工作台"),
      file("写作", "卡片笔记法"),
      file("写作", "长期主义与复利"),
      file("写作", "每日复盘"),
    ]},
    { name: "读书笔记", path: `${root}/读书笔记`, isDir: true, children: [
      file("读书笔记", "2026 阅读清单"),
      file("读书笔记", "《如何阅读一本书》摘录"),
      file("读书笔记", "认知负荷与写作"),
    ]},
    { name: "项目", path: `${root}/项目`, isDir: true, children: [
      { name: "设计系统", path: `${root}/项目/设计系统`, isDir: true, children: [
        file("项目/设计系统", "色彩与材质规范"),
        file("项目/设计系统", "组件清单"),
      ]},
      file("项目", "Inksight 迭代日志"),
    ]},
    { name: "灵感收集", path: `${root}/灵感收集`, isDir: true, children: [file("灵感收集", "碎片想法")] },
    { name: "归档", path: `${root}/归档`, isDir: true, children: [file("归档", "旧版笔记")] },
  ];
  state.expanded = new Set([
    "::pinned::",
    `${root}/写作`,
    `${root}/读书笔记`,
    `${root}/项目`,
    `${root}/项目/设计系统`,
  ]);
  state.tabs = [
    { path: pinnedDoc.path, name: "写作工作台", content: aDoc, dirty: false, base: aDoc },
    { path: pinnedRead.path, name: "2026 阅读清单", content: "# 2026 阅读清单\n", dirty: false },
  ];
  state.activePath = pinnedDoc.path;
  state.saveState = "saved";
  state.charCount = aDoc.replace(/\s+/g, "").length;
}

// ?quotedoc=1 —— 含 `> > 嵌套引用` 的文档，验证打开即拍平
if (q.get("quotedoc") === "1") {
  const md = ["# 引用用例", "", "> 外层引用", ">", "> > 内层引用", "> > 内层第二行", "", "收尾段落。", ""].join("\n");
  state.tabs = [
    { path: "D:/Notes/知识库/写作/quote.md", name: "quote", content: md, dirty: false },
  ];
  state.activePath = "D:/Notes/知识库/写作/quote.md";
}

// ?colordoc=1 —— 含嵌套 <font> 的历史文档，验证是否被拍平
if (q.get("colordoc") === "1") {
  const md = [
    "# 颜色用例",
    "",
    '<font style="color:#262626"><font style="color:#262626"><font style="color:#ffc21c">测试后无问题。</font></font></font>',
    "",
    "普通段落收尾。",
    "",
  ].join("\n");
  state.tabs = [
    { path: "D:/Notes/知识库/写作/color.md", name: "color", content: md, dirty: false },
  ];
  state.activePath = "D:/Notes/知识库/写作/color.md";
}

// ?outlinedoc=1 —— 多标题长文，用来测大纲跳转落点
if (q.get("outlinedoc") === "1") {
  const parts: string[] = [];
  for (let i = 1; i <= 6; i += 1) {
    parts.push(`## 章节 ${i}`, "");
    for (let j = 1; j <= 8; j += 1) parts.push(`第 ${i}-${j} 段正文，用来撑高内容，验证大纲跳转的落点。`, "");
  }
  parts.push("## 末尾章节", "", "最后一段。", "");
  state.tabs = [
    { path: "D:/Notes/知识库/写作/outline.md", name: "outline", content: parts.join("\n"), dirty: false },
  ];
  state.activePath = "D:/Notes/知识库/写作/outline.md";
}

// ?callout=1 —— 用提示块样张替换当前文档（目检 > [!TIP] 渲染）
if (q.get("callout") === "1") {
  const md = [
    "# 提示块样张",
    "",
    "> [!TIP] 发布前检查",
    "> 确认 version 已改、tag 已推。",
    "",
    "> [!WARNING]",
    "",
    "> [!NOTE] 说明",
    "> 普通说明块，带一行正文。",
    "",
    "> /[!NOTE] 斜杠残留也能识别",
    "> 这一行测试斜杠菜单残留字符。",
    "",
    "> 11[!NOTE]",
    "",
    "> 普通引用，不带标记。",
    "",
    "> [!FOLD] 附属资料",
    "> 这里是被折叠的内容，点右侧箭头收起。",
    "",
    "1. 第一项",
    "2. 第二项",
    "3. 第三项",
    "",
    "1. 项1",
    "2. 项2",
    "3. 项3",
    "4. 项4",
    "5. 项5",
    "6. 项6",
    "7. 项7",
    "8. 项8",
    "9. 项9",
    "10. 项10",
    "11. 项11",
    "12. 项12",
    "",
    "## 中段标题",
    "",
    "中间一段正文，用来把后面的标题推远，方便验证大纲跳转落点。",
    "",
    "## 可折叠的标题",
    "",
    "这一段应该被折叠起来。",
    "",
  ].join("\n");
  state.tabs = [
    { path: "D:/Notes/知识库/写作/callout.md", name: "callout", content: md, dirty: false },
  ];
  state.activePath = "D:/Notes/知识库/写作/callout.md";
}

createApp({ render: () => h(App) }).mount("#app");

// —— 以下都要在 mount 之后执行 ——

/** 在指定元素上派发真实的 contextmenu，走 App.vue 的完整分发逻辑 */
function fireAt(el: Element | null, offsetX = 40, offsetY = 12) {
  if (!el) return;
  const rect = el.getBoundingClientRect();
  el.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + offsetX),
      clientY: Math.round(rect.top + offsetY),
    }),
  );
}

if (q.get("outline") === "1") state.outlineOpen = true;
if (q.get("as") === "0") setAutoSave(false);
if (q.get("new") === "1") {
  state.tabs.unshift({ path: "::untitled-1", name: "未命名", content: "", dirty: true });
  state.activePath = "::untitled-1";
  state.saveState = "dirty";
  state.charCount = 0;
  setTimeout(() => {
    void openNamePrompt({
      title: "保存新文档",
      initial: "未命名",
      confirmText: "保存",
      folder: "D:/Notes/知识库/写作",
    });
  }, 1600);
}
if (q.get("mode") === "source") {
  state.editorMode = "source";
  state.readonly = true;
}
if (q.get("wp") === "1") {
  setTimeout(() => {
    document.querySelector<HTMLButtonElement>(".wp-btn")?.click();
  }, 1500);
}
// ?hd=1 —— 打开顶栏「标题」下拉（Crepe 监听 pointerdown，不能用 click()）
if (q.get("hd") === "1") {
  const tryHd = (n: number) => {
    const btn = document.querySelector<HTMLElement>(".top-bar-heading-button");
    if (!btn) {
      if (n > 0) setTimeout(() => tryHd(n - 1), 400);
      return;
    }
    btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  };
  tryHd(30);
}
// ?tb=1 —— 表格交互诊断：NodeSelection（点击单元格后的真实状态）→ 插行 →
// 边界插列 → 删行，逐步报告命令是否真实生效
if (q.get("tb") === "1") {
  setTimeout(() => {
    const cell = document.querySelector<HTMLElement>(".milkdown-table-block tbody td");
    if (!cell) {
      const p = document.createElement("pre");
      p.textContent = "no table cell found";
      p.style.cssText = "position:fixed;right:6px;bottom:30px;background:#fff;color:#000;font:11px monospace;padding:4px;z-index:99999;border:1px solid #ccc";
      document.body.appendChild(p);
      return;
    }

    const blockEl = () => document.querySelector(".milkdown-table-block");
    const rowsIn = () => blockEl()?.querySelectorAll("tbody tr").length ?? -1;
    const colsIn = () => blockEl()?.querySelector("tr")?.children.length ?? -1;
    const results: string[] = [];

    const finish = () => {
      // 截图用：把光标真实放进第一个数据单元格（DOM 选区 + 输入），
      // 让工具条与「+」插入点走完整显示链路
      setTimeout(() => {
        const para = document.querySelector<HTMLElement>(".milkdown-table-block tbody tr:nth-child(2) td p");
        const pmEl = document.querySelector<HTMLElement>(".ProseMirror");
        pmEl?.focus();
        if (para) {
          const range = document.createRange();
          range.setStart(para.firstChild ?? para, 0);
          range.collapse(true);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          document.execCommand("insertText", false, "测");
        }
        setTimeout(() => {
          const tbEl = document.querySelector<HTMLElement>(".tbl-toolbar");
          results.push(
            "toolbar=" + (tbEl ? "shown" : "none") + " plus=" + document.querySelectorAll(".tbl-plus").length,
          );
          const probe = document.createElement("pre");
          probe.id = "tb-probe";
          probe.textContent = results.join("\n");
          probe.style.cssText = "position:fixed;left:6px;bottom:30px;background:#fff;color:#000;font:10px monospace;padding:4px;z-index:99999;border:1px solid #ccc;white-space:pre-wrap;max-width:560px";
          document.body.appendChild(probe);
        }, 1600);
      }, 200);
    };

    // 步骤 3：删行（先把光标放进第 2 个数据行单元格，再删当前行 -1）
    const step3 = () => {
      const view = getPmCtx()?.get(editorViewCtx);
      const cell2 = document.querySelector<HTMLElement>(
        ".milkdown-table-block tbody tr:nth-child(3) td, .milkdown-table-block tbody tr:nth-child(3) th",
      );
      if (!view || !cell2) {
        results.push("delRow=skip(no-view-or-cell)");
        finish();
        return;
      }
      const inner = view.posAtDOM(cell2, 0);
      view.dispatch(
        view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(inner), 1)),
      );
      const before = rowsIn();
      const ok = runTableCmd("delRow");
      setTimeout(() => {
        const after = rowsIn();
        results.push("delRow=" + String(ok) + " rows=" + before + "->" + after + (after < before ? " OK" : " 未生效"));
        finish();
      }, 400);
    };

    // 步骤 2b：第 1 个数据行之前插行（行边界「+」路径）
    const step2b = () => {
      const before = rowsIn();
      const ok = insertAtBoundary("row", 1);
      setTimeout(() => {
        const after = rowsIn();
        results.push("boundaryRow=" + String(ok) + " rows=" + before + "->" + after + (after > before ? " OK" : " 未生效"));
        step3();
      }, 400);
    };

    // 步骤 2：第 1 列左侧插列（边界「+」路径）
    const step2 = () => {
      const before = colsIn();
      const ok = insertAtBoundary("col", 1);
      setTimeout(() => {
        const after = colsIn();
        results.push("boundaryCol=" + String(ok) + " cols=" + before + "->" + after + (after > before ? " OK" : " 未生效"));
        step2b();
      }, 400);
    };

    // 步骤 1：把选区改成 NodeSelection（复刻 Crepe 点击单元格后的状态），再插行
    const step1 = () => {
      const view = getPmCtx()?.get(editorViewCtx);
      if (!view) {
        results.push("no-pm-view");
        finish();
        return;
      }
      const inner = view.posAtDOM(cell, 0);
      const $pos = view.state.doc.resolve(inner);
      const cellStart = $pos.before($pos.depth);
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, cellStart)));
      const before = rowsIn();
      const ok = runTableCmd("rowAfter");
      setTimeout(() => {
        const after = rowsIn();
        results.push("nodeSelRowAfter=" + String(ok) + " rows=" + before + "->" + after + (after > before ? " OK" : " 未生效"));
        step2();
      }, 400);
    };

    step1();
  }, 2600);
}

// ?tb=2 —— 表格诊断第二组：删列、删表格
if (q.get("tb") === "2") {
  setTimeout(() => {
    const results: string[] = [];
    const blockEl = () => document.querySelector(".milkdown-table-block");
    const colsIn = () => blockEl()?.querySelector("tr")?.children.length ?? -1;

    const finish = () => {
      const probe = document.createElement("pre");
      probe.id = "tb-probe";
      probe.textContent = results.join("\n");
      probe.style.cssText = "position:fixed;left:6px;bottom:30px;background:#fff;color:#000;font:10px monospace;padding:4px;z-index:99999;border:1px solid #ccc;white-space:pre-wrap;max-width:560px";
      document.body.appendChild(probe);
    };

    const putCursor = (rowIdx: number, colIdx: number) => {
      const view = getPmCtx()?.get(editorViewCtx);
      const cell = blockEl()?.querySelectorAll("tr")[rowIdx]?.children[colIdx] as HTMLElement | undefined;
      if (!view || !cell) return false;
      const inner = view.posAtDOM(cell, 0);
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(inner), 1)));
      return true;
    };

    // 步骤 1：删列（光标在第 1 数据行第 1 列 → 删列 -1）
    const step1 = () => {
      putCursor(2, 1);
      const before = colsIn();
      const ok = runTableCmd("delCol");
      setTimeout(() => {
        const after = colsIn();
        results.push("delCol=" + String(ok) + " cols=" + before + "->" + after + (after < before ? " OK" : " 未生效"));
        step2();
      }, 400);
    };

    // 步骤 2：删表格（表格整体移除）
    const step2 = () => {
      putCursor(2, 1);
      const ok = runTableCmd("delTable");
      setTimeout(() => {
        const gone = !blockEl();
        results.push("delTable=" + String(ok) + " removed=" + String(gone) + (gone ? " OK" : " 未生效"));
        finish();
      }, 400);
    };

    step1();
  }, 2600);
}

// ?sync=ok|dirty|conflict|error|unset —— 同步面板状态演示（浏览器预览 mock）
const syncState = q.get("sync");
if (syncState) {
  const base: SyncStatus = {
    installed: true,
    initialized: true,
    hasRemote: true,
    remote: "https://gitee.com/hao-zhangjian/notes.git",
    branch: "main",
    dirty: false,
    ahead: 0,
    behind: 0,
    conflicted: false,
  };
  if (syncState === "dirty") {
    base.dirty = true;
    base.ahead = 1;
  } else if (syncState === "conflict") {
    base.conflicted = true;
  } else if (syncState === "unset") {
    base.initialized = false;
    base.hasRemote = false;
    base.remote = "";
  }
  state.syncStatus = base;
  if (syncState === "error") {
    state.syncError = true;
    state.syncMessage = "推送失败：远程仓库拒绝访问，请检查地址与登录状态";
  } else if (syncState === "conflict") {
    state.syncMessage = "同步冲突：两台机器改动了同一篇文档";
  } else if (syncState === "ok") {
    state.syncAt = Date.now() - 40_000;
    state.syncMessage = "已同步：提交 1 个文件并推送";
  } else if (syncState === "dirty") {
    state.syncAt = Date.now() - 3_600_000;
  }
  setTimeout(() => {
    const pill = document.querySelector<HTMLElement>(".sync-pill");
    pill?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    pill?.click();
  }, 1500);
}

// ?wpk=narrow|standard|wide|full —— 挂载前直接切列宽，验证宽度真实生效
const wpk = q.get("wpk");
if (wpk === "narrow" || wpk === "wide" || wpk === "full") setEditorWidth(wpk);
if (q.get("novault") === "1") {
  state.root = ""; state.tree = []; state.tabs = []; state.activePath = "";
  state.charCount = 0; state.saveState = "saved";
}

if (q.get("menu") === "1") {
  const target = q.get("target") ?? "";
  if (target === "body") {
    fireAt(document.querySelector(".main"), 200, 60);
  } else if (target === "file") {
    fireAt(document.querySelector('.tree-row[data-path$="读书清单.md"]'));
  } else if (target === "dir") {
    fireAt(document.querySelector('.tree-row[data-path$="知识库/写作"]'));
  } else if (target === "tree-empty") {
    fireAt(document.querySelector(".tree"), 60, 320);
  } else {
    // 编辑器内：ProseMirror 可能异步挂载，轮询等待
    const tryDispatch = (n: number) => {
      const pm = document.querySelector(".ProseMirror");
      if (!pm) {
        if (n > 0) setTimeout(() => tryDispatch(n - 1), 400);
        return;
      }
      fireAt(pm, 200, 120);
    };
    tryDispatch(30);
  }
}

if (q.get("prompt") === "1") {
  void openNamePrompt({ title: "新建文档", initial: "未命名" });
}

if (q.get("scroll") === "1") {
  setTimeout(() => {
    const el = document.querySelector(".milkdown") as HTMLElement | null;
    if (el) el.scrollTop = el.scrollHeight;
  }, 1600);
}

setInterval(() => { state.error = ""; if (state.saveState === "error") state.saveState = "dirty"; }, 400);

/* ---------- 表格自检钩子（仅 dev-preview，不影响应用） ---------- */

/** ?tbl=1：光标进表格 → 工具条出现 → 点「中」→ 单元格居中 + markdown 写出对齐标记 */
if (q.get("tbl") === "1") {
  setTimeout(async () => {
    const { serializerCtx } = await import("@milkdown/core");
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    if (!ctx) {
      document.title = "TBL NO_CTX";
      return;
    }
    const view = ctx.get(editorViewCtx) as any;
    let tablePos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (n.type.name === "table" && tablePos < 0) {
        tablePos = pos;
        return false;
      }
      return true;
    });
    if (tablePos < 0) {
      document.title = "TBL NO_TABLE";
      return;
    }
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(tablePos + 4))));
    view.focus();
    await new Promise((r) => setTimeout(r, 200));
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((r) => setTimeout(r, 600));

    const toolbar = document.querySelector(".tbl-toolbar");
    const centerBtn = Array.from(document.querySelectorAll(".tbl-btn")).find(
      (b) => (b.textContent || "").trim() === "中",
    ) as HTMLElement | undefined;
    centerBtn?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    centerBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 400));

    const readStyled = () => {
      const cell = document.querySelector(".milkdown-table-block table th, .milkdown-table-block table td") as HTMLElement | null;
      return !!cell && (cell.getAttribute("style") || "").indexOf("center") >= 0;
    };
    const clickStyled = readStyled();
    const tc = await import("./editor/tableCmds");
    const directOk = tc.setTableAlign("center");
    await new Promise((r) => setTimeout(r, 300));
    const styled = readStyled();
    const ser = ctx.get(serializerCtx) as any;
    const md: string = ser(view.state.doc);
    const mdOk = /:\s*-{2,}\s*:/.test(md);
    document.title = `TBL ${toolbar && centerBtn && styled && mdOk ? "PASS" : "FAIL"} click=${clickStyled} direct=${directOk} styled=${styled} md=${mdOk}`;
  }, 2600);
}

/** ?tbldel=1：数据行可一路删到只剩表头；再删无效；表头表仍可序列化/回读 */
if (q.get("tbldel") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { serializerCtx } = await import("@milkdown/core");
    const ctx = getPmCtx() as any;
    if (!ctx) {
      document.title = "TBDEL NO_CTX";
      return;
    }
    const view = ctx.get(editorViewCtx) as any;
    const tcmd = await import("./editor/tableCmds");

    const findTable = () => {
      let pos = -1;
      let node: any = null;
      view.state.doc.descendants((n: any, p: number) => {
        if (n.type.name === "table" && pos < 0) {
          pos = p;
          node = n;
          return false;
        }
        return true;
      });
      return { pos, node };
    };
    const caretRow = (rowIndex: number) => {
      const { pos, node } = findTable();
      let rowStart = -1;
      let rowNode: any = null;
      node.forEach((r: any, at: number, index: number) => {
        if (index === rowIndex) {
          rowStart = pos + 1 + at;
          rowNode = r;
        }
      });
      if (!rowNode) return false;
      let target = -1;
      rowNode.descendants((child: any, cp: number) => {
        if (target < 0 && child.isTextblock) target = rowStart + 1 + cp + 1;
        return target < 0;
      });
      if (target < 0) return false;
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(target), 1)));
      return true;
    };

    const first = findTable();
    if (!first.node) {
      document.title = "TBDEL NO_TABLE";
      return;
    }
    const startRows = first.node.childCount;

    // 反复删最后一行，直到只剩表头（childCount === 1）
    let steps = 0;
    for (let i = 0; i < 8; i += 1) {
      const { node } = findTable();
      if (!node || node.childCount <= 1) break;
      caretRow(node.childCount - 1);
      if (tcmd.runTableCmd("delRow")) steps += 1;
      await new Promise((r) => setTimeout(r, 90));
    }
    const headerOnly = findTable();
    const headerRows = headerOnly.node ? headerOnly.node.childCount : -1;

    // 再删一次：只剩表头时应无效，表格仍在
    caretRow(0);
    const extra = tcmd.runTableCmd("delRow");
    await new Promise((r) => setTimeout(r, 120));
    const finalTable = findTable();
    const finalRows = finalTable.node ? finalTable.node.childCount : -1;

    const ser = ctx.get(serializerCtx) as any;
    const md: string = ser(view.state.doc);
    const tableLines = md.split("\n").filter((l) => l.trim().startsWith("|")).length;

    const pass = headerRows === 1 && finalRows === 1 && tableLines === 2;
    document.title = `TBDEL ${pass ? "PASS" : "FAIL"} start=${startRows} steps=${steps} rows=${headerRows} final=${finalRows} mdLines=${tableLines} extra=${extra}`;
  }, 2800);
}

// ?probe=1 —— 把第一个提示块的 computed 样式写进 title，便于 headless 排查
if (q.get("probe") === "1") {
  setTimeout(() => {
    const el = document.querySelector(".milkdown blockquote:not(.md-callout):not(.md-foldblock)") as HTMLElement | null;
    if (!el) {
      document.title = "PROBE no-callout";
      return;
    }
    const list = [...document.querySelectorAll(".milkdown blockquote")].map((b) => {
      const cs2 = getComputedStyle(b as HTMLElement);
      return `${(b as HTMLElement).className || "quote"}:${cs2.borderLeftColor}`;
    });
    document.title = `BLOCKS ${list.join(" | ")}`;
    if (list.length) return;
    const cs = getComputedStyle(el);
    document.title = `PROBE bg=${cs.backgroundColor} border=${cs.borderLeftColor} width=${cs.borderLeftWidth} calloutVar=${cs.getPropertyValue("--callout")} cls=${el.className}`;
  }, 3500);
}

// ?caltest=1 —— 验证插入提示块后光标位置：插入标记后立刻“打字”，看文字在标记前还是后
if (q.get("caltest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) {
      document.title = "CALTEST no-view";
      return;
    }
    const { insertCallout } = await import("./editor/callouts");
    const end = view.state.doc.content.size;
    view.dispatch(
      view.state.tr.insert(end, view.state.schema.nodes.paragraph.create()),
    );
    view.dispatch(
      view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(view.state.doc.content.size - 1))),
    );
    insertCallout(view, "note");
    view.dispatch(view.state.tr.insertText("11"));
    const all: string[] = [];
    view.state.doc.descendants((n: any) => {
      if (n.type.name === "blockquote") all.push(n.textContent);
      return true;
    });
    document.title = `CALTEST last="${all[all.length - 1] ?? "none"}" n=${all.length}`;
  }, 3000);
}

// ?foldtest=1 —— 点折叠块的箭头，验证正文是否真的被隐藏
if (q.get("foldtest") === "1") {
  setTimeout(() => {
    const block = document.querySelector(".md-foldblock") as HTMLElement | null;
    const btn = block?.querySelector(".md-fold-chevron") as HTMLElement | null;
    if (!block || !btn) {
      document.title = "FOLDTEST no-block";
      return;
    }
    btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    setTimeout(() => {
      const after = document.querySelector(".md-foldblock") as HTMLElement | null;
      const paras = after ? [...after.querySelectorAll(":scope > p")] : [];
      const body = paras[1] as HTMLElement | undefined;
      const hidden = body ? getComputedStyle(body).display === "none" : null;
      document.title = `FOLDTEST folded=${after?.dataset.folded} bodyHidden=${hidden} p=${paras.length}`;
    }, 300);
  }, 3200);
}

// ?hit=1 —— 报出坐标 (355,620) 命中的元素与祖先，用于定位那条蓝色竖条
if (q.get("hit") === "1") {
  setTimeout(() => {
    const el = document.elementFromPoint(355, 620) as HTMLElement | null;
    const info: string[] = [];
    let cur = el;
    for (let i = 0; i < 4 && cur; i += 1) {
      const cs = getComputedStyle(cur);
      info.push(`${cur.tagName.toLowerCase()}.${cur.className}:border=${cs.borderLeftColor}/${cs.borderLeftWidth},bg=${cs.backgroundColor}`);
      cur = cur.parentElement;
    }
    document.title = `HIT ${info.join(" >> ")}`;
  }, 3200);
}

// ?qinfo=1 —— 普通引用的位置/边框颜色，以及该点命中的元素
if (q.get("qinfo") === "1") {
  setTimeout(() => {
    const bq = document.querySelector(".milkdown blockquote:not(.md-callout):not(.md-foldblock)") as HTMLElement | null;
    if (!bq) {
      document.title = "QINFO none";
      return;
    }
    const r = bq.getBoundingClientRect();
    const cs = getComputedStyle(bq);
    const hit = document.elementFromPoint(r.left + 2, r.top + r.height / 2) as HTMLElement | null;
    const hcs = hit ? getComputedStyle(hit) : null;
    document.title = `QINFO rect=${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)} border=${cs.borderLeftColor}/${cs.borderLeftWidth} hit=${hit?.tagName}.${hit?.className} hitBorder=${hcs?.borderLeftColor}/${hcs?.borderLeftWidth}`;
  }, 3200);
}

// ?pseudo=1 —— 看提示块 ::before/::after 是否画了额外的蓝色竖条
if (q.get("pseudo") === "1") {
  setTimeout(() => {
    const el = document.querySelector(".md-callout") as HTMLElement | null;
    if (!el) {
      document.title = "PSEUDO none";
      return;
    }
    const b = getComputedStyle(el, "::before");
    const a = getComputedStyle(el, "::after");
    document.title = `PSEUDO before{content=${b.content},bg=${b.backgroundColor},bw=${b.borderLeftWidth} ${b.borderLeftColor},w=${b.width},pos=${b.position}} after{content=${a.content},bg=${a.backgroundColor}}`;
  }, 3200);
}

// ?deltest=1 —— 插入空提示块后按一次 Backspace，验证整块（含标记）是否被删
if (q.get("deltest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "DELTEST no-view"; return; }
    const { insertCallout } = await import("./editor/callouts");
    const bqCount = () => { let n = 0; view.state.doc.descendants((x: any) => { if (x.type.name === "blockquote") n += 1; return true; }); return n; };
    const noteCount = () => (view.state.doc.textContent.match(/\[!NOTE\]/g) ?? []).length;

    view.dispatch(view.state.tr.insert(view.state.doc.content.size, view.state.schema.nodes.paragraph.create()));
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(view.state.doc.content.size - 1))));
    insertCallout(view, "note");
    await new Promise((r) => setTimeout(r, 150));
    const before = bqCount();
    view.focus();
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 250));
    document.title = `DELTEST bq=${before}->${bqCount()} note=${noteCount()}`;
  }, 3200);
}


// ?listtest=1 —— 排查列表：普通段落转列表 / 再点一次 / 互相转换 / 有序编号
if (q.get("listtest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { commandsCtx } = await import("@milkdown/kit/core");
    const { wrapInBulletListCommand, wrapInOrderedListCommand, turnIntoTextCommand } = await import(
      "@milkdown/kit/preset/commonmark"
    );
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "LISTTEST no-view"; return; }

    const chain = () => {
      const $f = view.state.selection.$from;
      const out: string[] = [];
      for (let d = 1; d <= $f.depth; d += 1) {
        const n = $f.node(d);
        out.push(`${n.type.name}${n.attrs?.listType ? "/" + n.attrs.listType : ""}${n.attrs?.label ? "(" + n.attrs.label + ")" : ""}`);
      }
      return out.join(">");
    };
    const labelsIn = () => {
      const $f = view.state.selection.$from;
      for (let d = $f.depth; d > 0; d -= 1) {
        const n = $f.node(d);
        if (n.type.name !== "bullet_list" && n.type.name !== "ordered_list") continue;
        const ls: string[] = [];
        n.forEach((li: any) => ls.push(`${li.attrs.listType ?? "-"}${li.attrs.label ?? ""}`));
        return ls.join("|");
      }
      return "-";
    };

    // 取最后一个普通段落（样张末尾「这一段应该被折叠起来。」）
    let paraPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (n.type.name === "paragraph" && n.textContent.includes("折叠")) paraPos = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, paraPos)));

    const cmds = ctx.get(commandsCtx);
    const steps: string[] = [];
    cmds.call(wrapInOrderedListCommand.key);
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`ordered1[${chain()}] items=${labelsIn()}`);
    cmds.call(wrapInOrderedListCommand.key);
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`ordered2[${chain()}]`);
    cmds.call(wrapInBulletListCommand.key);
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`toBullet[${chain()}] items=${labelsIn()}`);
    cmds.call(turnIntoTextCommand.key);
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`toText[${chain()}]`);

    document.title = `LISTTEST ${steps.join(" || ")}`;
  }, 3400);
}

// ?labeltest=1 —— 有序列表新增项后 label 是否按序重算（1./2./3.）
if (q.get("labeltest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { commandsCtx } = await import("@milkdown/kit/core");
    const { wrapInOrderedListCommand, splitListItemCommand } = await import("@milkdown/kit/preset/commonmark");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "LABELTEST no-view"; return; }
    let paraPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (n.type.name === "paragraph" && n.textContent.includes("折叠")) paraPos = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, paraPos)));
    const cmds = ctx.get(commandsCtx);
    cmds.call(wrapInOrderedListCommand.key);
    await new Promise((r) => setTimeout(r, 60));
    cmds.call(splitListItemCommand.key);
    await new Promise((r) => setTimeout(r, 60));
    cmds.call(splitListItemCommand.key);
    await new Promise((r) => setTimeout(r, 120));
    const labels: string[] = [];
    view.state.doc.descendants((n: any) => {
      if (n.type.name === "list_item" && n.attrs.listType === "ordered") labels.push(n.attrs.label);
      return true;
    });
    const dom = [...document.querySelectorAll(".milkdown-list-item-block li .label")].map((e) => e.textContent?.trim());
    document.title = `LABELTEST doc=[${labels.join(",")}] dom=[${dom.slice(-3).join(",")}]`;
  }, 3400);
}

// ?listfix=1 —— 验证新的列表切换：包成列表 / 再点取消 / 互相转换 / 编号
if (q.get("listfix") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { toggleList } = await import("./editor/list-commands");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "LISTFIX no-view"; return; }

    const chain = () => {
      const $f = view.state.selection.$from;
      const out: string[] = [];
      for (let d = 1; d <= $f.depth; d += 1) {
        const n = $f.node(d);
        out.push(`${n.type.name}${n.attrs?.listType ? "/" + n.attrs.listType : ""}${n.attrs?.label ? "(" + n.attrs.label + ")" : ""}`);
      }
      return out.join(">");
    };
    const labelsIn = () => {
      const $f = view.state.selection.$from;
      for (let d = $f.depth; d > 0; d -= 1) {
        const n = $f.node(d);
        if (n.type.name !== "bullet_list" && n.type.name !== "ordered_list") continue;
        const ls: string[] = [];
        n.forEach((li: any) => ls.push(`${li.attrs.label}`));
        return ls.join("|");
      }
      return "-";
    };
    const findPara = () => {
      let p = -1;
      view.state.doc.descendants((n: any, pos: number) => {
        if (n.type.name === "paragraph" && n.textContent.includes("折叠")) p = pos + 1;
        return true;
      });
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, p)));
    };

    const steps: string[] = [];
    findPara();
    toggleList(ctx, "ordered");
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`ordered[${chain()}]`);
    toggleList(ctx, "ordered");
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`again[${chain()}]`);
    toggleList(ctx, "bullet");
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`bullet[${chain()}]`);
    toggleList(ctx, "ordered");
    await new Promise((r) => setTimeout(r, 80));
    steps.push(`toOrdered[${chain()}] labels=${labelsIn()}`);
    // 多项目列表转换：样张里的 3 项列表
    let itemPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (itemPos < 0 && n.type.name === "paragraph" && n.textContent.includes("第一项")) itemPos = pos + 1;
      return true;
    });
    if (itemPos > 0) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, itemPos)));
      toggleList(ctx, "bullet");
      await new Promise((r) => setTimeout(r, 80));
      steps.push(`multiToBullet[${chain()}]`);
      toggleList(ctx, "ordered");
      await new Promise((r) => setTimeout(r, 80));
      steps.push(`multiToOrdered labels=${labelsIn()}`);
    }

    // 取消整个有序列表：内容应变成普通段落且不丢项
    const textBefore = view.state.doc.textContent;
    toggleList(ctx, "ordered");
    await new Promise((r) => setTimeout(r, 120));
    let paras = 0;
    view.state.doc.descendants((n: any) => {
      if (n.type.name === "paragraph" && /项\d|第一项/.test(n.textContent)) paras += 1;
      return true;
    });
    const textAfter = view.state.doc.textContent;
    steps.push(`cancelList[${chain()}] same=${textBefore === textAfter} len=${textBefore.length}->${textAfter.length}`);

    document.title = `LISTFIX ${steps.join(" || ")}`;
  }, 3400);
}

// ?topbar=1 —— 工具栏列表按钮：列出 aria-label，并点击「有序列表」验证是否走新命令
if (q.get("topbar") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "TOPBAR no-view"; return; }
    const items = [...document.querySelectorAll<HTMLElement>(".top-bar-item")].map(
      (el) => el.getAttribute("aria-label") || el.getAttribute("title") || el.dataset.key || "?",
    );
    const btn = [...document.querySelectorAll<HTMLElement>(".top-bar-item")].find(
      (el) => (el.getAttribute("aria-label") || "").includes("有序"),
    );
    let paraPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (n.type.name === "paragraph" && n.textContent.includes("折叠")) paraPos = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, paraPos)));
    btn?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    const $f = view.state.selection.$from;
    const tops: string[] = [];
    for (let d = 1; d <= $f.depth; d += 1) tops.push($f.node(d).type.name);
    document.title = `TOPBAR items=[${items.join(",")}] btn=${!!btn} chain=${tops.join(">")}`;
  }, 3400);
}

// ?topbar2=1 —— 工具栏：点无序两次（第二次取消）→ 点有序（转换）→ 再点（取消）
if (q.get("topbar2") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "TOPBAR2 no-view"; return; }

    const chain = () => {
      const $f = view.state.selection.$from;
      const out: string[] = [];
      for (let d = 1; d <= $f.depth; d += 1) {
        const n = $f.node(d);
        out.push(n.type.name + (n.attrs?.listType ? "/" + n.attrs.listType : ""));
      }
      return out.join(">");
    };
    const btnAt = (lo: number, hi: number) =>
      [...document.querySelectorAll<HTMLElement>(".top-bar-item")].find((el) => {
        const r = el.getBoundingClientRect();
        return r.left > lo && r.left < hi && r.top < 200;
      }) ?? null;
    const fire = (el: HTMLElement | null) =>
      el?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));

    let paraPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (n.type.name === "paragraph" && n.textContent.includes("折叠")) paraPos = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, paraPos)));

    const bulletBtn = btnAt(488, 504);
    const orderedBtn = btnAt(522, 540);
    const out: string[] = [];

    fire(bulletBtn);
    await new Promise((r) => setTimeout(r, 180));
    out.push(`bullet1=${chain()}`);
    fire(bulletBtn);
    await new Promise((r) => setTimeout(r, 180));
    out.push(`bullet2=${chain()}`);
    fire(orderedBtn);
    await new Promise((r) => setTimeout(r, 180));
    out.push(`ordered1=${chain()}`);
    fire(orderedBtn);
    await new Promise((r) => setTimeout(r, 180));
    out.push(`ordered2=${chain()}`);

    document.title = `TOPBAR2 ${out.join(" ")}`;
  }, 3400);
}

// ?divtest=1 —— 工具栏分隔线是否存在、尺寸与颜色
if (q.get("divtest") === "1") {
  setTimeout(() => {
    const els = [...document.querySelectorAll<HTMLElement>(".milkdown-top-bar .top-bar-divider")];
    const info = els.map((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return `${Math.round(r.width)}x${Math.round(r.height)} bg=${cs.backgroundColor} disp=${cs.display}`;
    });
    const bar = document.querySelector(".milkdown-top-bar") as HTMLElement | null;
    const barCs = bar ? getComputedStyle(bar) : null;
    document.title = `DIVTEST n=${els.length} [${info.join(" | ")}] barH=${bar ? Math.round(bar.getBoundingClientRect().height) : "-"} border=${barCs?.borderBottomColor}`;
  }, 3200);
}

// ?splittest=1 —— 颜色分裂按钮：两个按钮是否贴合、圆角是否只在外侧
if (q.get("splittest") === "1") {
  setTimeout(() => {
    const a = document.querySelector<HTMLElement>(".milkdown-top-bar .top-bar-item:has(.md-rust-color-glyph)");
    const b = document.querySelector<HTMLElement>(".milkdown-top-bar .top-bar-item:has(.md-rust-color-chevron)");
    if (!a || !b) { document.title = `SPLITTEST a=${!!a} b=${!!b}`; return; }
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const ca = getComputedStyle(a);
    const cb = getComputedStyle(b);
    document.title = `SPLITTEST A=${Math.round(ra.left)}w${Math.round(ra.width)}r=${ca.borderRadius} B=${Math.round(rb.left)}w${Math.round(rb.width)}r=${cb.borderRadius} gap=${Math.round(rb.left - ra.right)}`;
  }, 3200);
}

// ?tiptest=1 —— 工具栏功能提示：标签顺序 + hover 是否弹出
if (q.get("tiptest") === "1") {
  setTimeout(() => {
    const els = [...document.querySelectorAll<HTMLElement>(".milkdown-top-bar [data-tip]")];
    const tips = els.map((el) => el.dataset.tip);
    const target = els[3];
    target?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    setTimeout(() => {
      const tip = document.querySelector(".tb-tip");
      document.title = `TIPTEST n=${els.length} tips=[${tips.join(",")}] shown=${tip?.classList.contains("show")} text=${tip?.textContent}`;
    }, 400);
  }, 3200);
}

// ?outlinetest=1 —— 逐条点大纲，记录滚动位置与标题相对偏移（强制瞬时滚动便于测量）
if (q.get("outlinetest") === "1") {
  setTimeout(async () => {
    const scroller = document.querySelector(".milkdown") as HTMLElement | null;
    const items = [...document.querySelectorAll<HTMLElement>(".outline-item")];
    if (!scroller || !items.length) {
      document.title = `OUTLINETEST scroller=${!!scroller} items=${items.length}`;
      return;
    }
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (arg?: boolean | ScrollIntoViewOptions) {
      const opts = typeof arg === "object" && arg ? { ...arg, behavior: "auto" as ScrollBehavior } : arg;
      return orig.call(this, opts as ScrollIntoViewOptions);
    };

    const rows: string[] = [];
    for (const item of items) {
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 260));
      const text = item.textContent?.trim() ?? "";
      const h = [...document.querySelectorAll<HTMLElement>(".milkdown h1, .milkdown h2, .milkdown h3")].find(
        (el) => (el.textContent ?? "").trim() === text,
      );
      const top = h ? Math.round(h.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
      rows.push(`${text}@${Math.round(scroller.scrollTop)}/${top}`);
    }
    // 反向点一遍，验证向上跳转方向
    const back: string[] = [];
    for (const item of [...items].reverse()) {
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 220));
      const text = item.textContent?.trim() ?? "";
      const h = [...document.querySelectorAll<HTMLElement>(".milkdown h1, .milkdown h2, .milkdown h3")].find(
        (el) => (el.textContent ?? "").trim() === text,
      );
      const top = h ? Math.round(h.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
      back.push(`${text}@${Math.round(scroller.scrollTop)}/${top}`);
    }
    Element.prototype.scrollIntoView = orig;
    document.title = `OUTLINETEST fwd:${rows.join(" | ")} || back:${back.join(" | ")}`;
  }, 3600);
}

// ?bartest=1 —— 工具栏与滚动层的关系（位置/是否在滚动容器内）
if (q.get("bartest") === "1") {
  setTimeout(() => {
    const bar = document.querySelector(".milkdown-top-bar") as HTMLElement | null;
    const md = document.querySelector(".milkdown") as HTMLElement | null;
    if (!bar || !md) { document.title = `BARTEST bar=${!!bar} md=${!!md}`; return; }
    const cs = getComputedStyle(bar);
    const rb = bar.getBoundingClientRect();
    const rm = md.getBoundingClientRect();
    document.title = `BARTEST pos=${cs.position} z=${cs.zIndex} h=${Math.round(rb.height)} barTop=${Math.round(rb.top)} mdTop=${Math.round(rm.top)} inside=${md.contains(bar)} parent=${bar.parentElement?.className}`;
  }, 3200);
}

// ?colortest=1 —— 统计嵌套的彩色节点 / <font> 层数
if (q.get("colortest") === "1") {
  setTimeout(async () => {
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "COLORTEST no-view"; return; }
    let total = 0;
    let nested = 0;
    view.state.doc.descendants((node: any, _pos: number, parent: any) => {
      if (node.type.name !== "coloredText") return true;
      total += 1;
      if (parent && parent.type.name === "coloredText") nested += 1;
      return true;
    });
    const domNested = document.querySelectorAll('[data-colored-text] [data-colored-text]').length;
    document.title = `COLORTEST total=${total} nested=${nested} domNested=${domNested}`;
  }, 3400);
}

// ?nesttest=1 —— 程序化制造 nested coloredText / 双标记，验证自动拍平与互斥
if (q.get("nesttest") === "1") {
  setTimeout(async () => {
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "NESTTEST no-view"; return; }
    const schema = view.state.schema;
    const type = schema.nodes.coloredText;
    const text = schema.text("嵌套测试");

    // 1) 直接插入「外层灰 + 内层黄」
    const inner = type.create({ color: "#ffc21c" }, text);
    const outer = type.create({ color: "#262626" }, inner);
    let paraPos = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (paraPos < 0 && n.type.name === "paragraph" && n.textContent.includes("普通段落收尾")) paraPos = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.insert(paraPos, outer));
    await new Promise((r) => setTimeout(r, 120));

    let nested = 0;
    let colors: string[] = [];
    view.state.doc.descendants((n: any, _p: number, parent: any) => {
      if (n.type.name !== "coloredText") return true;
      colors.push(n.attrs.color);
      if (parent && parent.type.name === "coloredText") nested += 1;
      return true;
    });

    // 2) 提示块里插折叠块：应替换标记而不是叠加
    const { insertCallout } = await import("./editor/callouts");
    const { insertFoldBlock } = await import("./editor/fold-block");
    let p2 = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (p2 < 0 && n.type.name === "paragraph" && n.textContent.includes("普通段落收尾")) p2 = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection((await import("@milkdown/prose/state")).TextSelection.create(view.state.doc, p2)));
    insertCallout(view, "note");
    await new Promise((r) => setTimeout(r, 100));
    insertFoldBlock(view);
    await new Promise((r) => setTimeout(r, 120));

    let markerText = "";
    view.state.doc.descendants((n: any) => {
      if (!markerText && n.type.name === "blockquote") markerText = n.textContent.trim().slice(0, 40);
      return true;
    });
    const markers = (view.state.doc.textContent.match(/\[!(NOTE|TIP|FOLD)\]/g) ?? []).length;
    document.title = `NESTTEST nested=${nested} colors=${colors.join(",")} markers=${markers} text=${markerText}`;
  }, 3400);
}

// ?quotetest=1 —— 连续套两层引用，验证是否被拍平成一层
if (q.get("quotetest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { wrapIn } = await import("@milkdown/kit/prose/commands");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "QUOTETEST no-view"; return; }
    let p = -1;
    view.state.doc.descendants((n: any, pos: number) => {
      if (p < 0 && n.type.name === "paragraph" && n.textContent.includes("普通段落收尾")) p = pos + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, p)));
    const bq = view.state.schema.nodes.blockquote;
    wrapIn(bq)(view.state, (tr: any) => view.dispatch(tr));
    await new Promise((r) => setTimeout(r, 80));
    wrapIn(bq)(view.state, (tr: any) => view.dispatch(tr));
    await new Promise((r) => setTimeout(r, 150));

    let total = 0;
    let nested = 0;
    view.state.doc.descendants((n: any, _pos: number, parent: any) => {
      if (n.type.name !== "blockquote") return true;
      total += 1;
      if (parent && parent.type.name === "blockquote") nested += 1;
      return true;
    });
    document.title = `QUOTETEST total=${total} nested=${nested}`;
  }, 3400);
}

// ?quotecheck=1 —— 打开文档后统计引用嵌套
if (q.get("quotecheck") === "1") {
  setTimeout(() => {
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "QUOTECHECK no-view"; return; }
    let total = 0;
    let nested = 0;
    view.state.doc.descendants((n: any, _p: number, parent: any) => {
      if (n.type.name !== "blockquote") return true;
      total += 1;
      if (parent && parent.type.name === "blockquote") nested += 1;
      return true;
    });
    document.title = `QUOTECHECK total=${total} nested=${nested}`;
  }, 3200);
}

// ?reloadtest=1 —— 模拟远端更新当前文档：遮罩 / 重建 / 位置恢复 / 内容替换
if (q.get("reloadtest") === "1") {
  setTimeout(async () => {
    const { reloadTab, state: st } = await import("./store");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "RELOADTEST no-view"; return; }

    const scroller = document.querySelector(".milkdown") as HTMLElement | null;
    if (scroller) scroller.scrollTop = 220;
    const beforeScroll = Math.round(scroller?.scrollTop ?? 0);
    const tab = st.tabs.find((t) => t.path === st.activePath);
    if (!tab) { document.title = "RELOADTEST no-tab"; return; }

    const next = tab.content + "\n\n远端新增段落：同步后应立即出现。\n";
    await reloadTab(tab.path, next);
    await new Promise((r) => setTimeout(r, 80));
    const overlayNow = !!document.querySelector(".reload-overlay");

    await new Promise((r) => setTimeout(r, 900));
    const overlayAfter = !!document.querySelector(".reload-overlay");
    const newScroller = document.querySelector(".milkdown") as HTMLElement | null;
    const afterScroll = Math.round(newScroller?.scrollTop ?? 0);
    const hasText = (newScroller?.textContent ?? "").includes("远端新增段落");
    document.title = `RELOADTEST overlayNow=${overlayNow} overlayAfter=${overlayAfter} scroll=${beforeScroll}->${afterScroll} text=${hasText}`;
  }, 3400);
}

// ?overlayshot=1 / ?conflictshot=1 —— 静态展示重载遮罩与冲突确认框
if (q.get("overlayshot") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    const tab = st.tabs.find((t) => t.path === st.activePath);
    st.tabReloading = { path: tab?.path ?? "", name: tab?.name ?? "callout" };
  }, 2600);
}
if (q.get("conflictshot") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    const tab = st.tabs.find((t) => t.path === st.activePath);
    st.syncConflict = { path: tab?.path ?? "", name: tab?.name ?? "callout", remote: tab?.content ?? "" };
  }, 2600);
}

// ?hotkeytest=1 —— Ctrl+E 是否同时触发「行内代码」和「切换只读」
if (q.get("hotkeytest") === "1") {
  setTimeout(async () => {
    const { TextSelection } = await import("@milkdown/prose/state");
    const { state: st } = await import("./store");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    if (!view) { document.title = "HOTKEY no-view"; return; }
    let pos = -1;
    view.state.doc.descendants((n: any, p: number) => {
      if (pos < 0 && n.type.name === "paragraph" && n.textContent.length > 4) pos = p + 1;
      return true;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos, pos + 4)));
    view.focus();
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "e", ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 200));
    const mark = view.state.doc.textBetween(pos, pos + 4);
    const hasCode = view.state.doc.rangeHasMark(pos, pos + 4, view.state.schema.marks.inlineCode);
    document.title = `HOTKEY readonly=${st.readonly} inlineCode=${hasCode} text="${mark}"`;
  }, 3200);
}

// ?uxtest=1 —— 十项交互改动的快速自检（能测的测，测不了的标注 skip）
if (q.get("uxtest") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    const { TextSelection } = await import("@milkdown/prose/state");
    const ctx = getPmCtx() as any;
    const view = ctx?.get(editorViewCtx) as any;
    const out: string[] = [];

    const items = [...document.querySelectorAll<HTMLElement>(".milkdown-top-bar .top-bar-item")];
    out.push(`toolbar aria=${items.filter((el) => el.getAttribute("aria-label")).length}/${items.length} w=${Math.round(items[0]?.getBoundingClientRect().width ?? 0)}`);

    let pos = -1;
    view?.state.doc.descendants((n: any, p: number) => {
      if (pos < 0 && n.type.name === "paragraph" && n.textContent.length > 6) pos = p + 1;
      return true;
    });
    if (pos > 0) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos, pos + 4)));
      view.focus();
      view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "e", ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 150));
      const code = view.state.doc.rangeHasMark(pos, pos + 4, view.state.schema.marks.inlineCode);
      out.push(`ctrlE code=${code} readonly=${st.readonly}`);
    }

    const tree = document.querySelector<HTMLElement>(".tree");
    if (tree) {
      tree.focus();
      tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      out.push(`tree rows=${document.querySelectorAll(".tree-row").length} active=${tree.getAttribute("aria-activedescendant")}`);
    } else {
      out.push("tree skip");
    }

    if (!st.outlineOpen) st.outlineOpen = true;
    const scroller = document.querySelector<HTMLElement>(".milkdown");
    if (scroller && document.querySelector(".outline-item")) {
      scroller.scrollTop = 600;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((r) => setTimeout(r, 200));
      const active = document.querySelector(".outline-item.active .label")?.textContent ?? "";
      const list = document.querySelector<HTMLElement>(".outline");
      list?.focus();
      list?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 120));
      out.push(`outline active="${active}" afterUp="${document.querySelector(".outline-item.active .label")?.textContent ?? ""}"`);
    } else {
      out.push("outline skip");
    }

    const tab = st.tabs[0];
    if (tab) {
      st.tabs.push({ ...tab, path: tab.path + "#tmp", name: tab.name + "-副本", content: tab.content, dirty: false });
      await new Promise((r) => setTimeout(r, 50));
      const first = document.querySelector<HTMLElement>(".tab");
      const before = st.tabs.length;
      first?.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 120));
      out.push(`tabMiddle ${before}->${st.tabs.length}`);
    }

    out.push(`toastBottom=${getComputedStyle(document.querySelector(".toast") ?? document.body).bottom}`);
    document.title = `UXTEST ${out.join(" | ")}`;
  }, 3600);
}

// ?outlinespy=1 —— 滚动同步高亮是否跟随
if (q.get("outlinespy") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.outlineOpen = true;
    await new Promise((r) => setTimeout(r, 200));
    const sc = document.querySelector<HTMLElement>(".milkdown");
    const rows: string[] = [];
    if (sc) {
      for (const top of [0, 700, 1500]) {
        sc.scrollTop = top;
        sc.dispatchEvent(new Event("scroll"));
        await new Promise((r) => setTimeout(r, 180));
        rows.push(`${top}:${document.querySelector(".outline-item.active .label")?.textContent ?? "-"}`);
      }
    }
    document.title = `OUTLINESPY ${rows.join(" | ")}`;
  }, 3600);
}

// ?dialogtest=1 —— 确认框：打开后焦点在确认按钮、Esc 关闭
if (q.get("dialogtest") === "1") {
  setTimeout(async () => {
    const { openConfirm } = await import("./ui/confirmPrompt");
    const { confirmPromptState } = await import("./ui/confirmPrompt");
    void openConfirm({ title: "测试", message: "焦点测试", okText: "确定" });
    await new Promise((r) => setTimeout(r, 200));
    const focused = document.activeElement?.textContent?.trim() ?? "";
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 120));
    document.title = `DIALOGTEST focus="${focused}" open=${confirmPromptState.open}`;
  }, 3400);
}

// ?scrollshot=1 —— 滚动后展示悬浮滚动条
if (q.get("scrollshot") === "1") {
  setTimeout(() => {
    const sc = document.querySelector<HTMLElement>(".milkdown");
    if (!sc) return;
    sc.scrollTop = 420;
    sc.dispatchEvent(new Event("scroll"));
  }, 2600);
}

// ?scrollcheck=1 —— 悬浮滚动条的位置与可见性
if (q.get("scrollcheck") === "1") {
  setTimeout(async () => {
    const sc = document.querySelector<HTMLElement>(".milkdown");
    if (sc) {
      sc.scrollTop = 420;
      sc.dispatchEvent(new Event("scroll"));
    }
    await new Promise((r) => setTimeout(r, 300));
    const th = document.querySelector<HTMLElement>(".md-overlay-scrollbar");
    // headless 下 CSS transition 不推进，这里关掉过渡便于截图验证
    if (th) th.style.transition = "none";
    document.title = `SCROLLCHK has=${!!th} top=${th?.style.top} h=${th?.style.height} op=${th ? getComputedStyle(th).opacity : "-"} bg=${th ? getComputedStyle(th).backgroundColor : "-"} rect=${th ? Math.round(th.getBoundingClientRect().left)+","+Math.round(th.getBoundingClientRect().top)+" "+Math.round(th.getBoundingClientRect().width)+"x"+Math.round(th.getBoundingClientRect().height) : "-"} hit=${(() => { const r = th?.getBoundingClientRect(); if (!r) return "-"; const el = document.elementFromPoint(r.left + 3, r.top + 10) as HTMLElement | null; return el ? el.className || el.tagName : "none"; })()}`;
  }, 3200);
}

// ?bgcheck=1 —— 工具栏与正文实际底色
if (q.get("bgcheck") === "1") {
  setTimeout(() => {
    const pick = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      return el ? getComputedStyle(el).backgroundColor : "-";
    };
    document.title = `BGCHECK bar=${pick(".milkdown-top-bar")} md=${pick(".milkdown")} pm=${pick(".ProseMirror")} wrap=${pick(".editor-wrap")} rich=${pick(".rich-editor")} body2=${pick(".rich-editor-body")}`;
  }, 3000);
}

// ?outlinematch=1 —— 点击大纲后：落点标题 vs 高亮项是否一致
if (q.get("outlinematch") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.outlineOpen = true;
    await new Promise((r) => setTimeout(r, 300));
    const items = [...document.querySelectorAll<HTMLElement>(".outline-item")];
    const sc = document.querySelector<HTMLElement>(".milkdown");
    const rows: string[] = [];
    for (const item of [items[2], items[0], items[4]].filter(Boolean)) {
      const name = item.textContent?.trim() ?? "";
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      const active = document.querySelector(".outline-item.active .label")?.textContent?.trim() ?? "-";
      const heads = [...document.querySelectorAll<HTMLElement>(".ProseMirror > h1, .ProseMirror > h2")];
      const base = sc?.getBoundingClientRect().top ?? 0;
      const nearest = heads
        .map((h) => ({ t: h.textContent?.trim() ?? "", d: Math.abs(h.getBoundingClientRect().top - base - 54) }))
        .sort((a, b) => a.d - b.d)[0];
      rows.push(`${name}→active=${active}/top=${nearest?.t}`);
    }
    document.title = `OUTLINEMATCH ${rows.join(" | ")}`;
  }, 3600);
}

// ?outlinevis=1 —— 滚动后：高亮项是否正确且在抽屉内可见
if (q.get("outlinevis") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.outlineOpen = true;
    await new Promise((r) => setTimeout(r, 250));
    const list = document.querySelector<HTMLElement>(".outline");
    const sc = document.querySelector<HTMLElement>(".milkdown");
    const rows: string[] = [];
    for (const top of [0, 900, 2100]) {
      if (!sc) break;
      sc.scrollTop = top;
      await new Promise((r) => setTimeout(r, 450));
      const active = document.querySelector<HTMLElement>(".outline-item.active");
      const name = active?.textContent?.trim() ?? "-";
      const visible = !!(active && list && active.offsetTop >= list.scrollTop && active.offsetTop + active.offsetHeight <= list.scrollTop + list.clientHeight);
      rows.push(`${top}:${name}/vis=${visible}`);
    }
    document.title = `OUTLINEVIS ${rows.join(" | ")}`;
  }, 3600);
}

// ?outlineclick=1 —— 点击远端章节后高亮与落点一致
if (q.get("outlineclick") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.outlineOpen = true;
    await new Promise((r) => setTimeout(r, 250));
    const items = [...document.querySelectorAll<HTMLElement>(".outline-item")];
    const target = items[items.length - 2];
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1200));
    const active = document.querySelector(".outline-item.active .label")?.textContent?.trim() ?? "-";
    const sc = document.querySelector<HTMLElement>(".milkdown");
    document.title = `OUTLINECLICK clicked=${target?.textContent?.trim()} active=${active} scrollTop=${Math.round(sc?.scrollTop ?? -1)}`;
  }, 3600);
}

// ?outlinejump=1 —— 模拟平滑下滑：过程中高亮不应来回跳，停稳后与落点一致
if (q.get("outlinejump") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.outlineOpen = true;
    await new Promise((r) => setTimeout(r, 500));
    const items = [...document.querySelectorAll<HTMLElement>(".outline-item")];
    const sc = document.querySelector<HTMLElement>(".milkdown");
    const target = items[5];
    if (!sc || !target) {
      document.title = `OUTLINEJUMP setup-fail items=${items.length} sc=${!!sc}`;
      return;
    }

    const heads = [...document.querySelectorAll<HTMLElement>(".ProseMirror > h1, .ProseMirror > h2")];
    const base = sc.getBoundingClientRect().top;
    const dest = Math.round(heads[5].getBoundingClientRect().top - base + sc.scrollTop - 54);

    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const seen: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      sc.scrollTop = Math.round((dest * i) / 10);
      await new Promise((r) => setTimeout(r, 80));
      seen.push(document.querySelector(".outline-item.active .label")?.textContent?.trim() ?? "-");
    }
    await new Promise((r) => setTimeout(r, 900));
    const unique = [...new Set(seen)];
    document.title = `OUTLINEJUMP dest=${dest} during=[${unique.join(",")}] final=${document.querySelector(".outline-item.active .label")?.textContent?.trim() ?? "-"}`;
  }, 3600);
}

// ?wincheck=1 —— 窗口按钮右缘是否贴边
if (q.get("wincheck") === "1") {
  setTimeout(() => {
    const btns = document.querySelector<HTMLElement>(".win-btns");
    const close = document.querySelector<HTMLElement>(".win-close");
    const bar = document.querySelector<HTMLElement>(".titlebar");
    document.title = `WINCHECK innerW=${window.innerWidth} barRight=${Math.round(bar?.getBoundingClientRect().right ?? -1)} btnsRight=${Math.round(btns?.getBoundingClientRect().right ?? -1)} closeRight=${Math.round(close?.getBoundingClientRect().right ?? -1)} gap=${Math.round(window.innerWidth - (close?.getBoundingClientRect().right ?? window.innerWidth))}`;
  }, 2600);
}

// ?syncmenu=1 —— 同步面板：切到「服务器」并展示配置项
if (q.get("syncmenu") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    document.querySelector<HTMLElement>(".sync-pill")?.click();
    await new Promise((r) => setTimeout(r, 200));
    const serverBtn = [...document.querySelectorAll<HTMLElement>(".sync-mode-btn")].find((b) => b.textContent?.trim() === "服务器");
    serverBtn?.click();
    await new Promise((r) => setTimeout(r, 200));
    const inputs = document.querySelectorAll(".sync-menu .sync-input").length;
    document.title = `SYNCMENU mode=${st.syncMode} inputs=${inputs} btns=${document.querySelectorAll(".sync-mode-btn").length}`;
  }, 3200);
}

// ?synclogin=1 —— 模拟已登录状态，展示「已登录 / 退出登录」
if (q.get("synclogin") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.serverEmail = "jay@example.com";
    st.serverToken = "demo-token";
    st.syncMode = "server";
    document.querySelector<HTMLElement>(".sync-pill")?.click();
    await new Promise((r) => setTimeout(r, 250));
    document.title = `SYNCLOGIN email=${st.serverEmail} loggedIn=${!!st.serverToken}`;
  }, 3200);
}

// ?account=1 / ?accountme=1 —— 账号弹窗（未登录 / 已登录）
if (q.get("account") === "1" || q.get("accountme") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    if (q.get("accountme") === "1") {
      st.serverEmail = "jay@example.com";
      st.serverUsername = "Jay";
      st.serverAvatar = "#1D9E75";
      st.serverToken = "demo";
    }
    st.accountOpen = true;
    await new Promise((r) => setTimeout(r, 250));
    if (q.get("account") === "1") {
      const reg = [...document.querySelectorAll<HTMLElement>(".account-tab")].find((b) => b.textContent?.trim() === "注册");
      reg?.click();
      await new Promise((r) => setTimeout(r, 200));
    }
    document.title = `ACCOUNT open=${st.accountOpen} tabs=${document.querySelectorAll(".account-tab").length} avatars=${document.querySelectorAll(".account-avatar.pick").length} upload=${!!document.querySelector(".account-avatar-row")}`;
  }, 3200);
}

// ?avatarcheck=1 —— 头像按钮在标题栏中的垂直居中
if (q.get("avatarcheck") === "1") {
  setTimeout(() => {
    const bar = document.querySelector<HTMLElement>(".titlebar");
    const btn = document.querySelector<HTMLElement>(".account-btn");
    const av = document.querySelector<HTMLElement>(".acct-avatar");
    const box = (el: HTMLElement | null) => {
      if (!el) return "-";
      const r = el.getBoundingClientRect();
      return `${Math.round(r.top)}..${Math.round(r.bottom)}`;
    };
    const center = (el: HTMLElement | null) => {
      if (!el) return -1;
      const r = el.getBoundingClientRect();
      return Math.round(r.top + r.height / 2);
    };
    document.title = `AVATARCHECK bar=${box(bar)} btn=${box(btn)} av=${box(av)} centers=${center(bar)}/${center(btn)}/${center(av)}`;
  }, 2800);
}

// ?acctlogin=1 —— 只看登录态表单
if (q.get("acctlogin") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.accountOpen = true;
  }, 3200);
}

// ?syncgit=1 —— Git 模式面板（带远程地址，便于看紧凑布局）
if (q.get("syncgit") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.syncMode = "git";
    st.syncStatus = {
      installed: true,
      initialized: true,
      hasRemote: true,
      remote: "https://gitee.com/hao-zhangjian/md.git",
      branch: "main",
      dirty: false,
      ahead: 0,
      behind: 2,
      conflicted: false,
    } as any;
    document.querySelector<HTMLElement>(".sync-pill")?.click();
  }, 3200);
}

// ?synchelp=1 —— 展开同步说明浮层（headless 无法 hover）
if (q.get("synchelp") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.syncMode = "server";
    document.querySelector<HTMLElement>(".sync-pill")?.click();
    await new Promise((r) => setTimeout(r, 250));
    document.querySelector(".sync-info")?.dispatchEvent(new MouseEvent("mouseenter"));
    await new Promise((r) => setTimeout(r, 120));
    const pop = document.querySelector<HTMLElement>(".sync-info-pop");
    if (pop) pop.style.transition = "none";
    document.title = `SYNCHELP pop=${!!pop}`;
  }, 3200);
}

// ?iconrect=1 —— 信息图标位置（用于精确裁图）
if (q.get("iconrect") === "1") {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.syncMode = "server";
    document.querySelector<HTMLElement>(".sync-pill")?.click();
    await new Promise((r) => setTimeout(r, 250));
    const el = document.querySelector<HTMLElement>(".sync-info");
    if (!el) { document.title = "ICONRECT none"; return; }
    const r = el.getBoundingClientRect();
    document.title = `ICONRECT ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  }, 3200);
}

// ?avatarcase=color|img|bad —— 标题栏头像三种取值
if (q.get("avatarcase")) {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.serverToken = "demo-token";
    st.serverEmail = "jay@example.com";
    st.serverUsername = "Jay";
    const kind = q.get("avatarcase");
    st.serverAvatar =
      kind === "img"
        ? "data:image/gif;base64,R0lGODlhAQABAIAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=="
        : kind === "bad"
          ? "not-a-color"
          : "#1D9E75";
    await new Promise((r) => setTimeout(r, 250));
    const av = document.querySelector<HTMLElement>(".acct-avatar");
    const cs = av ? getComputedStyle(av) : null;
    document.title = `AVATARCASE ${kind} bg=${cs?.backgroundColor} img=${cs?.backgroundImage.slice(0, 24)} w=${Math.round(av?.getBoundingClientRect().width ?? 0)}`;
  }, 3000);
}

// ?bootdemo=1[&end=1] —— 启动页动画演示（mid / 完成后）
if (q.has("bootdemo")) {
  const { state: st } = await import("./store");
  st.boot.active = true;
}

// ?bootdemo2=1 —— 重播启动页（init 后重挂载，便于截图各阶段）
if (q.has("bootdemo2")) {
  setTimeout(async () => {
    const { state: st } = await import("./store");
    st.boot.active = false;
    await new Promise((r) => setTimeout(r, 150));
    st.boot.active = true;
  }, 3100);
}

// ?pasteprobe=normal|fullwidth|nbsp|indent4|allone —— 模拟粘贴有序列表，观察生成的 ol 结构
if (q.get("pasteprobe")) {
  const variants: Record<string, string> = {
    normal: "1. 第一\n2. 第二\n3. 第三",
    fullwidth: "1.　第一\n2.　第二\n3.　第三",
    nbsp: "1.\u00a0第一\n2.\u00a0第二\n3.\u00a0第三",
    indent4: "    1. 第一\n\n    2. 第二\n\n    3. 第三",
    allone: "1. 第一\n1. 第二\n1. 第三",
    twospace: "1.  第一\n2.  第二\n3.  第三",
  };
  const htmlVariants: Record<string, string> = {
    htmlol: "<ol><li>第一</li><li>第二</li><li>第三</li></ol>",
    htmlperitem: "<ol><li>第一</li></ol><ol><li>第二</li></ol><ol><li>第三</li></ol>",
    htmlstart: '<ol start="1"><li>第一</li><li>第二</li><li>第三</li></ol>',
    htmlfont: '<ol><li><font style="color:rgb(1,2,3)">第一</font></li><li><font style="color:rgb(1,2,3)">第二</font></li></ol>',
    htmlp: "<p>1. 第一</p><p>2. 第二</p><p>3. 第三</p>",
  };
  const kind = q.get("pasteprobe") as string;
  setTimeout(async () => {
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) {
      document.title = "PASTEPROBE no-editor";
      return;
    }
    pm.focus();
    const dt = new DataTransfer();
    if (htmlVariants[kind]) dt.setData("text/html", htmlVariants[kind]);
    dt.setData("text/plain", variants[kind] ?? variants.normal);
    pm.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 300));
    const ols = [...pm.querySelectorAll("ol")];
    const detail = ols.map((ol) => `start=${ol.getAttribute("start") ?? "-"}:li=${ol.children.length}`).join("|");
    const lis = [...pm.querySelectorAll("li")].map((li) => li.textContent?.slice(0, 6)).join(",");
    document.title = `PASTEPROBE ${kind} ols=${ols.length} ${detail} text=${lis}`;
  }, 2600);
}

// ?manytabs=1 —— 灌满标签栏，验证细滚动条不改变高度
if (q.has("manytabs")) {
  setTimeout(async () => {
    const strip = document.querySelector<HTMLElement>(".tab-strip");
    const src = strip?.querySelector<HTMLElement>(".tab");
    if (strip && src) {
      for (let i = 0; i < 9; i++) {
        const clone = src.cloneNode(true) as HTMLElement;
        clone.dataset.fake = "1";
        strip.appendChild(clone);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
    const bar = document.querySelector<HTMLElement>(".tabbar");
    const thumb = document.querySelector<HTMLElement>(".tabbar-thumb");
    const before = bar?.getBoundingClientRect().height ?? 0;
    bar?.dispatchEvent(new PointerEvent("pointerenter"));
    await new Promise((r) => setTimeout(r, 300));
    const after = bar?.getBoundingClientRect().height ?? 0;
    if (thumb) thumb.style.transition = "none";
    await new Promise((r) => setTimeout(r, 120));
    const thumbRect = thumb?.getBoundingClientRect();
    const opacity = thumb ? getComputedStyle(thumb).opacity : "-";
    document.title = `MANYTABS h=${after} same=${before === after} scroll=${bar?.scrollWidth}/${bar?.clientWidth} thumbW=${Math.round(thumbRect?.width ?? 0)} op=${opacity} top=${Math.round(thumbRect?.top ?? 0)}`;
  }, 3000);
}

// ?fitsprobe=1 —— 内容放得下时不应有细滚动条
if (q.has("fitsprobe")) {
  setTimeout(async () => {
    const track = document.querySelector<HTMLElement>(".tabbar-track");
    const thumb = document.querySelector<HTMLElement>(".tabbar-thumb");
    const bar = document.querySelector<HTMLElement>(".tabbar");
    const add = document.querySelector<HTMLElement>(".tab-new");
    bar?.dispatchEvent(new PointerEvent("pointerenter"));
    await new Promise((r) => setTimeout(r, 200));
    document.title = `FITS scroll=${track?.scrollWidth}/${track?.clientWidth} thumbW=${Math.round(thumb?.getBoundingClientRect().width ?? 0)} visible=${thumb?.classList.contains("visible")} addLeft=${Math.round(add?.getBoundingClientRect().left ?? 0)} trackRight=${Math.round((track?.getBoundingClientRect().right ?? 0))}`;
  }, 2600);
}

// ?wheelprobe=1 —— 在标签栏滚轮应横向滚动
if (q.has("wheelprobe")) {
  setTimeout(async () => {
    const strip = document.querySelector<HTMLElement>(".tab-strip");
    const src = strip?.querySelector<HTMLElement>(".tab");
    if (strip && src) {
      for (let i = 0; i < 9; i++) strip.appendChild(src.cloneNode(true));
    }
    await new Promise((r) => setTimeout(r, 300));
    const track = document.querySelector<HTMLElement>(".tabbar-track");
    if (!track) return;
    const before = track.scrollLeft;
    track.dispatchEvent(new WheelEvent("wheel", { deltaY: 240, bubbles: true, cancelable: true }));
    track.dispatchEvent(new WheelEvent("wheel", { deltaY: 240, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 250));
    const thumb = document.querySelector<HTMLElement>(".tabbar-thumb");
    document.title = `WHEEL before=${before} after=${Math.round(track.scrollLeft)} max=${track.scrollWidth - track.clientWidth} thumb=${thumb?.classList.contains("visible")}`;
  }, 2800);
}

// ?pinprobe=1 —— 置顶两个目录后截侧栏
if (q.has("pinprobe")) {
  setTimeout(async () => {
    const m = await import("./store");
    const dirs = m.state.tree.filter((n) => n.isDir && !n.isVirtual).slice(0, 2);
    for (const d of dirs) await m.togglePin(d.path);
    await new Promise((r) => setTimeout(r, 500));
    document.title = `PINPROBE dirs=${dirs.map((d) => d.name).join(",")} pinned=${m.state.pinned.length}`;
  }, 2600);
}

// ?pinstyle=1 —— 注入置顶分组 DOM，纯样式预览（web 无 Rust 侧虚拟节点）
if (q.has("pinstyle")) {
  setTimeout(() => {
    const tree = document.querySelector<HTMLElement>(".tree");
    const first = tree?.querySelector<HTMLElement>(".tree-row");
    if (!tree || !first) return;
    const make = (html: string) => {
      const div = document.createElement("div");
      div.innerHTML = html;
      return div.firstElementChild as HTMLElement;
    };
    const head = make('<div class="tree-row pin-head"><span class="twisty open">▾</span><span class="label">置顶</span></div>');
    const card = (name: string) =>
      make(
        `<div class="tree-row pinned-card"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><span class="label">${name}</span><svg class="pin-mark" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.6 2.4l4 4-1.6 1.6-1-.3-2.4 2.4.3 1.9-1 1-3.9-3.9 1-1 1.9.3L10 6.2l-.3-1z"/><path d="M7.6 8.4l-3 3"/></svg></div>`,
      );
    tree.insertBefore(card("工作笔记"), first);
    tree.insertBefore(card("项目资料"), tree.querySelector(".pinned-card"));
    tree.insertBefore(head, tree.querySelector(".pinned-card"));
    first.classList.add("has-sep");
    document.title = "PINSTYLE injected";
  }, 2600);
}

// ?pinreal=1 —— 注入虚拟「置顶」节点，走真实模板
if (q.has("pinreal")) {
  setTimeout(async () => {
    const m = await import("./store");
    let dirs = m.state.tree.filter((n) => n.isDir && !n.isVirtual).slice(0, 2);
    // 预览数据只有一个根目录时，补一张示例卡片，方便看两列置顶卡效果
    if (dirs.length === 1) {
      dirs = [
        dirs[0],
        { ...dirs[0], name: "读书笔记", path: "__pinned_demo_reading__", children: [], isVirtual: false },
      ];
    }
    const virtual = {
      name: "置顶",
      path: "__pinned__",
      isDir: true,
      isVirtual: true,
      children: dirs.map((d) => ({ ...d })),
    } as any;
    const noAnim = document.createElement("style");
    noAnim.textContent = ".tree-row{transition:none!important} .tree-move,.tree-enter-active,.tree-leave-active{transition:none!important}";
    document.head.appendChild(noAnim);
    m.state.tree = [virtual, ...m.state.tree];
    m.state.expanded.clear();
    m.state.expanded.add("__pinned__");
    await new Promise((r) => setTimeout(r, 600));
    const rects = [...document.querySelectorAll<HTMLElement>(".tree-row")].slice(0, 5).map((el) => {
      const r = el.getBoundingClientRect();
      return `${el.className.split(" ").filter((c) => c.startsWith("pin") || c === "tree-row").join(".")}@${Math.round(r.top)}+${Math.round(r.height)}`;
    });
    document.title = `PINREAL n=${dirs.length} ${rects.join(" ")}`;
  }, 2600);
}

// ?focuscheck=1 —— 点击行不应出现焦点环；键盘导航应出现
if (q.has("focuscheck")) {
  setTimeout(async () => {
    const tree = document.querySelector<HTMLElement>(".tree");
    const row = tree?.querySelector<HTMLElement>(".tree-row");
    if (!tree || !row) return;
    row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    row.click();
    await new Promise((r) => setTimeout(r, 150));
    const mouseOutline = getComputedStyle(row).outlineWidth;
    tree.focus();
    tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const active = document.querySelector<HTMLElement>(".tree-row.focused");
    const kbOutline = active ? getComputedStyle(active).outlineWidth : "-";
    const cs = getComputedStyle(row);
    document.title = `FOCUS mouse=${mouseOutline}/${cs.outlineStyle}/${cs.outlineColor} kb=${kbOutline} active=${document.activeElement?.className || document.activeElement?.tagName} treeFV=${tree.matches(":focus-visible")}`;
  }, 2600);
}

// ?railcollapsed=1 —— 预览侧栏收起态（顶栏按钮方向 / 标签栏展开按钮）
if (q.has("railcollapsed")) {
  setTimeout(async () => {
    const m = await import("./store");
    m.state.railCollapsed = true;
    document.title = "RAIL collapsed";
  }, 1000);
}

// ?dragdemo=1 —— 模拟拖拽悬停在文件夹上，检查高亮
if (q.has("dragdemo")) {
  setTimeout(async () => {
    const rows = [...document.querySelectorAll<HTMLElement>(".tree-row")].filter(
      (r) => !r.classList.contains("pin-head") && r.dataset.path,
    );
    const folder = rows.find((r) => r.classList.contains("dir"));
    const file = rows.find((r) => !r.classList.contains("dir")) ?? rows.find((r) => r !== folder);
    if (!folder || !file) {
      document.title = `DRAGDEMO rows=${rows.length}`;
      return;
    }
    if (!file || !folder) {
      document.title = "DRAGDEMO no-rows";
      return;
    }
    const f = file.getBoundingClientRect();
    file.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, button: 0, clientX: f.left + 40, clientY: f.top + 10,
    }));
    const g = folder.getBoundingClientRect();
    window.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, clientX: g.left + 60, clientY: g.top + 12,
    }));
    await new Promise((r) => setTimeout(r, 250));
    const gh = document.querySelector<HTMLElement>(".tree-drag-ghost");
    const gr = gh?.getBoundingClientRect();
    document.title = `DRAGDEMO file=${file.querySelector(".label")?.textContent} folder=${folder.querySelector(".label")?.textContent} ok=${folder.classList.contains("drop-ok")} ghost=${gh ? "yes" : "no"}@${Math.round(gr?.left ?? -1)},${Math.round(gr?.top ?? -1)} ${Math.round(gr?.width ?? 0)}x${Math.round(gr?.height ?? 0)}`;
  }, 3400);
}
