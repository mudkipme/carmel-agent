import { Trans } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import type { Mounted } from "pele";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./CodeBlock";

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
  if (root.localName !== "svg" || doc.querySelector("parsererror")) {
    throw new Error("Invalid diagram SVG");
  }
  for (const element of Array.from(root.querySelectorAll("*"))) {
    if (FORBIDDEN_SVG_TAGS.has(element.localName.toLowerCase())) element.remove();
  }
  for (const element of [root, ...Array.from(root.querySelectorAll("*"))]) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      const hasUnsafeUrl = Array.from(value.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)).some(
        (match) => !SAFE_FRAGMENT_REF.test(match[2]?.trim() ?? ""),
      );
      if (
        name === "href" ||
        name === "xlink:href" ||
        name.startsWith("on") ||
        (UNSAFE_ATTR_VALUE.test(value) && name !== "xmlns") ||
        hasUnsafeUrl
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  return document.importNode(root, true);
}

export function MermaidBlock({ code }: { code: string }) {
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
        <details className="mt-2">
          <summary className="w-fit cursor-pointer rounded text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <Trans>Source</Trans>
          </summary>
          <div className="mt-2">
            <CodeBlock code={code} language="mermaid" />
          </div>
        </details>
      )}
    </div>
  );
}
