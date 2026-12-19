import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

/**
 * 富文本模式里代码块的 CodeMirror 主题。
 * 外观对齐 markview-vue 的 CodeBlock：13px / 1.625 行高、无行号、
 * GitHub Light / Dark 语法配色；颜色全部走代码块专属的 CSS 变量
 * （tokens.css 的 --mv-code-*，不改全局 --syn-* 色板），切深浅色时不用重建编辑器。
 */
const highlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.modifier, tags.definitionKeyword],
    color: "var(--mv-code-syn-keyword)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: "var(--mv-code-syn-string)",
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: "var(--mv-code-syn-number)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--mv-code-syn-comment)",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--mv-code-syn-function)",
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace],
    color: "var(--mv-code-syn-type)",
  },
  {
    // 内置类型 / 内置变量（number、string、console…）在 GitHub 主题里是蓝色
    tag: [tags.standard(tags.typeName), tags.standard(tags.variableName), tags.standard(tags.propertyName)],
    color: "var(--mv-code-syn-builtin)",
  },
  { tag: tags.tagName, color: "var(--mv-code-syn-tag)" },
  {
    tag: [tags.propertyName, tags.attributeName, tags.variableName],
    color: "var(--mv-code-syn-variable)",
  },
  {
    tag: [tags.operator, tags.punctuation, tags.bracket],
    color: "var(--mv-code-syn-punct)",
  },
  { tag: tags.link, color: "var(--mv-code-syn-string)", textDecoration: "underline" },
]);

export const codeTheme = [
  EditorView.theme({
    "&": {
      backgroundColor: "transparent",
      color: "var(--mv-code-text)",
      fontSize: "13px",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      lineHeight: "1.625",
      tabSize: "4",
    },
    // CodeMirror 自己用 .cm-cursor 画光标，隐藏原生细 caret，避免双光标
    ".cm-content": { padding: "16px 20px", caretColor: "transparent" },
    ".cm-line": { padding: "0" },
    // 行号不显示（markview 示例页的代码块没有行号）
    ".cm-gutters": { display: "none" },
    ".cm-activeLine": { backgroundColor: "transparent" },
    ".cm-cursor": {
      borderLeftColor: "var(--accent)",
      borderLeftWidth: "var(--caret-width, 3px)",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "var(--accent-soft) !important",
    },
  }),
  syntaxHighlighting(highlight),
];