import { parse } from "yaml";
import { basename, dirname, join } from "node:path";
import { parseSlashCommand, type PromptInput } from "@carmel-agent/shared";
import type { Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../../errors.ts";

export type Skill = {
  name: string;
  description: string;
  content: string;
  filePath: string;
  disableModelInvocation?: boolean;
  source?: "builtin";
};
export type PromptTemplate = { name: string; content: string; description?: string };
export type SkillDiagnostic = { type: "warning"; message: string; path: string };
export type PromptTemplateDiagnostic = SkillDiagnostic;

function frontmatter(text: string) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return {
    meta: m ? ((parse(m[1]!) as Record<string, unknown>) ?? {}) : {},
    content: (m ? text.slice(m[0].length) : text).trim(),
  };
}

const warn = (list: SkillDiagnostic[], path: string, error: unknown, ignoreMissing = true) => {
  if (!ignoreMissing || (error as { code?: string }).code !== "not_found")
    list.push({ type: "warning", path, message: errorMessage(error, String(error)) });
};

export async function loadSkills(env: ExecutionEnv, directory: string, context: Context) {
  const skills: Skill[] = [],
    diagnostics: SkillDiagnostic[] = [];
  const seen = new Set<string>();
  async function walk(path: string) {
    try {
      const canonical = getOrThrow(await env.canonicalPath(path, context));
      if (seen.has(canonical)) return;
      seen.add(canonical);
      const entries = getOrThrow(await env.listDir(path, context));
      if (entries.some((e) => e.name === "SKILL.md")) {
        const filePath = join(path, "SKILL.md");
        const { meta, content } = frontmatter(
          getOrThrow(await env.readTextFile(filePath, context)),
        );
        if (typeof meta.description !== "string" || !meta.description.trim())
          throw new Error("Skill description is required.");
        skills.push({
          name: typeof meta.name === "string" ? meta.name : basename(path),
          description: meta.description,
          content,
          filePath,
          ...(meta["disable-model-invocation"] === true ? { disableModelInvocation: true } : {}),
        });
        return;
      }
      for (const e of entries)
        if (e.kind === "directory" || e.kind === "symlink") await walk(join(path, e.name));
    } catch (error) {
      warn(diagnostics, path, error);
    }
  }
  await walk(directory);
  return { skills, diagnostics };
}

export async function loadPromptTemplates(env: ExecutionEnv, directory: string, context: Context) {
  const promptTemplates: PromptTemplate[] = [],
    diagnostics: PromptTemplateDiagnostic[] = [];
  try {
    for (const entry of getOrThrow(await env.listDir(directory, context))) {
      if (!entry.name.endsWith(".md")) continue;
      const path = join(directory, entry.name);
      try {
        const { meta, content } = frontmatter(getOrThrow(await env.readTextFile(path, context)));
        promptTemplates.push({
          name: basename(entry.name, ".md"),
          content,
          ...(typeof meta.description === "string" ? { description: meta.description } : {}),
        });
      } catch (error) {
        warn(diagnostics, path, error, false);
      }
    }
  } catch (error) {
    warn(diagnostics, directory, error);
  }
  return { promptTemplates, diagnostics };
}

const escapeXml = (s: string) =>
  s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);

export const formatSkillsForSystemPrompt = (skills: Skill[]) =>
  formatSkillsForPrompt(
    skills.map((s) => ({
      ...s,
      baseDir: dirname(s.filePath),
      disableModelInvocation: s.disableModelInvocation ?? false,
      sourceInfo: { path: s.filePath, source: "local", scope: "project", origin: "top-level" },
    })),
  );

export function formatSkillInvocation(skill: Skill, instructions = "") {
  const loc =
    skill.source === "builtin" ? ' source="builtin"' : ` location="${escapeXml(skill.filePath)}"`;
  const base = skill.source === "builtin" ? "" : `Base directory: ${dirname(skill.filePath)}\n`;
  return `<skill name="${escapeXml(skill.name)}"${loc}>\n${base}${skill.content}\n</skill>${instructions ? `\n\n${instructions}` : ""}`;
}

export function parseCommandArgs(text: string): string[] {
  const args: string[] = [];
  let cur = "",
    hasToken = false,
    quote: string | undefined,
    quoteStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && text[i + 1] === quote) {
        cur += quote;
        i++;
      } else if (ch === quote) quote = undefined;
      else cur += ch;
    } else if ((ch === '"' || ch === "'") && !hasToken) {
      quote = ch;
      quoteStart = i;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = "";
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
    if (quote && i === text.length - 1) {
      quote = undefined;
      cur = text[quoteStart]!;
      i = quoteStart;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

export function formatPromptTemplateInvocation(template: PromptTemplate, args: string[]) {
  const val = (k: string) =>
    k === "@" || k === "ARGUMENTS" ? args.join(" ") : args[Number(k) - 1];
  return template.content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_, target?: string, fallback?: string, start?: string, length?: string, simple?: string) => {
      if (target) return val(target) || fallback!;
      if (start) {
        const idx = Math.max(0, Number(start) - 1);
        return args.slice(idx, length ? idx + Number(length) : undefined).join(" ");
      }
      return val(simple!) ?? "";
    },
  );
}

export type PromptDispatch = {
  resources: { skills?: readonly Skill[]; promptTemplates?: readonly PromptTemplate[] };
  prompt(text: string, images?: PromptInput["images"]): Promise<void>;
};

export function dispatchPrompt(
  { resources, prompt }: PromptDispatch,
  text: string,
  images?: PromptInput["images"],
) {
  const cmd = parseSlashCommand(text);
  const skill = cmd?.skillName && resources.skills?.find((s) => s.name === cmd.skillName);
  const template = cmd && resources.promptTemplates?.find((t) => t.name === cmd.name);
  return prompt(
    skill
      ? formatSkillInvocation(skill, cmd!.args.trim())
      : template
        ? formatPromptTemplateInvocation(template, parseCommandArgs(cmd!.args))
        : text,
    images,
  );
}
