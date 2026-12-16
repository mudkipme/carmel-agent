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
  type AgentFileEntry,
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
  type SetStateAction,
} from "react";
import { toast } from "sonner";
import { AgentAvatar } from "@/components/harness/shell/AgentAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { errorMessage, showError } from "@/lib/errors";
import { thinkingLevelLabel } from "@/lib/labels";
import type { PromptOutcome } from "@/lib/remote-agent";
import { cn } from "@/lib/utils";
import { useHarnessStore } from "@/store/harness-store";
import { attachmentToImageContent, fileToImageAttachment, imageSrc } from "./chat-utils";
import { IconBtn } from "./ui-kit";

const MAX_FILES = 10;
const isTouch = () => window.matchMedia("(pointer: coarse), (hover: none)").matches;
const submitOnEnter = (e: KeyboardEvent<HTMLTextAreaElement>) =>
  !e.shiftKey && (e.metaKey || e.ctrlKey || !isTouch());

type ComposerDraft = {
  value: string;
  references: MessageReference[];
  attachments: ChatAttachment[];
};
function isComposerDraft(value: unknown): value is ComposerDraft {
  const d = value && typeof value === "object" ? (value as Partial<ComposerDraft>) : undefined;
  return Boolean(
    d &&
    typeof d.value === "string" &&
    Array.isArray(d.references) &&
    d.references.every((r) => messageReferenceSchema.safeParse(r).success) &&
    Array.isArray(d.attachments) &&
    d.attachments.every(
      (a) =>
        a &&
        typeof a.id === "string" &&
        a.type === "image" &&
        typeof a.fileName === "string" &&
        typeof a.mimeType === "string" &&
        typeof a.size === "number" &&
        [a.content, a.preview, a.url].every((p) => p === undefined || typeof p === "string"),
    ),
  );
}

export type ChatInputHandle = {
  insertText: (text: string, references?: MessageReference[]) => void;
  /** Adds to the draft without discarding what the user wrote. */
  suggestText: (text: string) => void;
};

export function ChatInput({
  draftKey,
  agentId,
  sessionId,
  canReadFiles = false,
  canWriteFiles = false,
  initialReferences,
  onReferencesChange,
  ref,
  leadingActions,
  autoFocus,
  textareaClassName,
  placeholder,
  currentModel,
  thinkingLevel,
  isStreaming,
  allowQueueWhileStreaming = false,
  initialValue,
  onDraftChange,
  onThinkingLevelChange,
  onSend,
  onAbort,
  onModelSelect,
}: {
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
}) {
  const { i18n } = useLingui();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useSessionDraft<ComposerDraft>(
    draftKey,
    { value: initialValue ?? "", references: initialReferences ?? [], attachments: [] },
    isComposerDraft,
  );
  const { value, references, attachments } = draft;
  const setAttachments = (next: SetStateAction<ChatAttachment[]>) =>
    setDraft((c) => ({
      ...c,
      attachments: typeof next === "function" ? next(c.attachments) : next,
    }));
  const valueRef = useRef(value);
  const suggestionRef = useRef("");
  const referencesRef = useRef(references);
  const [pickerOpen, setPickerOpen] = useState(false);
  const mentionRange = useRef({ start: 0, end: 0 });
  const pickerSel = useRef<ComposerSelection>({ start: 0, end: 0 });
  const [processingFiles, setProcessingFiles] = useState(false);
  const processingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const levels = useMemo(
    () => getSupportedThinkingLevels(currentModel) as ThinkingLevel[],
    [currentModel],
  );
  const selectedLevel = levels.includes(thinkingLevel) ? thinkingLevel : (levels[0] ?? "off");
  const supportsImages = currentModel.input?.includes("image") !== false;
  const canUpload = Boolean(agentId && canReadFiles && canWriteFiles);
  const canSend =
    (!isStreaming || allowQueueWhileStreaming) &&
    !processingFiles &&
    Boolean(value.trim() || attachments.length || references.length);
  const chipRefs = references.filter((r) => !hasInlineReference(value, r));

  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
    }
  }, [value]);

  const setRefs = (next: MessageReference[]) => {
    referencesRef.current = next;
    setDraft((c) => ({ ...c, references: next }));
    onReferencesChange?.(next);
  };
  const setVal = (next: string) => {
    const kept = referencesRef.current.filter(
      (r) => !hasInlineReference(valueRef.current, r) || hasInlineReference(next, r),
    );
    if (kept.length !== referencesRef.current.length) setRefs(kept);
    valueRef.current = next;
    setDraft((c) => ({ ...c, value: next }));
    onDraftChange?.(next);
  };
  const togglePicker = (open: boolean, sel = pickerSel.current) => {
    setPickerOpen(open);
    if (!open)
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
        textareaRef.current?.setSelectionRange(sel.start, sel.end);
      });
  };

  useImperativeHandle(ref, () => ({
    insertText: (text, refs) => {
      setVal(text);
      if (refs) setRefs(refs);
      textareaRef.current?.focus();
    },
    suggestText: (text) => {
      const last = suggestionRef.current;
      const draft = valueRef.current;
      const kept = (last && draft.endsWith(last) ? draft.slice(0, -last.length) : draft).trimEnd();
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
    setVal("");
    setAttachments([]);
    setRefs([]);
    void onSend(
      text,
      imgs.length ? imgs : undefined,
      refs.length ? refs : undefined,
      isStreaming ? (mode ?? "followUp") : undefined,
    ).then((res) => {
      if (res.status !== "rejected") return;
      if (!valueRef.current.length && !referencesRef.current.length) {
        setVal(text);
        setRefs(refs);
      }
      setAttachments((c) => (c.length ? c : atts));
    });
  };

  const addFiles = async (files: File[]) => {
    if (processingRef.current || !files.length) return;
    if (attachments.length + referencesRef.current.length + files.length > MAX_FILES)
      return void toast.error(
        i18n._("Maximum {MAX_FILES} attachments and references allowed.", { MAX_FILES }),
      );
    processingRef.current = true;
    setProcessingFiles(true);
    try {
      const nextAtts: ChatAttachment[] = [];
      for (const file of files) {
        const isImg = file.type.startsWith("image/");
        const err =
          !isImg && !canUpload
            ? i18n._("Enable read and write permissions for this agent to upload workspace files.")
            : isImg && !supportsImages
              ? i18n._("This model does not support images.")
              : file.size > MAX_CHAT_FILE_SIZE
                ? i18n._("{name} exceeds the 20MB file limit.", { name: file.name })
                : null;
        if (err) {
          toast.error(err);
          continue;
        }
        try {
          if (isImg) nextAtts.push(await fileToImageAttachment(file));
          else {
            const refItem = await uploadChatFile(file, (path, data) =>
              api.uploadAgentFile(agentId!, path, data),
            );
            if (referencesRef.current.length >= MAX_FILES) {
              toast.error(
                i18n._("{name} was uploaded, but the message already has {MAX_FILES} references.", {
                  name: file.name,
                  MAX_FILES,
                }),
              );
              continue;
            }
            const cur = valueRef.current;
            const ins = insertInlineReference(cur, { start: cur.length, end: cur.length }, refItem);
            setRefs([...referencesRef.current, refItem]);
            setVal(ins.text);
          }
        } catch (error) {
          showError(i18n._("Unable to attach file"), error);
        }
      }
      setAttachments((c) => [...c, ...nextAtts]);
    } finally {
      processingRef.current = false;
      setProcessingFiles(false);
    }
  };

  return (
    <div
      className={cn(
        "chat-composer @container relative min-w-0 rounded-xl border border-border bg-card shadow-sm transition-[border-color,box-shadow] focus-within:border-primary/50 focus-within:shadow-md",
        dragging && "border-primary bg-primary/5",
      )}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX <= r.left ||
          e.clientX >= r.right ||
          e.clientY <= r.top ||
          e.clientY >= r.bottom
        )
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
                onClick={() => setAttachments((c) => c.filter((x) => x.id !== att.id))}
              />
            </div>
          ))}
        </div>
      )}
      {chipRefs.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label={i18n._("Selected references")}>
          {chipRefs.map((refItem) => (
            <Badge key={referenceKey(refItem)} variant="secondary" className="max-w-full gap-1">
              <AtSignIcon />
              <span className="truncate" title={referenceLabel(refItem)}>
                {referenceLabel(refItem)}
              </span>
              <IconBtn
                icon={XIcon}
                size="icon-xs"
                label={i18n._("Remove reference {value}", { value: referenceLabel(refItem) })}
                onClick={() =>
                  setRefs(references.filter((x) => referenceKey(x) !== referenceKey(refItem)))
                }
              />
            </Badge>
          ))}
        </div>
      )}
      <Textarea
        ref={textareaRef}
        value={value}
        rows={2}
        autoFocus={autoFocus && !isTouch()}
        enterKeyHint="enter"
        placeholder={placeholder ?? i18n._("Type a message...")}
        aria-label={i18n._("Message")}
        className={cn(
          "max-h-60 min-h-16 px-3 pt-3 pb-1 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0",
          textareaClassName,
        )}
        onChange={(e) => {
          const next = e.target.value;
          const cursor = e.target.selectionStart;
          const input = e.nativeEvent as InputEvent;
          const inserted = input.inputType
            ? input.inputType.startsWith("insert")
            : next.length > valueRef.current.length;
          setVal(next);
          if (
            agentId &&
            inserted &&
            next[cursor - 1] === "@" &&
            (cursor === 1 || /\s/.test(next[cursor - 2]!)) &&
            !input.isComposing
          ) {
            mentionRange.current = { start: cursor - 1, end: cursor };
            pickerSel.current = { start: cursor, end: cursor };
            setPickerOpen(true);
          }
        }}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files);
          if (files.length) {
            e.preventDefault();
            void addFiles(files);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.key === "Process") return;
          if (e.key === "Enter" && submitOnEnter(e)) {
            e.preventDefault();
            send(isStreaming && e.altKey ? "steer" : undefined);
          } else if (e.key === "Escape" && isStreaming) {
            e.preventDefault();
            onAbort();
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
          {leadingActions}
          {agentId && (
            <IconBtn
              icon={AtSignIcon}
              label={i18n._("Mention a reference")}
              title={i18n._("Mention a file, folder, or conversation")}
              disabled={
                (!allowQueueWhileStreaming && isStreaming) ||
                processingFiles ||
                references.length + attachments.length >= MAX_FILES
              }
              onClick={() => {
                const start = textareaRef.current?.selectionStart ?? value.length;
                const end = textareaRef.current?.selectionEnd ?? start;
                mentionRange.current = pickerSel.current = { start, end };
                setPickerOpen(true);
              }}
            />
          )}
          <IconBtn
            icon={processingFiles ? Loader2Icon : PaperclipIcon}
            iconClass={processingFiles ? "animate-spin" : undefined}
            disabled={processingFiles || (!supportsImages && !canUpload)}
            label={i18n._("Attach files")}
            title={
              canUpload
                ? i18n._("Attach files")
                : supportsImages
                  ? i18n._("Attach images")
                  : i18n._("Enable read and write permissions to upload files")
            }
            onClick={() => fileInputRef.current?.click()}
          />
        </div>
        <div className="col-span-3 col-start-1 row-start-1 flex min-w-0 items-center gap-2 @[28rem]:col-span-1 @[28rem]:col-start-2 @[28rem]:justify-end">
          {levels.some((l) => l !== "off") && (
            <Select
              value={selectedLevel}
              disabled={isStreaming}
              onValueChange={(l) => onThinkingLevelChange(l as ThinkingLevel)}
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
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 flex-1 justify-start transition-colors @[28rem]:flex-initial"
            aria-label={i18n._("Choose model ({id})", { id: currentModel.id })}
            title={currentModel.id}
            disabled={isStreaming}
            onClick={onModelSelect}
          >
            <SparklesIcon data-icon="inline-start" />
            <span className="truncate">{currentModel.id}</span>
          </Button>
        </div>
        <div className="col-start-3 row-start-2 flex items-center gap-1 @[28rem]:row-start-1">
          {isStreaming && <IconBtn icon={SquareIcon} label={i18n._("Abort")} onClick={onAbort} />}
          {(!isStreaming || allowQueueWhileStreaming) && (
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
          sessionId={sessionId}
          canReadFiles={canReadFiles}
          open={pickerOpen}
          onOpenChange={togglePicker}
          onSelect={(refItem) => {
            if (!references.some((x) => referenceKey(x) === referenceKey(refItem))) {
              if (references.length + attachments.length >= MAX_FILES)
                return void toast.error(
                  i18n._("Maximum {MAX_FILES} attachments and references allowed.", { MAX_FILES }),
                );
              setRefs([...references, refItem]);
            }
            const { start, end } = mentionRange.current;
            if (refItem.kind !== "session") {
              const ins = insertInlineReference(value, { start, end }, refItem);
              setVal(ins.text);
              togglePicker(false, { start: ins.cursor, end: ins.cursor });
            } else {
              const trigger = value.slice(start, end) === "@";
              if (trigger) setVal(value.slice(0, start) + value.slice(end));
              const cursor = trigger ? start : pickerSel.current.end;
              togglePicker(false, { start: cursor, end: cursor });
            }
          }}
        />
      )}
    </div>
  );
}

function ReferencePicker({
  agentId,
  sessionId,
  canReadFiles,
  open,
  onOpenChange,
  onSelect,
}: {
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
  const collaborators = useRemoteResource({
    key: `mention-agents:${agentId}`,
    enabled: open,
    load: (signal) => api.getCollaborators(agentId, signal),
    topics: ["workspace"],
  });
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<AgentFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const slash = query.lastIndexOf("/");
  const directory = slash >= 0 ? query.slice(0, slash) : "";

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);
  useEffect(() => {
    if (!open || !canReadFiles) return;
    let cancelled = false;
    setFiles([]);
    setError(undefined);
    setLoading(true);
    void api
      .listAgentFiles(agentId, directory, true)
      .then(
        (res) => !cancelled && setFiles(res.entries),
        (err) => !cancelled && setError(errorMessage(err)),
      )
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [agentId, canReadFiles, directory, open]);

  const peers =
    collaborators.data?.filter((p) => p.capabilities.consult || p.capabilities.createTask) ?? [];

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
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
        {loading && (
          <div role="status" className="px-3 py-2 text-sm text-muted-foreground">
            <Trans>Loading files…</Trans>
          </div>
        )}
        {error && (
          <div role="status" className="px-3 py-2 text-sm text-muted-foreground">
            <Trans>Files unavailable: {error}</Trans>
          </div>
        )}
        <CommandEmpty>
          <Trans>No matching references.</Trans>
        </CommandEmpty>
        {collaborators.error && (
          <div role="status" className="px-3 py-2 text-sm text-muted-foreground">
            {i18n._("Agents unavailable: {error}", { error: collaborators.error })}
          </div>
        )}
        {peers.length > 0 && (
          <CommandGroup heading={i18n._("Agents")}>
            {peers.map((p) => (
              <CommandItem
                key={p.agentId}
                value={`agent:${p.agentId}:${p.name}`}
                keywords={[p.description]}
                onSelect={() => onSelect({ kind: "agent", agentId: p.agentId, label: p.name })}
              >
                <AgentAvatar agent={agents.find((a) => a.id === p.agentId)} />
                <span className="min-w-0 truncate">{p.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {canReadFiles && (
          <CommandGroup heading={directory || i18n._("Workspace files and folders")}>
            {directory && query.endsWith("/") && (
              <CommandItem
                value={`back:${directory}`}
                forceMount
                onSelect={() =>
                  setQuery(
                    directory.split("/").slice(0, -1).join("/") +
                      (directory.includes("/") ? "/" : ""),
                  )
                }
              >
                <ArrowLeftIcon /> <Trans>Back</Trans>
              </CommandItem>
            )}
            {!loading && !error && (!query || query.endsWith("/")) && (
              <CommandItem
                value={`mention:${directory || "workspace"}`}
                forceMount
                onSelect={() => onSelect({ kind: "folder", path: directory || "." })}
              >
                <FolderIcon />{" "}
                <Trans>Mention {directory ? `${directory}/` : "workspace folder"}</Trans>
              </CommandItem>
            )}
            {files.map((f) => (
              <CommandItem
                key={f.path}
                value={`file:${f.path}`}
                onSelect={() =>
                  f.type === "directory"
                    ? setQuery(`${f.path}/`)
                    : onSelect({ kind: "file", path: f.path })
                }
              >
                {f.type === "directory" ? <FolderIcon /> : <FileIcon />}
                <span className="min-w-0 truncate">
                  {f.name}
                  {f.type === "directory" ? "/" : ""}
                </span>
                {f.type === "directory" && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    <Trans>Browse</Trans>
                  </span>
                )}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading={i18n._("Conversations")}>
          {sessions
            .filter((s) => s.id !== sessionId && !s.taskId && !s.issueId)
            .map((s) => (
              <CommandItem
                key={s.id}
                value={`session:${s.id}:${s.title}`}
                onSelect={() =>
                  onSelect({ kind: "session", sessionId: s.id, agentId: s.agentId, label: s.title })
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
