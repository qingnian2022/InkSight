<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, nextTick, ref } from "vue";
import {
  createDocIn,
  importInto,
  isPinned,
  movePath,
  newDoc,
  openDataFolder,
  openDoc,
  refresh,
  renamePath,
  state,
  toggleExpand,
  trashPath,
  visibleRows,
} from "../store";
import type { FsNode } from "../types";
import { isSpreadsheetPath } from "../api";
import Icon from "./Icon.vue";
import SidebarGlyph from "./SidebarGlyph.vue";

const treeEl = ref<HTMLElement | null>(null);
const searchEl = ref<HTMLInputElement | null>(null);
const query = ref("");
const focusIndex = ref(-1);
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const searchShortcut = isMac ? "⌘K" : "Ctrl K";

/* ---------- 目录搜索：扁平遍历整棵树，自动保留命中文件及其上级目录 ---------- */
type TreeRow = { node: FsNode; depth: number; key: string; pinnedCopy: boolean };

const searchRows = computed<TreeRow[] | null>(() => {
  const kw = query.value.trim().toLowerCase();
  if (!kw) return null;
  const walk = (nodes: FsNode[], depth: number): TreeRow[] => {
    const out: TreeRow[] = [];
    for (const node of nodes) {
      // 置顶区是原目录的镜像，搜索只走原位置，避免同一篇文档出现两次
      if (node.isVirtual) continue;
      if (node.isDir) {
        const kids = walk(node.children ?? [], depth + 1);
        if (kids.length || node.name.toLowerCase().includes(kw)) {
          out.push({ node, depth, key: node.path, pinnedCopy: false }, ...kids);
        }
      } else if (node.name.toLowerCase().includes(kw)) {
        out.push({ node, depth, key: node.path, pinnedCopy: false });
      }
    }
    return out;
  };
  return walk(state.tree, 0);
});

const displayRows = computed<TreeRow[]>(() => searchRows.value ?? visibleRows.value);

function clearSearch() {
  query.value = "";
  searchEl.value?.blur();
}

function focusSearch() {
  searchEl.value?.focus();
  searchEl.value?.select();
}

function onGlobalKey(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  const target = event.target as Element | null;
  // 弹窗打开时，不让全局搜索快捷键把焦点抢到遮罩后面
  if (target?.closest?.('[role="dialog"]')) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    focusSearch();
  }
}

onMounted(() => window.addEventListener("keydown", onGlobalKey));

function onRow(node: FsNode) {
  // 刚结束拖拽的那次点击不当作「打开/展开」
  if (Date.now() - lastDragEnd < 250) return;
  if (node.isDir) toggleExpand(node.path);
  else void openDoc(node);
}

/* ---------- 拖拽移动（文件 / 文件夹 → 文件夹，或拖到空白处回根目录） ---------- */
const drag = ref<{ path: string; name: string; isDir: boolean } | null>(null);
const ghost = ref<{ x: number; y: number } | null>(null);
const drop = ref<{ highlight: string; targetDir: string; ok: boolean } | null>(null);
const dragIcon = computed(() => {
  if (drag.value?.isDir) return "folder";
  if (drag.value?.path && isSpreadsheetPath(drag.value.path)) return "table";
  return "file";
});

let armed: { path: string; name: string; isDir: boolean; el: HTMLElement } | null = null;
let startPt: { x: number; y: number } | null = null;
let lastDragEnd = 0;

function isUnder(path: string, dir: string) {
  return path === dir || path.startsWith(`${dir}\\`) || path.startsWith(`${dir}/`);
}

function parentOf(path: string) {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : "";
}

function findRowNode(path: string) {
  return visibleRows.value.find((r) => r.node.path === path)?.node ?? null;
}

function onDragStart(event: PointerEvent, row: { node: FsNode }) {
  if (event.button !== 0 || !state.root) return;
  if (row.node.isVirtual) return;
  const target = event.target as HTMLElement;
  if (target.closest(".twisty") || target.closest("button")) return;
  armed = {
    path: row.node.path,
    name: row.node.name,
    isDir: row.node.isDir,
    el: event.currentTarget as HTMLElement,
  };
  startPt = { x: event.clientX, y: event.clientY };
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd);
}

function onDragMove(event: PointerEvent) {
  if (!armed || !startPt) return;
  if (!drag.value) {
    if (Math.hypot(event.clientX - startPt.x, event.clientY - startPt.y) < 5) return;
    drag.value = { path: armed.path, name: armed.name, isDir: armed.isDir };
    armed.el.classList.add("dragging");
    treeEl.value?.classList.add("dragging-active");
  }
  event.preventDefault();
  ghost.value = { x: event.clientX, y: event.clientY };
  updateDrop(event.clientX, event.clientY);
}

function updateDrop(x: number, y: number) {
  if (!drag.value) return;
  const under = document.elementFromPoint(x, y);
  const rowEl = under?.closest<HTMLElement>(".tree-row");
  if (!rowEl) {
    drop.value = under?.closest(".tree") ? { highlight: "", targetDir: state.root, ok: true } : null;
    return;
  }
  if (rowEl.classList.contains("pin-head")) {
    drop.value = { highlight: "", targetDir: "", ok: false };
    return;
  }
  const path = rowEl.dataset.path;
  if (!path) {
    drop.value = null;
    return;
  }
  const node = findRowNode(path);
  const targetDir = node?.isDir ? node.path : parentOf(path);
  if (!targetDir) {
    drop.value = null;
    return;
  }
  const ok = !isUnder(targetDir, drag.value.path);
  drop.value = { highlight: path, targetDir, ok };
}

async function onDragEnd() {
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  const moved = drag.value;
  const target = drop.value;

  armed?.el.classList.remove("dragging");
  treeEl.value?.classList.remove("dragging-active");
  armed = null;
  startPt = null;
  drag.value = null;
  ghost.value = null;
  drop.value = null;

  if (!moved || !target) return;
  lastDragEnd = Date.now();
  if (!target.ok || !target.targetDir) return;
  await movePath(moved.path, target.targetDir);
}

onBeforeUnmount(() => {
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  window.removeEventListener("keydown", onGlobalKey);
});

/* ---------- 行内快捷操作（不触发整行的展开 / 打开） ---------- */
function openRowMenu(event: MouseEvent) {
  const btn = event.currentTarget as HTMLElement | null;
  const rowEl = btn?.closest<HTMLElement>(".tree-row");
  if (!rowEl) return;
  const r = (btn ?? rowEl).getBoundingClientRect();
  rowEl.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: r.left,
      clientY: r.bottom,
    }),
  );
}

function rowStyle(row: TreeRow) {
  if (row.node.isVirtual) return undefined;
  if (row.pinnedCopy) {
    // 置顶区顶层条目不再缩进；展开置顶文件夹时，它的子项按层级缩进
    if (row.depth <= 1) return undefined;
    const depth = row.depth - 1;
    return {
      paddingLeft: `${8 + depth * 16}px`,
      "--depth": String(depth),
    };
  }
  return {
    paddingLeft: `${8 + row.depth * 16}px`,
    "--depth": String(row.depth),
  };
}

/** 分隔线挂在「置顶子树最后一行」之后：展开时是最后一个子项，折叠时是「置顶」行本身。 */
/** 键盘导航：↑↓ 移动、→← 展开收起、Enter 打开、F2 重命名、Delete 删除 */
async function onTreeKey(event: KeyboardEvent) {
  const list = rowsWithSep.value;
  if (!list.length) return;
  if (focusIndex.value < 0) focusIndex.value = 0;
  const row = list[focusIndex.value];

  switch (event.key) {
    case "ArrowDown":
      event.preventDefault();
      focusIndex.value = Math.min(list.length - 1, focusIndex.value + 1);
      break;
    case "ArrowUp":
      event.preventDefault();
      focusIndex.value = Math.max(0, focusIndex.value - 1);
      break;
    case "Home":
      event.preventDefault();
      focusIndex.value = 0;
      break;
    case "End":
      event.preventDefault();
      focusIndex.value = list.length - 1;
      break;
    case "ArrowRight":
      if (row.node.isDir && !state.expanded.has(row.node.path)) {
        event.preventDefault();
        toggleExpand(row.node.path);
      }
      break;
    case "ArrowLeft":
      if (row.node.isDir && state.expanded.has(row.node.path)) {
        event.preventDefault();
        toggleExpand(row.node.path);
      }
      break;
    case "Enter":
      event.preventDefault();
      onRow(row.node);
      break;
    case "F2":
      if (!row.node.isVirtual) {
        event.preventDefault();
        await renamePath(row.node.path, row.node.name);
      }
      break;
    case "Delete":
      if (!row.node.isVirtual) {
        event.preventDefault();
        await trashPath(row.node.path, row.node.name);
      }
      break;
    default:
      return;
  }

  await nextTick();
  const el = treeEl.value?.querySelector<HTMLElement>(`[data-idx="${focusIndex.value}"]`);
  el?.scrollIntoView({ block: "nearest" });
}

const rowsWithSep = computed(() => {
  const list = displayRows.value;
  const rows = list.map((row) => ({ ...row, sepAfter: false }));
  // 搜索态按命中顺序直接展示，不再硬插置顶区分隔留白
  if (searchRows.value) return rows;
  const vIdx = rows.findIndex((r) => r.node.isVirtual);
  if (vIdx >= 0) {
    let j = vIdx + 1;
    while (j < rows.length && rows[j].depth !== 0) j += 1;
    rows[j - 1].sepAfter = true;
  }
  return rows;
});
</script>

<template>
  <aside class="sidebar" aria-label="知识库目录">
    <div class="rail-head">
      <button
        class="vault-switch"
        title="在文件资源管理器中打开知识库目录"
        aria-label="我的知识库，在文件资源管理器中打开"
        @click="openDataFolder"
      >
        <span class="vault-avatar" aria-hidden="true">
          <Icon name="folder" :size="14" />
        </span>
        <span>我的知识库</span>
        <Icon name="external" :size="12" class="chev" aria-hidden="true" />
      </button>
      <span class="rail-head-spacer" />
      <button class="tool-btn accent" title="新建文档 Ctrl+N" aria-label="新建文档" @click="() => newDoc()">
        <Icon name="plus" :size="15" />
      </button>
      <button class="tool-btn" title="刷新目录" aria-label="刷新目录" @click="refresh">
        <Icon name="refresh" :size="15" />
      </button>
      <button
        class="tool-btn sidebar-collapse-btn"
        :aria-pressed="state.railCollapsed"
        title="收起侧栏 Ctrl+\"
        aria-label="收起侧栏"
        @click="state.railCollapsed = !state.railCollapsed"
      >
        <SidebarGlyph :size="16" />
      </button>
    </div>

    <label class="tree-search">
      <Icon name="search" :size="13" aria-hidden="true" />
      <input
        ref="searchEl"
        v-model="query"
        type="text"
        placeholder="搜索文档…"
        aria-label="搜索文档"
        autocomplete="off"
        spellcheck="false"
        @keydown.esc.stop="clearSearch"
        @keydown.down.prevent="treeEl?.focus()"
      />
      <kbd aria-hidden="true">{{ searchShortcut }}</kbd>
    </label>

    <div
      ref="treeEl"
      class="tree"
      role="tree"
      tabindex="0"
      :aria-activedescendant="focusIndex >= 0 ? `tree-row-${focusIndex}` : undefined"
      @keydown="onTreeKey"
    >
      <TransitionGroup name="tree">
        <div
          v-for="(row, idx) in rowsWithSep"
          :key="row.key"
          :id="`tree-row-${idx}`"
          :data-idx="idx"
          class="tree-row"
          role="treeitem"
          :data-path="row.node.isVirtual ? undefined : row.node.path"
          :aria-expanded="row.node.isDir ? state.expanded.has(row.node.path) : undefined"
          :aria-selected="!row.pinnedCopy && row.node.path === state.activePath"
          :class="{
            dragging: drag?.path === row.node.path,
            'drop-ok': !!drop?.ok && drop.highlight === row.node.path,
            'drop-bad': !!drop && !drop.ok && drop.highlight === row.node.path,
            selected: !row.pinnedCopy && row.node.path === state.activePath,
            focused: idx === focusIndex,
            dir: row.node.isDir,
            'pin-head': row.node.isVirtual,
            'pinned-card': row.pinnedCopy && row.depth === 1,
            'has-sep': row.sepAfter,
          }"
          :style="rowStyle(row)"
          @click="focusIndex = idx; onRow(row.node)"
          @pointerdown="onDragStart($event, row)"
        >
          <span
            v-if="row.depth > 0 && !row.node.isVirtual && !row.pinnedCopy"
            class="tree-guides"
            aria-hidden="true"
          />
          <span
            class="twisty"
            :class="{
              blank: !row.node.isDir,
              open: row.node.isDir && state.expanded.has(row.node.path),
            }"
            @click.stop="row.node.isDir && toggleExpand(row.node.path)"
          >
            <Icon v-if="row.node.isDir" name="chevron-right" :size="18" />
          </span>
          <span v-if="row.node.isDir && !row.node.isVirtual" class="ico-chip">
            <Icon name="folder" :size="14" />
          </span>
          <span v-else-if="row.node.isVirtual" class="pin-head-ico">
            <Icon name="pin" :size="14" />
          </span>
          <span v-else class="file-ico" :class="{ 'xlsx-ico': isSpreadsheetPath(row.node.path) }">
            <Icon :name="isSpreadsheetPath(row.node.path) ? 'table' : 'file'" :size="15" />
          </span>
          <span class="label">{{ row.node.name }}</span>
          <span
            v-if="row.node.isDir && (row.node.children?.length ?? 0) > 0"
            class="tree-count"
          >{{ row.node.children?.length }}</span>
          <Icon
            v-if="!row.node.isVirtual && isPinned(row.node.path)"
            class="pin-mark"
            name="pin"
            :size="13"
            title="已置顶"
          />
          <span
            v-if="!row.pinnedCopy && row.node.path === state.activePath && state.saveState === 'dirty'"
            class="pen"
            title="未保存"
          />
          <span v-if="row.node.isDir && !row.node.isVirtual" class="row-actions">
            <button
              type="button"
              title="在此新建文档"
              aria-label="在此新建文档"
              @click.stop="createDocIn(row.node.path)"
            >
              <Icon name="plus" :size="12" />
            </button>
            <button
              type="button"
              title="更多操作"
              aria-label="更多操作"
              @click.stop="openRowMenu($event)"
            >
              <Icon name="more" :size="13" />
            </button>
          </span>
        </div>

        <div v-if="query.trim() && !rowsWithSep.length" key="__search-empty" class="tree-empty search-empty">
          <Icon name="search" :size="20" />
          <p>没有匹配的文档</p>
          <span>换个关键词试试，或清除搜索查看全部目录。</span>
          <button class="tree-empty-btn" @click="clearSearch">清除搜索</button>
        </div>

        <div v-else-if="state.root && !visibleRows.length && !query.trim()" key="__empty" class="tree-empty">
          <Icon name="file" :size="20" />
          <p>知识库还是空的</p>
          <span>右键目录树可导入已有的 Markdown 文件，或新建一篇。</span>
          <button class="tree-empty-btn" @click="importInto(state.root)">导入 Markdown…</button>
        </div>
      </TransitionGroup>
    </div>

    <div class="rail-footer" :title="state.root || '数据目录初始化中…'">
      <span class="rail-path">
        {{ state.root || "数据目录初始化中…" }}{{ state.dataFallback ? "（AppData 降级）" : "" }}
      </span>
      <span class="rail-dot" :class="{ ready: !!state.root }" aria-hidden="true" />
    </div>
    <Teleport to="body">
      <div
        v-if="ghost"
        class="tree-drag-ghost"
        :style="{ left: `${ghost.x + 14}px`, top: `${ghost.y + 10}px` }"
      >
        <Icon :name="dragIcon" :size="14" />
        <span>{{ drag?.name }}</span>
      </div>
    </Teleport>
  </aside>
</template>
