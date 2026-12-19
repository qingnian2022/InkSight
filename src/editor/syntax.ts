import { HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/**
 * 代码块内的语法配色（对齐 markview-vue 的 GitHub Light / Dark）。
 * 颜色走代码块专属 CSS 变量（见 tokens.css 的 --mv-code-syn-*），切换深浅色时不用重建编辑器。
 */
export const syntaxHighlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.modifier],
    color: "var(--mv-code-syn-keyword)",
  },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--mv-code-syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--mv-code-syn-number)" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--mv-code-syn-comment)",
    fontStyle: "italic",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--mv-code-syn-function)",
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.tagName],
    color: "var(--mv-code-syn-type)",
  },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--mv-code-syn-function)" },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: "var(--mv-code-syn-punct)" },
  {
    tag: [tags.definition(tags.variableName), tags.local(tags.variableName)],
    color: "var(--text-primary)",
  },
]);
