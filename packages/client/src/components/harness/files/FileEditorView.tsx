import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { AgentConfig } from "@carmel-agent/shared";
import { ArrowLeftIcon, DownloadIcon, RotateCcwIcon, SaveIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiImage } from "@/components/chat/ApiImage";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { IconBtn } from "@/components/chat/ui-kit";
import {
  WorkspaceFileLinkAgentContext,
  WorkspaceFilePathContext,
} from "@/components/chat/workspace-file-links";
import {
  editorTheme,
  inferLanguage,
  isDarkTheme,
  languageExtension,
  themeExtensions,
  type EditorLanguage,
} from "@/components/harness/files/editor-extensions";
import { UnsavedChangesDialog } from "@/components/harness/UnsavedChangesDialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { downloadAgentFiles } from "@/hooks/use-file-browser";
import { api } from "@/lib/api";
import { errorMessage } from "@/lib/errors";
import { useThemePreference } from "@/lib/theme";

const IMAGES = new Set(["apng", "avif", "gif", "jpeg", "jpg", "png", "svg", "webp"]);
const langComp = new Compartment();
const themeComp = new Compartment();

export function FileEditorView({
  agent,
  filePath,
  onClose,
}: {
  agent?: AgentConfig;
  filePath?: string;
  onClose?: () => void;
}) {
  const agentId = agent?.id;
  const { i18n } = useLingui();
  const dark = isDarkTheme(useThemePreference());
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [phase, setPhase] = useState<"loading" | "ready" | "saving" | "error">("loading");
  const [errMsg, setErrMsg] = useState("");
  const [markdownMode, setMarkdownMode] = useState("preview");
  const isImage = IMAGES.has(filePath?.split(".").pop()?.toLowerCase() ?? "");
  const isDirty = content !== savedContent;
  const loading = phase === "loading";
  const saving = phase === "saving";
  const loadError = phase === "error";

  const loadFile = useCallback(async () => {
    if (!agentId || !filePath) return;
    setErrMsg("");
    if (IMAGES.has(filePath.split(".").pop()?.toLowerCase() ?? "")) {
      setContent("");
      setSavedContent("");
      setPhase("ready");
      return;
    }
    setPhase("loading");
    try {
      const res = await api.readAgentFile(agentId, filePath);
      setContent(res.content);
      setSavedContent(res.content);
      setPhase("ready");
    } catch (cause) {
      setContent("");
      setSavedContent("");
      setErrMsg(errorMessage(cause, i18n._("Unable to open file")));
      setPhase("error");
    }
  }, [agentId, filePath, i18n]);

  useEffect(() => {
    const t = setTimeout(() => void loadFile(), 0);
    return () => clearTimeout(t);
  }, [loadFile]);

  const saveFile = async () => {
    if (!agent || !filePath || phase !== "ready") return false;
    setPhase("saving");
    setErrMsg("");
    try {
      const res = await api.saveAgentFile(agent.id, filePath, content);
      setContent((c) => (c === content ? res.content : c));
      setSavedContent(res.content);
      setPhase("ready");
      return true;
    } catch (cause) {
      setErrMsg(errorMessage(cause, i18n._("Unable to save file")));
      setPhase("ready");
      return false;
    }
  };

  const language = useMemo(() => inferLanguage(filePath ?? ""), [filePath]);
  const isMarkdown = language === "markdown";

  if (!agent)
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        <Trans>Select an agent to browse files.</Trans>
      </div>
    );
  if (!filePath)
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        <Trans>Select a file from the sidebar.</Trans>
      </div>
    );

  const statusLabel = isImage
    ? i18n._("Image preview")
    : loading
      ? i18n._("Loading...")
      : loadError
        ? i18n._("Unable to open file")
        : saving
          ? i18n._("Saving...")
          : isDirty
            ? i18n._("Unsaved changes")
            : i18n._("Saved");

  const editLocked = !isDirty || phase !== "ready";
  const toolbarButtons = [
    {
      key: "dl",
      icon: DownloadIcon,
      variant: "outline" as const,
      disabled: false,
      aria: i18n._("Download this file"),
      title: i18n._("Download this file"),
      label: <Trans>Download</Trans>,
      onClick: () => downloadAgentFiles(agent.id, [filePath]),
    },
    ...(!isImage
      ? [
          {
            key: "discard",
            icon: RotateCcwIcon,
            variant: "outline" as const,
            disabled: editLocked,
            aria: i18n._("Discard"),
            title: i18n._("Discard unsaved changes"),
            label: <Trans>Discard</Trans>,
            onClick: () => setContent(savedContent),
          },
          {
            key: "save",
            icon: SaveIcon,
            variant: "default" as const,
            disabled: editLocked,
            aria: saving ? i18n._("Saving...") : i18n._("Save"),
            title: i18n._("Save file"),
            label: saving ? i18n._("Saving...") : i18n._("Save"),
            onClick: () => void saveFile(),
          },
        ]
      : []),
  ];

  const chrome = (
    <>
      <UnsavedChangesDialog
        dirty={isDirty}
        saving={saving}
        shouldBlock={({ currentLocation, nextLocation }) =>
          currentLocation.pathname !== nextLocation.pathname
        }
        onSave={saveFile}
      />
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 flex-1 basis-full items-center gap-2 @[48rem]/file-editor:basis-0">
          {onClose && (
            <IconBtn icon={ArrowLeftIcon} label={i18n._("Back to files")} onClick={onClose} />
          )}
          <div className="min-w-0">
            <h2 className="truncate text-[13px] font-medium" title={filePath}>
              {filePath}
            </h2>
            <p className="truncate text-xs text-muted-foreground">{statusLabel}</p>
          </div>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {isMarkdown && (
            <TabsList aria-label={i18n._("Markdown view")}>
              <TabsTrigger value="preview">
                <Trans>Preview</Trans>
              </TabsTrigger>
              <TabsTrigger value="edit" disabled={loading || loadError}>
                <Trans>Edit</Trans>
              </TabsTrigger>
            </TabsList>
          )}
          {toolbarButtons.map(
            ({ key, icon: Icon, variant, disabled, aria, title, label, onClick }) => (
              <Button
                key={key}
                size="sm"
                variant={variant}
                disabled={disabled}
                aria-label={aria}
                title={title}
                onClick={onClick}
              >
                <Icon />
                <span className="hidden @[32rem]/file-editor:inline">{label}</span>
              </Button>
            ),
          )}
        </div>
      </div>
      {errMsg && (
        <div role="alert" className="border-b px-4 py-2 text-xs text-destructive">
          {errMsg}
        </div>
      )}
    </>
  );

  const editor = (
    <CodeEditor language={language} dark={dark} value={content} onChange={setContent} />
  );
  const loadFailure = (
    <p className="p-4 text-sm text-muted-foreground">
      <Trans>Unable to open file</Trans>
    </p>
  );
  const rootClass = "@container/file-editor flex h-full min-h-0 flex-col gap-0 bg-background";

  if (isMarkdown) {
    return (
      <Tabs value={markdownMode} onValueChange={setMarkdownMode} className={rootClass}>
        {chrome}
        <TabsContent
          value="preview"
          className="min-h-0 overflow-auto p-4 data-[state=inactive]:hidden sm:p-6"
        >
          {loading ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Loading Markdown…</Trans>
            </p>
          ) : loadError ? (
            loadFailure
          ) : (
            <div className="mx-auto max-w-[var(--line-width)]">
              <WorkspaceFileLinkAgentContext value={agent.id}>
                <WorkspaceFilePathContext value={filePath}>
                  <MarkdownContent content={content} preserveLineBreaks={false} />
                </WorkspaceFilePathContext>
              </WorkspaceFileLinkAgentContext>
            </div>
          )}
        </TabsContent>
        <TabsContent value="edit" forceMount className="min-h-0 data-[state=inactive]:hidden">
          {loading ? null : loadError ? loadFailure : editor}
        </TabsContent>
      </Tabs>
    );
  }

  return (
    <div className={rootClass}>
      {chrome}
      <div className="min-h-0 flex-1">
        {isImage ? (
          <ImagePreview agentId={agent.id} filePath={filePath} />
        ) : loadError ? (
          loadFailure
        ) : (
          editor
        )}
      </div>
    </div>
  );
}

function ImagePreview({ agentId, filePath }: { agentId: string; filePath: string }) {
  const [failedUrl, setFailedUrl] = useState("");
  const url = useMemo(() => api.getAgentFileRawUrl(agentId, filePath), [agentId, filePath]);
  return failedUrl === url ? (
    <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
      <Trans>Unable to preview this image.</Trans>
    </div>
  ) : (
    <div className="flex h-full items-center justify-center overflow-auto bg-muted/30 p-6">
      <ApiImage
        src={url}
        alt={filePath}
        className="max-h-full max-w-full rounded-md border bg-background object-contain shadow-sm"
        onError={() => setFailedUrl(url)}
      />
    </div>
  );
}

function CodeEditor({
  value,
  language,
  dark,
  onChange,
}: {
  value: string;
  language: EditorLanguage;
  dark: boolean;
  onChange: (v: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef({ value, language, dark, onChange });
  latest.current = { value, language, dark, onChange };

  useEffect(() => {
    if (!hostRef.current) return;
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          editorTheme,
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          highlightSpecialChars(),
          highlightSelectionMatches(),
          foldGutter(),
          history(),
          drawSelection(),
          dropCursor(),
          rectangularSelection(),
          indentOnInput(),
          indentUnit.of("  "),
          bracketMatching(),
          closeBrackets(),
          search({ top: true }),
          EditorState.allowMultipleSelections.of(true),
          EditorView.lineWrapping,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab,
          ]),
          langComp.of(languageExtension(latest.current.language)),
          themeComp.of(themeExtensions(latest.current.dark)),
          EditorView.updateListener.of(
            (u) => u.docChanged && latest.current.onChange(u.state.doc.toString()),
          ),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (view && value !== view.state.doc.toString())
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);
  useEffect(() => {
    viewRef.current?.dispatch({ effects: langComp.reconfigure(languageExtension(language)) });
  }, [language]);
  useEffect(() => {
    viewRef.current?.dispatch({ effects: themeComp.reconfigure(themeExtensions(dark)) });
  }, [dark]);

  return <div ref={hostRef} className="h-full min-h-0 w-full overflow-hidden" />;
}
