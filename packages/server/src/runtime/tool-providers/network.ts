import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { ToolRegistration } from "../../effectors/pi-durable/index.ts";
import { defineJsonTool } from "../tools.ts";

const USER_AGENT = "Mozilla/5.0 (compatible; CarmelAgent/0.1)";
const MAX_FETCH_BYTES = 8 * 1024 * 1024;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const truncate = (text: string, max: number) =>
  text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };

export type ExtractedArticle = {
  markdown: string;
  title: string;
  author: string;
  published: string;
  site: string;
  wordCount: number;
  extractorType?: string;
};

export async function extractArticleMarkdown(
  html: string,
  url: string,
  signal?: AbortSignal,
): Promise<ExtractedArticle | undefined> {
  const res = await Defuddle(parseHTML(html).document, url, {
    markdown: true,
    fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? signal }),
  });
  const markdown = str(res.content);
  return markdown
    ? {
        markdown,
        title: str(res.title),
        author: str(res.author),
        published: str(res.published),
        site: str(res.site),
        wordCount: typeof res.wordCount === "number" ? res.wordCount : 0,
        extractorType: res.extractorType,
      }
    : undefined;
}

export function looksLikeHtml(contentType: string | null, body: string) {
  const media = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return media
    ? media === "text/html" || media === "application/xhtml+xml"
    : /^\s*(<!doctype\s+html|<html[\s>])/i.test(body.slice(0, 1000));
}

async function readResponseText(response: Response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if ((total += value.byteLength) > MAX_FETCH_BYTES)
        throw new Error(`The response is larger than ${MAX_FETCH_BYTES / (1024 * 1024)} MiB.`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const clampedInt = (min: number, max: number, fallback: number, description: string) =>
  z
    .number()
    .describe(description)
    .optional()
    .transform((v) =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.max(min, Math.min(max, Math.floor(v)))
        : fallback,
    );

export function createNetworkTools(): ToolRegistration[] {
  return [
    defineJsonTool({
      name: "exa_search",
      description:
        "Search the web with Exa. Use this when current external information, documentation, sources, or web discovery is needed.",
      schema: z
        .object({
          query: z.string().trim().min(1).describe("Search query."),
          numResults: clampedInt(
            1,
            10,
            5,
            "Number of results to return. Defaults to 5, maximum 10.",
          ),
          includeText: z
            .boolean()
            .default(false)
            .describe("Whether to include page text snippets in addition to highlights."),
          maxCharacters: clampedInt(
            500,
            12000,
            3000,
            "Maximum text characters per result when includeText is true.",
          ),
        })
        .strict(),
      executionMode: "parallel",
      raw: true,
      execute: async ({ query, numResults, includeText, maxCharacters }, _api, context) => {
        const apiKey = process.env.EXA_API_KEY;
        if (!apiKey) throw new Error("EXA_API_KEY is required for exa_search.");
        const res = await fetch("https://api.exa.ai/search", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey },
          body: JSON.stringify({
            query,
            numResults,
            contents: includeText
              ? { text: { maxCharacters }, highlights: true }
              : { highlights: true },
          }),
          signal: context.abortSignal,
        });
        const text = await res.text();
        let data: unknown;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { text };
        }
        if (!res.ok) {
          const msg =
            typeof data === "object" && data && "error" in data && typeof data.error === "string"
              ? data.error
              : text || "Exa search failed";
          throw new Error(`Exa search failed: ${msg}`);
        }
        const results = (
          data && typeof data === "object" && "results" in data && Array.isArray(data.results)
            ? data.results
            : []
        ).filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
        );
        const formatted = results.length
          ? results
              .map((r, i) => {
                const hl = Array.isArray(r.highlights) ? r.highlights.map(str).filter(Boolean) : [];
                return [
                  `${i + 1}. ${str(r.title) || "Untitled"}`,
                  str(r.url) && `URL: ${str(r.url)}`,
                  str(r.publishedDate) && `Published: ${str(r.publishedDate)}`,
                  str(r.author) && `Author: ${str(r.author)}`,
                  hl.length > 0 && `Highlights:\n${hl.map((h) => `- ${h}`).join("\n")}`,
                  str(r.text) && `Text:\n${str(r.text)}`,
                ]
                  .filter(Boolean)
                  .join("\n");
              })
              .join("\n\n")
          : "No search results.";
        return {
          output: [{ type: "text", text: formatted }],
          details: JSON.parse(JSON.stringify(data)),
        };
      },
    }),
    defineJsonTool({
      name: "fetch_url",
      description:
        "Fetch a URL. The default markdown format strips navigation, ads, and boilerplate and returns the page's main content; html/text return the response body as sent.",
      schema: z
        .object({
          url: z.string().trim().min(1).describe("URL to fetch."),
          format: z
            .enum(["markdown", "html", "text"])
            .default("markdown")
            .describe(
              "markdown (default) extracts the page's main content; html/text return the raw response body.",
            ),
          maxCharacters: clampedInt(
            500,
            30000,
            12000,
            "Maximum characters to return. Defaults to 12000.",
          ),
        })
        .strict(),
      executionMode: "parallel",
      raw: true,
      execute: async ({ url, format, maxCharacters }, _api, context) => {
        const res = await fetch(url, {
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          signal: context.abortSignal,
        });
        if (!res.ok)
          throw new Error(`Fetch failed with ${res.status}: ${await readResponseText(res)}`);
        const contentType = res.headers.get("content-type"),
          body = await readResponseText(res);
        const details = { url: res.url || url, status: res.status, contentType, format };
        if (format === "markdown" && looksLikeHtml(contentType, body)) {
          const article = await extractArticleMarkdown(body, details.url, context.abortSignal);
          if (article) {
            const { text, truncated } = truncate(article.markdown, maxCharacters);
            return {
              output: [{ type: "text", text }],
              details: {
                ...details,
                extracted: true,
                title: article.title,
                author: article.author,
                published: article.published,
                site: article.site,
                wordCount: article.wordCount,
                extractorType: article.extractorType ?? null,
                truncated,
              },
            };
          }
        }
        const { text, truncated } = truncate(body, maxCharacters);
        return {
          output: [{ type: "text", text }],
          details: { ...details, extracted: false, truncated },
        };
      },
    }),
  ];
}
