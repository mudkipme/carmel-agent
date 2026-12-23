import { i18n as globalI18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { ToolCall, ToolResultMessage } from "@carmel-agent/shared/pi";
import type { CodemodeNestedCall, CodemodeToolDetails, NestedToolSlot } from "@carmel-agent/shared";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleStopIcon,
  CodeIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  Loader2Icon,
  SearchIcon,
  TerminalIcon,
} from "lucide-react";
import { lazy, Suspense, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./MarkdownContent";
import { formatJson, formatToolResult, getMessageImages, imageSrc } from "./chat-utils";

function toolPresentation(name: string, args: Record<string, unknown>) {
  const shortName = name.split("__").at(-1) ?? name;
  const kind = /^(bash|shell|exec|exec_command|terminal)$/i.test(shortName)
    ? "terminal"
    : /^(read|read_file|read_text_file)$/i.test(shortName)
      ? "read"
      : /^(write|edit|write_file|edit_file|apply_patch)$/i.test(shortName)
        ? "edit"
        : /search|grep|glob|find/i.test(shortName)
          ? "search"
          : /browser|navigate|fetch|web/i.test(shortName)
            ? "web"
            : "tool";
  const labels: Record<string, string> = {
    bash: globalI18n._("Run command"),
    exec_command: globalI18n._("Run command"),
    shell: globalI18n._("Run command"),
    read: globalI18n._("Read file"),
    read_file: globalI18n._("Read file"),
    write: globalI18n._("Write file"),
    write_file: globalI18n._("Write file"),
    edit: globalI18n._("Edit file"),
    edit_file: globalI18n._("Edit file"),
    apply_patch: globalI18n._("Apply patch"),
    grep: globalI18n._("Search content"),
    glob: globalI18n._("Find files"),
    ls: globalI18n._("List files"),
    codemode: globalI18n._("Run code"),
  };
  const keys =
    kind === "terminal"
      ? ["command", "cmd"]
      : kind === "read" || kind === "edit"
        ? ["path", "file_path", "filePath"]
        : kind === "search"
          ? ["query", "pattern", "q", "path"]
          : ["description", "path", "url", "query"];
  const value = keys.map((k) => args[k]).find((v) => typeof v === "string" && v.trim());
  return {
    kind,
    label:
      labels[shortName.toLowerCase()] ??
      shortName.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase()),
    summary: typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 240) : "",
  };
}

const ZoomableLightbox = lazy(() => import("./ZoomableLightbox"));
const TOOL_ICONS: Record<string, typeof CodeIcon> = {
  terminal: TerminalIcon,
  read: FileTextIcon,
  edit: FilePenLineIcon,
  search: SearchIcon,
  web: GlobeIcon,
  tool: CodeIcon,
};

export type ImageSourceLike = { url?: string; data?: string; mimeType?: string };

export function ZoomableImage({
  src,
  alt,
  caption,
}: {
  src: string;
  alt: string;
  caption?: string;
}) {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <>
      <figure className="w-28 overflow-hidden rounded-md border bg-background">
        <button
          type="button"
          className="block w-full cursor-zoom-in"
          onClick={() => setOpen(true)}
          aria-label={i18n._("Zoom {value}", { value: caption ?? alt })}
        >
          <img className="aspect-square w-full object-cover" src={src} alt={alt} />
        </button>
        {caption ? (
          <figcaption className="truncate px-2 py-1 text-xs text-muted-foreground">
            {caption}
          </figcaption>
        ) : null}
      </figure>
      {open ? (
        <Suspense fallback={null}>
          <ZoomableLightbox src={src} alt={alt} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}

export function ImagePreview({
  image,
  alt,
  caption,
}: {
  image: ImageSourceLike;
  alt: string;
  caption?: string;
}) {
  const src = imageSrc(image);
  return src ? <ZoomableImage src={src} alt={alt} caption={caption} /> : null;
}

export function ImagePreviewList({
  images,
  alt,
  caption,
  className,
}: {
  images: readonly ImageSourceLike[];
  alt: string;
  caption?: string;
  className?: string;
}) {
  const resolved = images.map(imageSrc).filter((src): src is string => Boolean(src));
  if (!resolved.length) return null;
  return (
    <div className={cn("flex flex-wrap gap-2", className)}>
      {resolved.map((src, index) => (
        <ZoomableImage key={`${src}:${index}`} src={src} alt={alt} caption={caption} />
      ))}
    </div>
  );
}

export function ToolCallView({
  toolCall,
  result,
  pending = false,
  streaming = false,
  aborted = false,
  nestedTools,
}: {
  toolCall: ToolCall;
  result?: ToolResultMessage;
  pending?: boolean;
  streaming?: boolean;
  aborted?: boolean;
  nestedTools?: readonly NestedToolSlot[];
}) {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const isError = result?.isError;
  const statusKey = aborted
    ? "stopped"
    : isError
      ? "error"
      : result
        ? "complete"
        : pending
          ? "running"
          : streaming
            ? "preparing"
            : "pending";
  const stateLabel = {
    stopped: i18n._("Stopped"),
    error: i18n._("Error"),
    complete: i18n._("Complete"),
    running: i18n._("Running"),
    preparing: i18n._("Preparing"),
    pending: i18n._("Pending"),
  }[statusKey];
  const active = !aborted && !isError && !result && (streaming || pending);
  const presentation = toolPresentation(toolCall.name, toolCall.arguments);
  const ToolIcon = TOOL_ICONS[presentation.kind] ?? CodeIcon;
  const images = result ? getMessageImages(result) : [];
  const calls = (result?.details as CodemodeToolDetails | undefined)?.calls;

  return (
    <div
      className={cn(
        "tool-call overflow-hidden rounded-xl border border-border/70 bg-card text-card-foreground",
        isError && "border-destructive/30",
      )}
      data-state={statusKey}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        className="flex min-h-8 w-full items-center gap-2 px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={() => setOpen((v) => !v)}
      >
        <ToolIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate font-medium" title={toolCall.name}>
            {presentation.label}
          </span>
          {presentation.summary ? (
            <span
              className="min-w-0 truncate font-mono text-xs text-muted-foreground"
              title={presentation.summary}
            >
              {presentation.summary}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground",
            isError && "text-destructive",
            active && "text-primary",
          )}
        >
          {active ? (
            <Loader2Icon
              aria-hidden="true"
              className="size-3.5 animate-spin motion-reduce:animate-none"
            />
          ) : isError ? (
            <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          ) : aborted ? (
            <CircleStopIcon aria-hidden="true" className="size-3.5" />
          ) : result ? (
            <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
          ) : null}
          <span className={cn(Boolean(result) && !isError && !aborted && "sr-only")}>
            {stateLabel}
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 transition-transform motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </span>
      </button>
      {open ? (
        <div
          id={detailsId}
          className="flex flex-col gap-3 border-t border-border/70 bg-muted/30 p-3"
        >
          <div className="break-all font-mono text-xs text-muted-foreground">{toolCall.name}</div>
          <CodeBlock
            label={i18n._("Input")}
            code={toolCall.argumentsError ?? formatJson(toolCall.arguments)}
            language={toolCall.argumentsError ? "text" : "json"}
          />
          <NestedCalls
            calls={calls}
            slots={nestedTools ?? []}
            stopped={aborted || Boolean(result)}
          />
          <CodeBlock
            label={i18n._("Output")}
            code={aborted ? i18n._("Tool call aborted.") : formatToolResult(result)}
            language="text"
          />
          {images.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-1">
              <div className="text-xs font-medium text-muted-foreground">
                <Trans>Images</Trans>
              </div>
              <ImagePreviewList images={images} alt={i18n._("Tool result")} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function NestedCalls({
  calls,
  slots,
  stopped,
}: {
  calls?: CodemodeNestedCall[];
  slots: readonly NestedToolSlot[];
  stopped: boolean;
}) {
  const { i18n } = useLingui();
  if (!calls?.length && !slots.length) return null;
  const nestedLabels = {
    running: i18n._("Running"),
    ok: i18n._("Complete"),
    cancelled: i18n._("Cancelled"),
    error: i18n._("Error"),
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="text-xs font-medium text-muted-foreground">
        <Trans>Nested tool calls ({calls?.length ?? slots.length})</Trans>
      </div>
      {(calls ?? slots).map((call) => {
        const saved = "id" in call;
        const state = saved
          ? call.status
          : call.status === "done"
            ? !call.summary
              ? "cancelled"
              : call.summary.isError
                ? "error"
                : "ok"
            : stopped
              ? "cancelled"
              : "running";
        const path = (saved ? call.subject : call.arguments)?.path;
        const label = toolPresentation(call.name, {}).label;
        const duration = saved ? call.durationMs : call.summary?.durationMs;
        return (
          <div
            key={saved ? call.id : call.callId}
            className="flex min-w-0 items-center justify-between gap-2 text-sm"
          >
            <span className="truncate" title={typeof path === "string" ? path : call.name}>
              {label}
              {typeof path === "string" && <code className="ml-2 text-xs">{path}</code>}
            </span>
            <span className="flex shrink-0 items-center gap-2">
              {duration !== undefined ? (
                <span className="text-xs text-muted-foreground">{Math.round(duration)} ms</span>
              ) : null}
              <Badge variant={state === "error" ? "destructive" : "secondary"}>
                {nestedLabels[state]}
              </Badge>
            </span>
          </div>
        );
      })}
    </div>
  );
}
