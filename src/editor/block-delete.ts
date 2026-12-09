import { $prose } from "@milkdown/kit/utils";
import { Plugin, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorState } from "@milkdown/kit/prose/state";
import { ANY_MARKER_RE } from "./markers";

const MARKER_RE = /\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|FOLD)\]/gi;

/** 去掉隐藏标记后还剩多少可见文字 */
function visibleText(node: { textContent: string }): string {
  return node.textContent.replace(MARKER_RE, "").replace(/^[/\s]+/, "").trim();
}


/**
 * 引用类块（提示块 / 折叠块）在首尾的删除行为。
 *
 * - 首字前 Backspace：解包成普通段落，保留文字，只去掉引用组件外壳。
 * - 末尾 Delete：删掉整块。
 * - 可见文字已被删光（只剩隐藏标记）：整块清掉。
 *
 * 标记 `[!TIP]` 是隐藏元数据，解包时要一起去掉，不能变成可见正文。
 */
export function deleteQuoteBlockAtEdge(
  state: EditorState,
  dispatch?: (tr: unknown) => void,
  key?: string,
): boolean {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;

  let depth = -1;
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === "blockquote") {
      depth = d;
      break;
    }
  }
  if (depth < 0) return false;

  const bq = $from.node(depth);
  const bqPos = $from.before(depth);
  const isBackspace = key === "Backspace";

  // 块里只剩隐藏标记（没有可见文字）：不管光标在哪，删除键一律清空整块
  const text = visibleText(bq);
  if (text.length === 0) {
    const tr = state.tr.delete(bqPos, bqPos + bq.nodeSize);
    dispatch?.(tr.scrollIntoView());
    return true;
  }

  if (isBackspace) {
    // 光标在该引用块第一个文字块的最前面
    const atStart = $from.pos === bqPos + 2;
    if (!atStart) return false;

    // 解包：用引用块的内容片段替换外壳，正文与内部块结构都留下
    let tr = state.tr;
    const first = bq.firstChild;
    if (first?.isTextblock) {
      const text = first.textContent;
      const m = ANY_MARKER_RE.exec(text);
      if (m) {
        const textStart = bqPos + 2;
        const hideFrom = /^[/\s]*$/.test(text.slice(0, m.index))
          ? textStart
          : textStart + m.index;
        let to = textStart + m.index + m[0].length;
        if (text[m.index + m[0].length] === " ") to += 1;
        tr = tr.delete(hideFrom, to);
      }
    }
    const quote = tr.doc.resolve(bqPos).nodeAfter;
    if (!quote) return false;
    tr = tr.replaceWith(bqPos, bqPos + quote.nodeSize, quote.content);
    tr.setSelection(TextSelection.near(tr.doc.resolve(bqPos + 1), 1));
    dispatch?.(tr.scrollIntoView());
    return true;
  }

  // 光标在该引用块最后一个文字块的最后面：整块删除
  const endPos = bqPos + bq.nodeSize - 2;
  if ($from.pos !== endPos) return false;
  const tr = state.tr.delete(bqPos, bqPos + bq.nodeSize);
  dispatch?.(tr.scrollIntoView());
  return true;
}

/**
 * 兜底清理：用户把提示块 / 折叠块里的可见文字删光后，只剩一个隐藏标记，
 * 看起来像"没删干净"。这里在删除型事务后，把**光标所在**的这类空块整块移除。
 *
 * 只处理光标所在的块，避免误删别处本来就空着的提示块；
 * 也只对「文字变少」的事务生效，所以刚插入的空块不会被删掉。
 */
export const emptyQuoteCleanup = $prose(
  () =>
    new Plugin({
      appendTransaction(trs, oldState, newState) {
        const changed = trs.some((tr) => tr.docChanged);
        if (!changed) return null;
        if (newState.doc.textContent.length >= oldState.doc.textContent.length) return null;

        const { $from } = newState.selection;
        for (let depth = $from.depth; depth > 0; depth -= 1) {
          const node = $from.node(depth);
          if (node.type.name !== "blockquote") continue;
          if (visibleText(node).length > 0) return null;
          const pos = $from.before(depth);
          return newState.tr.delete(pos, pos + node.nodeSize).scrollIntoView();
        }
        return null;
      },
    }),
);
