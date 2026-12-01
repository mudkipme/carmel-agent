import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { KnowledgeSourcePreview } from "@carmel-agent/shared";

export const DEFAULT_EXCLUDED_SEGMENTS = new Set(["node_modules", "vendor", "dist", "build"]);
export const MAX_KNOWLEDGE_DOC_BYTES = 2 * 1024 * 1024;
const PREVIEW_MAX_ENTRIES = 2_000;
const PREVIEW_MAX_MS = 250;
const PREVIEW_MAX_SAMPLES = 50;

// Dynamic programming glob matching avoids regex backtracking on adversarial wildcard patterns.
function segmentMatches(pattern: string, name: string): boolean {
  let row = Array<boolean>(name.length + 1).fill(false);
  row[0] = true;
  for (const ch of pattern) {
    const next = Array<boolean>(name.length + 1).fill(false);
    next[0] = ch === "*" && row[0]!;
    for (let j = 1; j <= name.length; j++) {
      next[j] =
        ch === "*" ? row[j]! || next[j - 1]! : row[j - 1]! && (ch === "?" || ch === name[j - 1]);
    }
    row = next;
  }
  return row[name.length]!;
}

export function globMatches(pattern: string, relativePath: string): boolean {
  const parts = relativePath.split("/");
  let row = Array<boolean>(parts.length + 1).fill(false);
  row[0] = true;
  for (const segment of pattern.split("/")) {
    const next = Array<boolean>(parts.length + 1).fill(false);
    next[0] = segment === "**" && row[0]!;
    for (let j = 1; j <= parts.length; j++) {
      next[j] =
        segment === "**"
          ? row[j]! || next[j - 1]!
          : row[j - 1]! && segmentMatches(segment, parts[j - 1]!);
    }
    row = next;
  }
  return row[parts.length]!;
}

export function normalizeIgnorePatterns(patterns: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (!trimmed || trimmed.startsWith("#") || trimmed.includes("\\")) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function matchedIgnorePattern(
  relativePath: string,
  ignorePatterns: readonly string[],
): string | undefined {
  if (!ignorePatterns.length) return undefined;
  const parts = relativePath.split("/");
  for (const raw of ignorePatterns) {
    const pattern = raw.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (!pattern || pattern.startsWith("#")) continue;
    if (parts.some((_, index) => globMatches(pattern, parts.slice(0, index + 1).join("/")))) {
      return pattern;
    }
  }
  return undefined;
}

export function isDefaultExcludedSegment(segment: string): boolean {
  return !segment || segment.startsWith(".") || DEFAULT_EXCLUDED_SEGMENTS.has(segment);
}

export async function previewKnowledgeDirectory(
  root: string,
  ignorePatterns: readonly string[],
): Promise<KnowledgeSourcePreview> {
  const normalized = normalizeIgnorePatterns(ignorePatterns);
  const deadline = Date.now() + PREVIEW_MAX_MS;
  let scanned = 0;
  let included = 0;
  let excluded = 0;
  let truncated = false;
  const samples: KnowledgeSourcePreview["samples"] = [];

  const recordSample = (sample: KnowledgeSourcePreview["samples"][number]) => {
    if (samples.length < PREVIEW_MAX_SAMPLES) samples.push(sample);
  };

  const stack: string[] = [""];
  while (stack.length) {
    if (scanned >= PREVIEW_MAX_ENTRIES || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const relDir = stack.pop()!;
    const absDir = relDir ? join(root, relDir) : root;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (scanned >= PREVIEW_MAX_ENTRIES || Date.now() >= deadline) {
        truncated = true;
        break;
      }
      scanned++;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isDefaultExcludedSegment(entry.name)) {
        excluded++;
        recordSample({ path: relPath, included: false, reason: "Excluded by default rule." });
        continue;
      }
      const rule = matchedIgnorePattern(relPath, normalized);
      if (rule) {
        excluded++;
        recordSample({ path: relPath, included: false, reason: "Matched ignore pattern.", rule });
        continue;
      }
      const absPath = join(absDir, entry.name);
      let info;
      try {
        info = await lstat(absPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) {
        excluded++;
        recordSample({ path: relPath, included: false, reason: "Symlinks are not indexed." });
        continue;
      }
      if (info.isDirectory()) {
        stack.push(relPath);
        continue;
      }
      if (!info.isFile()) continue;
      if (!entry.name.endsWith(".md")) {
        excluded++;
        recordSample({ path: relPath, included: false, reason: "Only .md files are indexed." });
        continue;
      }
      if (info.size > MAX_KNOWLEDGE_DOC_BYTES) {
        excluded++;
        recordSample({ path: relPath, included: false, reason: "Exceeds the 2 MiB size limit." });
        continue;
      }
      included++;
      recordSample({ path: relPath, included: true, reason: "Included Markdown document." });
    }
  }

  return { included, excluded, truncated, samples };
}
