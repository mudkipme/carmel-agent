/** Fenced code block language an agent uses for an interactive view in its reply. */
export const GENERATIVE_UI_LANGUAGE = "ui";

const GENERATIVE_UI_BLOCK = new RegExp(
  `^[ \\t]*(\`{3,}|~{3,})${GENERATIVE_UI_LANGUAGE}[ \\t]*\\r?\\n[\\s\\S]*?(?:^[ \\t]*\\1[\`~]*[ \\t]*\\r?$|(?![\\s\\S]))`,
  "gm",
);

/** Swap interactive views for plain text on surfaces that cannot run them. */
export const replaceGenerativeUi = (text: string, replacement: string) =>
  text.replace(GENERATIVE_UI_BLOCK, () => replacement).trim();
