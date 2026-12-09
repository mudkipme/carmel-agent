import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export type EditorLanguage =
  | "css"
  | "html"
  | "javascript"
  | "json"
  | "jsx"
  | "markdown"
  | "plaintext"
  | "python"
  | "tsx"
  | "typescript"
  | "xml"
  | "yaml";

const FACTORIES: Partial<Record<EditorLanguage, () => Extension>> = {
  css,
  html,
  javascript,
  json,
  markdown,
  python,
  xml,
  yaml,
  jsx: () => javascript({ jsx: true }),
  tsx: () => javascript({ jsx: true, typescript: true }),
  typescript: () => javascript({ typescript: true }),
};

const EXTS: Record<string, EditorLanguage> = {
  css: "css",
  html: "html",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
};

export const mix = (token: string, pct: number) =>
  `color-mix(in oklch, var(--${token}) ${pct}%, transparent)`;
export const languageExtension = (lang: EditorLanguage): Extension => FACTORIES[lang]?.() ?? [];

const b1 = "1px solid var(--border)";
export const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-monospace)", lineHeight: "1.6" },
  ".cm-content": { padding: "8px 0", caretColor: "var(--foreground)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: mix("primary", 22),
  },
  ".cm-activeLine": { backgroundColor: mix("muted-foreground", 8) },
  ".cm-selectionMatch": { backgroundColor: mix("primary", 16) },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--muted-foreground)",
    border: "none",
    borderRight: b1,
  },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--foreground)" },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--muted)",
    color: "var(--muted-foreground)",
    border: b1,
    borderRadius: "var(--radius-sm)",
    padding: "0 4px",
  },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    backgroundColor: mix("primary", 18),
    outline: "none",
  },
  ".cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket": {
    backgroundColor: mix("destructive", 22),
  },
  ".cm-panels": {
    backgroundColor: "var(--card)",
    color: "var(--card-foreground)",
    borderColor: "var(--border)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: b1 },
  ".cm-panels.cm-panels-bottom": { borderTop: b1 },
  ".cm-panel input, .cm-panel button, .cm-panel select": {
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
    border: b1,
    borderRadius: "var(--radius-sm)",
    padding: "1px 4px",
  },
  ".cm-panel label": { color: "var(--muted-foreground)" },
  ".cm-searchMatch": { backgroundColor: mix("color-purple", 40) },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: mix("color-purple", 70) },
  ".cm-tooltip": {
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    border: b1,
    borderRadius: "var(--radius-md)",
  },
});

const syntaxHighlightStyle = HighlightStyle.define([
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: "var(--syntax-comment)",
    fontStyle: "italic",
  },
  { tag: [t.keyword, t.moduleKeyword, t.modifier, t.self, t.null], color: "var(--syntax-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syntax-string)" },
  {
    tag: [
      t.number,
      t.bool,
      t.atom,
      t.constant(t.variableName),
      t.typeName,
      t.className,
      t.namespace,
    ],
    color: "var(--syntax-constant)",
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName],
    color: "var(--syntax-entity)",
  },
  { tag: t.tagName, color: "var(--syntax-tag)" },
  {
    tag: [t.propertyName, t.attributeName, t.operator, t.operatorKeyword, t.derefOperator],
    color: "var(--syntax-variable)",
  },
  {
    tag: [t.variableName, t.definition(t.variableName), t.punctuation, t.separator, t.bracket],
    color: "var(--foreground)",
  },
  { tag: [t.heading, t.strong], color: "var(--syntax-entity)", fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: [t.link, t.url], color: "var(--link)", textDecoration: "underline" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.meta, t.processingInstruction], color: "var(--syntax-comment)" },
  { tag: t.invalid, color: "var(--destructive)" },
]);

export const themeExtensions = (dark: boolean): Extension => [
  EditorView.darkTheme.of(dark),
  syntaxHighlighting(syntaxHighlightStyle),
];
export const isDarkTheme = (pref: string) =>
  pref === "dark"
    ? true
    : pref === "light"
      ? false
      : document.documentElement.dataset.theme === "dark";
export const inferLanguage = (filePath: string): EditorLanguage =>
  EXTS[filePath.split(".").pop()?.toLowerCase() ?? ""] ?? "plaintext";
