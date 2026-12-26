import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import remarkGfm from "remark-gfm";
import type { Mounted } from "pele";
import { GENERATIVE_UI_LANGUAGE, resolveCarmelLinks } from "@carmel-agent/shared";
import { CopyButton } from "@/components/harness/form-primitives";
import { api } from "@/lib/api";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import { agentFilesPath, workspaceFileFromHref } from "@/lib/file-links";
import { subtaskLinkTarget } from "@/lib/subtask-navigation";
import { cn } from "@/lib/utils";
import { workspaceChatPath } from "@/lib/workspace-layout";
import { ApiImage } from "./ApiImage";
import { GenerativeUiFrame, GenerativeUiPlaceholder } from "./GenerativeUi";
import { GenerativeUiContext } from "./generative-ui-context";
import { WorkspaceFileLinkAgentContext, WorkspaceFilePathContext } from "./workspace-file-links";

for (const [name, lang] of [
  ["javascript", javascript],
  ["typescript", typescript],
  ["python", python],
  ["html", xml],
  ["xml", xml],
  ["css", css],
  ["json", json],
  ["bash", bash],
  ["sql", sql],
] as const) {
  hljs.registerLanguage(name, lang);
}

const highlightCode = (code: string, language: string) =>
  language && hljs.getLanguage(language)
    ? hljs.highlight(code, { language }).value
    : hljs.highlightAuto(code).value;

function preserveSoftLineBreaks(markdown: string) {
  const lines = markdown.split(/(\r?\n)/);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (
      inFence ||
      lines[i + 1] === undefined ||
      !line.trim() ||
      line.endsWith("  ") ||
      line.endsWith("\\")
    )
      continue;
    lines[i] = `${line}  `;
  }
  return lines.join("");
}

const DIAGRAM_LIMITS = { limit: 50_000, outputLimit: 4_000_000, maxEdges: 5_000 } as const;
const FORBIDDEN_SVG_TAGS = new Set([
  "script",
  "style",
  "foreignobject",
  "a",
  "image",
  "use",
  "iframe",
  "object",
  "embed",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
]);
const UNSAFE_ATTR_VALUE =
  /(?:https?:|data:|blob:|javascript:|vbscript:|@import|image-set\s*\(|\/\/|\\)/i;
const SAFE_FRAGMENT_REF = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
let nextDiagramId = 0;

function sanitizeDiagramSvg(svg: string): Node {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.localName !== "svg" || doc.querySelector("parsererror"))
    throw new Error("Invalid diagram SVG");
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (FORBIDDEN_SVG_TAGS.has(el.localName.toLowerCase())) el.remove();
  }
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const hasUnsafeUrl = Array.from(attr.value.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)).some(
        (m) => !SAFE_FRAGMENT_REF.test(m[2]?.trim() ?? ""),
      );
      if (
        name === "href" ||
        name === "xlink:href" ||
        name.startsWith("on") ||
        (UNSAFE_ATTR_VALUE.test(attr.value) && name !== "xmlns") ||
        hasUnsafeUrl
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return document.importNode(root, true);
}

export function CodeBlock({
  code,
  language,
  label,
}: {
  code: string;
  language?: string;
  label?: string;
}) {
  const { i18n } = useLingui();
  const displayLanguage = language || "plaintext";
  const plainText = language === "text" || language === "plaintext";
  const highlighted = useMemo(
    () => (plainText ? "" : highlightCode(code, language ?? "")),
    [code, language, plainText],
  );
  const copyTitle = label
    ? i18n._("Copy {value}", { value: label.toLowerCase() })
    : i18n._("Copy code");

  return (
    <div className="code-block min-w-0 overflow-hidden rounded-lg border border-border/70 bg-muted/60">
      <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
        <span className="font-mono text-xs text-muted-foreground">{label ?? displayLanguage}</span>
        <CopyButton
          text={code}
          size="xs"
          label={i18n._("Copy")}
          copiedLabel={i18n._("Copied!")}
          title={copyTitle}
          aria-label={copyTitle}
          className="text-ui-smaller h-auto gap-1 rounded px-2 py-1 text-muted-foreground"
        />
      </div>
      <div className="max-h-96 overflow-auto">
        <pre className="m-0 p-4 font-mono text-xs leading-relaxed text-foreground">
          {plainText ? (
            <code className="hljs">{code}</code>
          ) : (
            <code
              className={`hljs language-${displayLanguage}`}
              dangerouslySetInnerHTML={{ __html: highlighted }}
            />
          )}
        </pre>
      </div>
    </div>
  );
}

function MermaidBlock({ code }: { code: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let cancelled = false;
    let diagram: Mounted | undefined;
    void import("pele")
      .then(({ mount }) => {
        if (cancelled) return;
        diagram = mount(container, code, {
          ...DIAGRAM_LIMITS,
          autoDirection: false,
          links: false,
          images: false,
          idPrefix: `carmel-diagram-${++nextDiagramId}`,
          sanitize: sanitizeDiagramSvg,
          onRender: () => setFailed(false),
          onError: () => setFailed(true),
        });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      diagram?.destroy();
      container.replaceChildren();
    };
  }, [code]);

  return (
    <div className="mermaid-block min-w-0">
      <div
        ref={containerRef}
        className={cn("mermaid-diagram min-w-0 overflow-hidden", failed && "h-0")}
        aria-hidden={failed || undefined}
      />
      {failed ? (
        <CodeBlock code={code} language="mermaid" />
      ) : (
        <SourceDetails code={code} language="mermaid" />
      )}
    </div>
  );
}

function SourceDetails({ code, language }: { code: string; language: string }) {
  return (
    <details className="mt-2">
      <summary className="w-fit cursor-pointer rounded text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
        <Trans>Source</Trans>
      </summary>
      <div className="mt-2">
        <CodeBlock code={code} language={language} />
      </div>
    </details>
  );
}

const MarkdownSourceContext = createContext("");

function GenerativeUiBlock({ code, start, end }: { code: string; start?: number; end?: number }) {
  const view = useContext(GenerativeUiContext);
  const block = useContext(MarkdownSourceContext).slice(start, end);
  const finished = /\n[ \t>]*(?:`{3,}|~{3,})\s*$/.test(block);
  if (!view || (!finished && !view.streaming)) return <CodeBlock code={code} language="html" />;
  if (!finished) return <GenerativeUiPlaceholder />;
  return (
    <div className="generative-ui min-w-0">
      <GenerativeUiFrame html={code} />
      <SourceDetails code={code} language="html" />
    </div>
  );
}

const components: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  table: ({ children, ...props }) => (
    <div className="my-4 overflow-x-auto">
      <table {...props}>{children}</table>
    </div>
  ),
  pre: ({ children, node }) => {
    const code = isValidElement<ComponentPropsWithoutRef<"code">>(children) ? children : null;
    const language = /language-(\w+)/.exec(code?.props.className ?? "")?.[1] ?? "text";
    const source = childrenToText(code?.props.children);
    return (
      <div className="mt-2">
        {language.toLowerCase() === "mermaid" ? (
          <MermaidBlock code={source} />
        ) : language === GENERATIVE_UI_LANGUAGE ? (
          <GenerativeUiBlock
            code={source}
            start={node?.position?.start.offset}
            end={node?.position?.end.offset}
          />
        ) : (
          <CodeBlock code={source} language={language} />
        )}
      </div>
    );
  },
};

export const MarkdownContent = memo(function MarkdownContent({
  content,
  thinking = false,
  preserveLineBreaks = true,
}: {
  content: string;
  thinking?: boolean;
  preserveLineBreaks?: boolean;
}) {
  const source = useMemo(
    () => resolveCarmelLinks(preserveLineBreaks ? preserveSoftLineBreaks(content) : content, ""),
    [content, preserveLineBreaks],
  );
  return (
    <div
      className={cn(
        "markdown-content max-w-none break-words [overflow-wrap:anywhere] [&>*:last-child]:mb-0",
        thinking ? "text-sm italic text-muted-foreground" : "text-foreground",
      )}
    >
      <MarkdownSourceContext value={source}>
        <Markdown remarkPlugins={[remarkGfm]} components={components}>
          {source}
        </Markdown>
      </MarkdownSourceContext>
    </div>
  );
});

function MarkdownLink({
  children,
  href,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const agentId = useContext(WorkspaceFileLinkAgentContext);
  const sourceFile = useContext(WorkspaceFilePathContext);
  const [params] = useSearchParams();
  const location = useLocation();
  if (href?.startsWith("/agents/")) {
    const subtask = subtaskLinkTarget(href, location);
    if (subtask)
      return (
        <Link {...props} to={subtask} replace preventScrollReset>
          {children}
        </Link>
      );
    const to = new URL(href, "http://localhost");
    if (/\/(?:issues|tasks)\//.test(to.pathname) && location.pathname.endsWith("/home"))
      to.searchParams.set("from", "home");
    return (
      <Link {...props} to={`${to.pathname}${to.search}${to.hash}`}>
        {children}
      </Link>
    );
  }
  const filePath = agentId ? workspaceFileFromHref(href, sourceFile) : undefined;
  if (agentId && filePath) {
    const path = agentFilesPath(agentId, filePath);
    return (
      <Link
        {...props}
        to={params.has("chat") ? workspaceChatPath(path, params.get("chat")!) : path}
      >
        {children}
      </Link>
    );
  }
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function MarkdownImage({
  src,
  alt,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  const agentId = useContext(WorkspaceFileLinkAgentContext);
  const sourceFile = useContext(WorkspaceFilePathContext);
  const path =
    agentId && sourceFile
      ? workspaceFileFromHref(typeof src === "string" ? src : undefined, sourceFile)
      : undefined;
  const shared = { ...props, alt: alt ?? "", className: "max-w-full" };
  return agentId && path ? (
    <ApiImage {...shared} src={api.getAgentFileRawUrl(agentId, path)} />
  ) : (
    <img {...shared} src={src} />
  );
}

function childrenToText(children: ReactNode): string {
  if (typeof children === "string") return children.replace(/\n$/, "");
  if (Array.isArray(children)) return children.map(childrenToText).join("");
  if (isValidElement<{ children?: ReactNode }>(children))
    return childrenToText(children.props.children);
  return children == null || children === false ? "" : String(children);
}
