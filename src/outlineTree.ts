import type { OutlineItem } from "./types";

export interface OutlineTreeItem {
  /** 在扁平 outline 数组中的原始下标，用于点击跳转和高亮 */
  index: number;
  /** 相对文档最高级标题的层级深度，从 0 开始 */
  depth: number;
  item: OutlineItem;
  children: OutlineTreeItem[];
}

/** 把扁平标题列表组装成按父子关系嵌套的树，最多支持 6 级标题 */
export function buildOutlineTree(items: OutlineItem[]): OutlineTreeItem[] {
  if (!items.length) return [];
  const minLevel = Math.min(...items.map((item) => item.level));
  const roots: OutlineTreeItem[] = [];
  const stack: OutlineTreeItem[] = [];

  items.forEach((item, index) => {
    const depth = Math.max(0, Math.min(5, item.level - minLevel));
    const node: OutlineTreeItem = { index, depth, item, children: [] };
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  });

  return roots;
}