import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import {
  getSupportedThinkingLevels,
  type Api,
  type ImageContent,
  type Model,
  type ThinkingLevel,
} from "@carmel-agent/shared/pi";
import {
  messageReferenceSchema,
  referenceKey,
  referenceLabel,
  type ChatAttachment,
  type MessageReference,
} from "@carmel-agent/shared";
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  AtSignIcon,
  BrainIcon,
  FileIcon,
  FolderIcon,
  Loader2Icon,
  MessageSquareIcon,
  PaperclipIcon,
  SparklesIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { toast } from "sonner";
import { AgentAvatar } from "@/components/harness/shell/AgentAvatar";
import { Badge } from "@/components/ui/badge";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useRemoteResource } from "@/hooks/use-remote-resource";
import { useSessionDraft } from "@/hooks/use-ui-helpers";
import { api } from "@/lib/api";
import { MAX_CHAT_FILE_SIZE, uploadChatFile } from "@/lib/chat-attachments";
import {
  hasInlineReference,
  insertInlineReference,
  type ComposerSelection,
} from "@/lib/composer-references";
import { showError } from "@/lib/errors";
import { thinkingLevelLabel } from "@/lib/labels";
import type { PromptOutcome } from "@/lib/remote-agent";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { attachmentToImageContent, fileToImageAttachment, imageSrc } from "./chat-utils";
import { ActionBtn, IconBtn } from "./ui-kit";

const MAX_FILES = 10;
const isStr = (v: unknown): v is string => typeof v === "string";
const isTouch = () => window.matchMedia("(pointer: coarse), (hover: none)").matches;
const submitOnEnter = (e: KeyboardEvent<HTMLTextAreaElement>) =>
  !e.shiftKey && (e.metaKey || e.ctrlKey || !isTouch());

type ComposerDraft = {
  value: string;
  references: MessageReference[];
  attachments: ChatAttachment[];
};
function isComposerDraft(value: unknown): value is ComposerDraft {
  if (!value || typeof value !== "object") return false;
  const d = value as Partial<ComposerDraft>;
  return (
    isStr(d.value) &&
    Array.isArray(d.references) &&
    d.references.every((r) => messageReferenceSchema.safeParse(r).success) &&
    Array.isArray(d.attachments) &&
    d.attachments.every(
      (a) =>
        a &&
        a.type === "image" &&
        typeof a.size === "number" &&
        [a.id, a.fileName, a.mimeType].every(isStr) &&
        [a.content, a.preview, a.url].every((p) => p === undefined || isStr(p)),
    )
  );
}

export type ChatInputHandle = {
  insertText: (text: string, references?: MessageReference[]) => void;
  /** Adds to the draft without discarding what the user wrote. */
  suggestText: (text: string) => void;
};

type ChatInputProps = {
  draftKey?: string;
  agentId?: string;
  sessionId?: string;
  canReadFiles?: boolean;
  canWriteFiles?: boolean;
  initialReferences?: MessageReference[];
  onReferencesChange?: (references: MessageReference[]) => void;
  ref?: Ref<ChatInputHandle>;
  leadingActions?: ReactNode;
  autoFocus?: boolean;
  textareaClassName?: string;
  placeholder?: string;
  currentModel: Model<Api>;
  thinkingLevel: ThinkingLevel;
  isStreaming: boolean;
  allowQueueWhileStreaming?: boolean;
  initialValue?: string;
  onDraftChange?: (value: string) => void;
  onThinkingLevelChange: (level: ThinkingLevel) => void;
  onSend: (
    text: string,
    images?: ImageContent[],
    references?: MessageReference[],
    mode?: "followUp" | "steer",
  ) => Promise<PromptOutcome>;
  onAbort: () => void;
  onModelSelect: () => void;
};

export function ChatInput(props: ChatInputProps) {
  const { agentId, currentModel, thinkingLevel, isStreaming } = props;
  const allowQueue = props.allowQueueWhileStreaming ?? false;
  const canReadFiles = props.canReadFiles ?? false;
  const { i18n } = useLingui();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useSessionDraft<ComposerDraft>(
    props.draftKey,
    { value: props.initialValue ?? "", references: props.initialReferences ?? [], attachments: [] },
    isComposerDraft,
  );
  const { value, references, attachments } = draft;
  const draftRef = useRef(draft);
  const suggestionRef = useRef("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const selRef = useRef({ range: { start: 0, end: 0 }, cursor: { start: 0, end: 0 } });
  const [processingFiles, setProcessingFiles] = useState(false);
  const processingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const levels = useMemo(
    () => getSupportedThinkingLevels(currentModel) as ThinkingLevel[],
    [currentModel],
  );
  const selectedLevel = levels.includes(thinkingLevel) ? thinkingLevel : (levels[0] ?? "off");
  const supportsImages = currentModel.input?.includes("image") !== false;
  const canUpload = Boolean(agentId && canReadFiles && props.canWriteFiles);
  const atLimit = references.length + attachments.length >= MAX_FILES;
  const canSend =
    (!isStreaming || allowQueue) &&
    !processingFiles &&
    Boolean(value.trim() || attachments.length || references.length);
  const chipRefs = references.filter((r) => !hasInlineReference(value, r));
  const maxErr = () =>
    toast.error(i18n._("Maximum {MAX_FILES} attachments and references allowed.", { MAX_FILES }));

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [value]);

  const patchDraft = (patch: Partial<ComposerDraft>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
    if ("value" in patch) props.onDraftChange?.(next.value);
    if ("references" in patch) props.onReferencesChange?.(next.references);
  };
  const setVal = (next: string, extraRefs?: MessageReference[]) => {
    const cur = draftRef.current;
    const kept =
      extraRefs ??
      cur.references.filter(
        (r) => !hasInlineReference(cur.value, r) || hasInlineReference(next, r),
      );
    patchDraft(
      extraRefs || kept.length !== cur.references.length
        ? { value: next, references: kept }
        : { value: next },
    );
  };
  const openPicker = (range: ComposerSelection, cursor = range) => {
    selRef.current = { range, cursor };
    setPickerOpen(true);
  };
  const togglePicker = (open: boolean, sel = selRef.current.cursor) => {
    setPickerOpen(open);
    if (!open)
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
        textareaRef.current?.setSelectionRange(sel.start, sel.end);
      });
  };
  const setBusy = (v: boolean) => {
    processingRef.current = v;
    setProcessingFiles(v);
  };

  useImperativeHandle(props.ref, () => ({
    insertText: (text, refs) => {
      setVal(text, refs);
      textareaRef.current?.focus();
    },
    suggestText: (text) => {
      const last = suggestionRef.current;
      const cur = draftRef.current.value;
      const kept = (last && cur.endsWith(last) ? cur.slice(0, -last.length) : cur).trimEnd();
      suggestionRef.current = text;
      setVal(kept ? `${kept}\n\n${text}` : text);
      textareaRef.current?.focus();
    },
  }));

  const send = (mode?: "followUp" | "steer") => {
    if (!canSend || processingRef.current) return;
    if (!supportsImages && attachments.some((a) => a.type === "image"))
      return void toast.error(
        i18n._("This model does not support images. Remove them or choose another model."),
      );
    const [text, atts, refs] = [value, attachments, references];
    const imgs = atts.filter((a) => a.type === "image").map(attachmentToImageContent);
    patchDraft({ value: "", references: [], attachments: [] });
    void props
      .onSend(
        text,
        imgs.length ? imgs : undefined,
        refs.length ? refs : undefined,
        isStreaming ? (mode ?? "followUp") : undefined,
      )
      .then((res) => {
        if (res.status !== "rejected") return;
        const cur = draftRef.current;
        patchDraft({
          ...(!cur.value.length && !cur.references.length ? { value: text, references: refs } : {}),
          ...(!cur.attachments.length ? { attachments: atts } : {}),
        });
      });
  };

  const attachOne = async (file: File, nextAtts: ChatAttachment[]) => {
    const isImg = file.type.startsWith("image/");
    const err =
      !isImg && !canUpload
        ? i18n._("Enable read and write permissions for this agent to upload workspace files.")
        : isImg && !supportsImages
          ? i18n._("This model does not support images.")
          : file.size > MAX_CHAT_FILE_SIZE
            ? i18n._("{name} exceeds the 20MB file limit.", { name: file.name })
            : null;
    if (err) return void toast.error(err);
    try {
      if (isImg) return void nextAtts.push(await fileToImageAttachment(file));
      const refItem = await uploadChatFile(file, (p, d) => api.uploadAgentFile(agentId!, p, d));
      const cur = draftRef.current;
      if (cur.references.length >= MAX_FILES)
        return void toast.error(
          i18n._("{name} was uploaded, but the message already has {MAX_FILES} references.", {
            name: file.name,
            MAX_FILES,
          }),
        );
      const end = cur.value.length;
      const ins = insertInlineReference(cur.value, { start: end, end }, refItem);
      patchDraft({ value: ins.text, references: [...cur.references, refItem] });
    } catch (error) {
      showError(i18n._("Unable to attach file"), error);
    }
  };

  const addFiles = async (files: File[]) => {
    if (processingRef.current || !files.length) return;
    if (
      draftRef.current.attachments.length + draftRef.current.references.length + files.length >
      MAX_FILES
    )
      return void maxErr();
    setBusy(true);
    try {
      const nextAtts: ChatAttachment[] = [];
      for (const file of files) await attachOne(file, nextAtts);
      if (nextAtts.length)
        patchDraft({ attachments: [...draftRef.current.attachments, ...nextAtts] });
    } finally {
      setBusy(false);
    }
  };

  const onSelectRef = (refItem: MessageReference) => {
    const exists = references.some((x) => referenceKey(x) === referenceKey(refItem));
    if (!exists && atLimit) return void maxErr();
    const nextRefs = exists ? references : [...references, refItem];
    const { start, end } = selRef.current.range;
    if (refItem.kind !== "session") {
      const ins = insertInlineReference(value, { start, end }, refItem);
      setVal(ins.text, nextRefs);
      return togglePicker(false, { start: ins.cursor, end: ins.cursor });
    }
    const trigger = value.slice(start, end) === "@";
    if (trigger) setVal(value.slice(0, start) + value.slice(end), nextRefs);
    else if (!exists) patchDraft({ references: nextRefs });
    const cursor = trigger ? start : selRef.current.cursor.end;
    togglePicker(false, { start: cursor, end: cursor });
  };

  const attachTitle = canUpload
    ? i18n._("Attach files")
    : supportsImages
      ? i18n._("Attach images")
      : i18n._("Enable read and write permissions to upload files");

  return (
    <div
      className={cn(
        "chat-composer @container relative min-w-0 rounded-xl border border-border bg-card shadow-sm transition-[border-color,box-shadow] focus-within:border-primary/50 focus-within:shadow-md",
        dragging && "border-primary bg-primary/5",
      )}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        const { left, right, top, bottom } = e.currentTarget.getBoundingClientRect();
        if (e.clientX <= left || e.clientX >= right || e.clientY <= top || e.clientY >= bottom)
          setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg bg-primary/10 text-sm font-medium text-primary">
          {canUpload ? i18n._("Drop files here") : i18n._("Drop images here")}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {attachments.map((att) => (
            <div
              key={att.id}
              className="flex items-center gap-2 rounded-md border bg-background p-1 pr-2"
            >
              <img
                className="size-8 rounded object-cover"
                src={imageSrc({
                  url: att.url,
                  data: att.preview ?? att.content,
                  mimeType: att.mimeType,
                })}
                alt={att.fileName}
              />
              <span className="max-w-36 truncate text-xs text-muted-foreground">
                {att.fileName}
              </span>
              <IconBtn
                icon={XIcon}
                size="icon-xs"
                label={i18n._("Remove {fileName}", { fileName: att.fileName })}
                onClick={() =>
                  patchDraft({ attachments: attachments.filter((x) => x.id !== att.id) })
                }
              />
            </div>
          ))}
        </div>
      )}
      {chipRefs.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label={i18n._("Selected references")}>
          {chipRefs.map((refItem) => {
            const label = referenceLabel(refItem);
            const key = referenceKey(refItem);
            return (
              <Badge key={key} variant="secondary" className="max-w-full gap-1">
                <AtSignIcon />
                <span className="truncate" title={label}>
                  {label}
                </span>
                <IconBtn
                  icon={XIcon}
                  size="icon-xs"
                  label={i18n._("Remove reference {value}", { value: label })}
                  onClick={() =>
                    patchDraft({ references: references.filter((x) => referenceKey(x) !== key) })
                  }
                />
              </Badge>
            );
          })}
        </div>
      )}
      <Textarea
        ref={textareaRef}
        value={value}
        rows={2}
        autoFocus={props.autoFocus && !isTouch()}
        enterKeyHint="enter"
        placeholder={props.placeholder ?? i18n._("Type a message...")}
        aria-label={i18n._("Message")}
        className={cn(
          "max-h-60 min-h-16 px-3 pt-3 pb-1 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0",
          props.textareaClassName,
        )}
        onChange={(e) => {
          const next = e.target.value;
          const cur = e.target.selectionStart;
          const ev = e.nativeEvent as InputEvent;
          const ins = ev.inputType
            ? ev.inputType.startsWith("insert")
            : next.length > draftRef.current.value.length;
          setVal(next);
          if (
            agentId &&
            ins &&
            next[cur - 1] === "@" &&
            (cur === 1 || /\s/.test(next[cur - 2]!)) &&
            !ev.isComposing
          )
            openPicker({ start: cur - 1, end: cur }, { start: cur, end: cur });
        }}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files);
          if (!files.length) return;
          e.preventDefault();
          void addFiles(files);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.key === "Process") return;
          if (e.key === "Enter" && submitOnEnter(e)) {
            e.preventDefault();
            send(isStreaming && e.altKey ? "steer" : undefined);
          } else if (e.key === "Escape" && isStreaming) {
            e.preventDefault();
            props.onAbort();
          }
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept={canUpload ? undefined : "image/*"}
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(Array.from(e.currentTarget.files ?? []));
          e.currentTarget.value = "";
        }}
      />
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1.5 px-2 pt-1 pb-2">
        <div className="col-start-1 row-start-2 flex items-center gap-2 @[28rem]:row-start-1">
          {props.leadingActions}
          {agentId && (
            <IconBtn
              icon={AtSignIcon}
              label={i18n._("Mention a reference")}
              title={i18n._("Mention a file, folder, or conversation")}
              disabled={(!allowQueue && isStreaming) || processingFiles || atLimit}
              onClick={() => {
                const start = textareaRef.current?.selectionStart ?? value.length;
                openPicker({ start, end: textareaRef.current?.selectionEnd ?? start });
              }}
            />
          )}
          <IconBtn
            icon={processingFiles ? Loader2Icon : PaperclipIcon}
            iconClass={processingFiles ? "animate-spin" : undefined}
            disabled={processingFiles || (!supportsImages && !canUpload)}
            label={i18n._("Attach files")}
            title={attachTitle}
            onClick={() => fileInputRef.current?.click()}
          />
        </div>
        <div className="col-span-3 col-start-1 row-start-1 flex min-w-0 items-center gap-2 @[28rem]:col-span-1 @[28rem]:col-start-2 @[28rem]:justify-end">
          {levels.some((l) => l !== "off") && (
            <Select
              value={selectedLevel}
              disabled={isStreaming}
              onValueChange={(l) => props.onThinkingLevelChange(l as ThinkingLevel)}
            >
              <SelectTrigger
                size="sm"
                aria-label={i18n._("Thinking level")}
                className="shrink-0 border-0 shadow-none"
              >
                <BrainIcon />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {levels.map((l) => (
                    <SelectItem key={l} value={l}>
                      {thinkingLevelLabel(l)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          )}
          <ActionBtn
            icon={SparklesIcon}
            label={<span className="truncate">{currentModel.id}</span>}
            className="min-w-0 flex-1 justify-start transition-colors @[28rem]:flex-initial"
            aria-label={i18n._("Choose model ({id})", { id: currentModel.id })}
            title={currentModel.id}
            disabled={isStreaming}
            onClick={props.onModelSelect}
          />
        </div>
        <div className="col-start-3 row-start-2 flex items-center gap-1 @[28rem]:row-start-1">
          {isStreaming && (
            <IconBtn icon={SquareIcon} label={i18n._("Abort")} onClick={props.onAbort} />
          )}
          {(!isStreaming || allowQueue) && (
            <IconBtn
              icon={ArrowUpIcon}
              variant="default"
              className="rounded-full"
              disabled={!canSend}
              label={isStreaming ? i18n._("Queue message") : i18n._("Send")}
              onClick={() => send()}
            />
          )}
        </div>
      </div>
      {agentId && (
        <ReferencePicker
          agentId={agentId}
          sessionId={props.sessionId}
          canReadFiles={canReadFiles}
          open={pickerOpen}
          onOpenChange={togglePicker}
          onSelect={onSelectRef}
        />
      )}
    </div>
  );
}

function ReferencePicker(p: {
  agentId: string;
  sessionId?: string;
  canReadFiles: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (ref: MessageReference) => void;
}) {
  const { i18n } = useLingui();
  const sessions = useHarnessStore((s) => s.sessions);
  const agents = useHarnessStore((s) => s.agents);
  const [query, setQuery] = useState("");
  const slash = query.lastIndexOf("/");
  const directory = slash >= 0 ? query.slice(0, slash) : "";

  const collaborators = useRemoteResource({
    key: `mention-agents:${p.agentId}`,
    enabled: p.open,
    load: (signal) => api.getCollaborators(p.agentId, signal),
    topics: ["workspace"],
  });
  const fileList = useRemoteResource({
    key: `mention-files:${p.agentId}:${directory}`,
    enabled: p.open && p.canReadFiles,
    load: () => api.listAgentFiles(p.agentId, directory, true),
    topics: ["workspace"],
  });
  useEffect(() => {
    if (p.open) setQuery("");
  }, [p.open]);

  const error = fileList.error;
  const files = error ? [] : (fileList.data?.entries ?? []);
  const peers =
    collaborators.data?.filter((x) => x.capabilities.consult || x.capabilities.createTask) ?? [];
  const chatSessions = sessions.filter((s) => s.id !== p.sessionId && !s.taskId && !s.issueId);
  const parentDir =
    directory.split("/").slice(0, -1).join("/") + (directory.includes("/") ? "/" : "");
  const status = (body: ReactNode) => (
    <div role="status" className="px-3 py-2 text-sm text-muted-foreground">
      {body}
    </div>
  );
  const pick = p.onSelect;

  return (
    <CommandDialog
      open={p.open}
      onOpenChange={p.onOpenChange}
      title={i18n._("Mention a reference")}
      description={i18n._(
        "Choose an agent to collaborate with, or a file, folder, or conversation to reference.",
      )}
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        placeholder={i18n._("Search agents, conversations, or type a file path…")}
      />
      <CommandList aria-label={i18n._("References")}>
        {fileList.loading && status(<Trans>Loading files…</Trans>)}
        {error && status(<Trans>Files unavailable: {error}</Trans>)}
        <CommandEmpty>
          <Trans>No matching references.</Trans>
        </CommandEmpty>
        {collaborators.error &&
          status(i18n._("Agents unavailable: {error}", { error: collaborators.error }))}
        {peers.length > 0 && (
          <CommandGroup heading={i18n._("Agents")}>
            {peers.map(({ agentId: id, name, description }) => (
              <CommandItem
                key={id}
                value={`agent:${id}:${name}`}
                keywords={[description]}
                onSelect={() => pick({ kind: "agent", agentId: id, label: name })}
              >
                <AgentAvatar agent={agents.find((a) => a.id === id)} />
                <span className="min-w-0 truncate">{name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {p.canReadFiles && (
          <CommandGroup heading={directory || i18n._("Workspace files and folders")}>
            {directory && query.endsWith("/") && (
              <CommandItem
                value={`back:${directory}`}
                forceMount
                onSelect={() => setQuery(parentDir)}
              >
                <ArrowLeftIcon /> <Trans>Back</Trans>
              </CommandItem>
            )}
            {!fileList.loading && !error && (!query || query.endsWith("/")) && (
              <CommandItem
                value={`mention:${directory || "workspace"}`}
                forceMount
                onSelect={() => pick({ kind: "folder", path: directory || "." })}
              >
                <FolderIcon />{" "}
                <Trans>Mention {directory ? `${directory}/` : "workspace folder"}</Trans>
              </CommandItem>
            )}
            {files.map((f) => {
              const isDir = f.type === "directory";
              return (
                <CommandItem
                  key={f.path}
                  value={`file:${f.path}`}
                  onSelect={() =>
                    isDir ? setQuery(`${f.path}/`) : pick({ kind: "file", path: f.path })
                  }
                >
                  {isDir ? <FolderIcon /> : <FileIcon />}
                  <span className="min-w-0 truncate">{isDir ? `${f.name}/` : f.name}</span>
                  {isDir && (
                    <span className="ml-auto text-xs text-muted-foreground">
                      <Trans>Browse</Trans>
                    </span>
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}
        <CommandGroup heading={i18n._("Conversations")}>
          {chatSessions.map((s) => (
            <CommandItem
              key={s.id}
              value={`session:${s.id}:${s.title}`}
              onSelect={() =>
                pick({ kind: "session", sessionId: s.id, agentId: s.agentId, label: s.title })
              }
            >
              <MessageSquareIcon />
              <span className="min-w-0 truncate">{s.title}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
