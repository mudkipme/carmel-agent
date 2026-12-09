import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { AgentConfig, AgentFileEntry } from "@carmel-agent/shared";
import {
  ArrowDownUpIcon,
  ClipboardPasteIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  FilePlusIcon,
  FolderIcon,
  FolderPlusIcon,
  HomeIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  ScissorsIcon,
  SearchIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ActionBtn, IconBtn, MenuBtn, type MenuEntry } from "@/components/chat/ui-kit";
import { EmptyState } from "@/components/harness/form-primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  formatFileSize,
  formatFileTimestamp,
  parentPath,
  readDroppedFiles,
  toUploadCandidates,
  useFileBrowser,
  type FileSortKey,
} from "@/hooks/use-file-browser";
import { cn } from "@/lib/utils";

const sortLabels: Record<FileSortKey, string> = {
  name: /*i18n*/ "Name",
  size: /*i18n*/ "Size",
  updatedAt: /*i18n*/ "Modified",
};

export function FileManagerView({
  agent,
  onOpenFile,
}: {
  agent?: AgentConfig;
  onOpenFile: (path: string) => void;
}) {
  const { i18n } = useLingui();
  const browser = useFileBrowser({ agent, onOpenFile });
  const [dragDepth, setDragDepth] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  if (!agent)
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        <Trans>Select an agent to browse files.</Trans>
      </div>
    );

  const { write: canWrite, read: canRead, edit } = agent.permissions;
  const canRename = canWrite || edit;
  const { entries, selected, selectedEntries, selectedSet, clipboard, uploads } = browser;
  const allSelected = entries.length > 0 && selected.length === entries.length;
  const segments = browser.path.split("/").filter(Boolean);

  const entryActions = (paths: string[], targets: AgentFileEntry[]) => [
    {
      key: "download",
      icon: DownloadIcon,
      label: <Trans>Download</Trans>,
      disabled: !canRead,
      onSelect: () => browser.download(paths),
    },
    {
      key: "copy",
      icon: CopyIcon,
      label: <Trans>Copy</Trans>,
      disabled: !canWrite,
      onSelect: () => browser.copy(paths),
    },
    {
      key: "cut",
      icon: ScissorsIcon,
      label: <Trans>Cut</Trans>,
      disabled: !canWrite,
      onSelect: () => browser.cut(paths),
    },
    {
      key: "delete",
      icon: Trash2Icon,
      label: <Trans>Delete</Trans>,
      disabled: !canWrite,
      destructive: true,
      onSelect: () => void browser.deleteEntries(targets),
    },
  ];

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) void browser.uploadFiles(toUploadCandidates(e.target.files));
    e.target.value = "";
  };
  const handleDrop = async (e: DragEvent) => {
    e.preventDefault();
    setDragDepth(0);
    if (canWrite) await browser.uploadFiles(await readDroppedFiles(e.dataTransfer));
  };

  const viewMenu: MenuEntry[] = [
    {
      key: "updir",
      icon: UploadIcon,
      label: <Trans>Upload folder</Trans>,
      disabled: !canWrite,
      onSelect: () => folderInputRef.current?.click(),
    },
    {
      key: "dldir",
      icon: DownloadIcon,
      label: <Trans>Download this folder</Trans>,
      disabled: !canRead,
      onSelect: () => browser.download([browser.path]),
    },
    "sep",
    {
      key: "hidden",
      icon: browser.showHidden ? EyeOffIcon : EyeIcon,
      label: browser.showHidden ? i18n._("Hide hidden files") : i18n._("Show hidden files"),
      onSelect: () => browser.setShowHidden(!browser.showHidden),
    },
    "sep",
    ...(Object.keys(sortLabels) as FileSortKey[]).map((key) => ({
      key: `sort-${key}`,
      icon: ArrowDownUpIcon,
      label: (
        <Trans>
          Sort by {i18n._(sortLabels[key]).toLowerCase()}
          {browser.sort.key === key ? (
            <span className="ml-auto text-xs text-muted-foreground">
              {browser.sort.ascending ? "A→Z" : "Z→A"}
            </span>
          ) : null}
        </Trans>
      ),
      onSelect: () =>
        browser.setSort({
          key,
          ascending: browser.sort.key === key ? !browser.sort.ascending : true,
        }),
    })),
  ];

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-background"
      onDragEnter={(e) => e.dataTransfer.types.includes("Files") && setDragDepth((d) => d + 1)}
      onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
      onDragLeave={() => setDragDepth((d) => Math.max(0, d - 1))}
      onDrop={(e) => void handleDrop(e)}
    >
      <div className="flex min-h-[var(--header-height)] shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5">
        <nav
          aria-label={i18n._("File location")}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-[13px]"
        >
          <IconBtn
            icon={HomeIcon}
            size="icon-xs"
            label={i18n._("Working directory")}
            onClick={() => browser.navigate("")}
          />
          {segments.map((seg, i) => (
            <div key={`${seg}-${i}`} className="flex shrink-0 items-center gap-1">
              <span className="text-muted-foreground">/</span>
              <button
                type="button"
                className="rounded px-1 py-0.5 font-mono hover:bg-accent"
                onClick={() => browser.navigate(segments.slice(0, i + 1).join("/"))}
              >
                {seg}
              </button>
            </div>
          ))}
        </nav>
        <div className="flex shrink-0 items-center gap-1">
          <ActionBtn
            icon={UploadIcon}
            variant="outline"
            inlineIcon={false}
            disabled={!canWrite}
            label={<Trans>Upload</Trans>}
            onClick={() => fileInputRef.current?.click()}
          />
          <IconBtn
            icon={FilePlusIcon}
            label={i18n._("New file")}
            disabled={!canWrite}
            onClick={() => void browser.createEntry("file")}
          />
          <IconBtn
            icon={FolderPlusIcon}
            label={i18n._("New folder")}
            disabled={!canWrite}
            onClick={() => void browser.createEntry("directory")}
          />
          <IconBtn icon={RefreshCwIcon} label={i18n._("Refresh")} onClick={browser.refresh} />
          <MenuBtn
            icon={MoreHorizontalIcon}
            label={i18n._("View options")}
            contentClass="w-52"
            items={viewMenu}
          />
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <Input
          value={browser.filter}
          aria-label={i18n._("Filter this folder")}
          placeholder={i18n._("Filter this folder")}
          className="h-8 max-w-64 flex-1"
          onChange={(e) => browser.setFilter(e.target.value)}
        />
        {clipboard && (
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>
              {clipboard.operation === "move"
                ? i18n._("{count, plural, one {# item to move} other {# items to move}}", {
                    count: clipboard.paths.length,
                  })
                : i18n._("{count, plural, one {# item to copy} other {# items to copy}}", {
                    count: clipboard.paths.length,
                  })}
            </span>
            <ActionBtn
              size="xs"
              variant="outline"
              inlineIcon={false}
              icon={ClipboardPasteIcon}
              disabled={!canWrite}
              label={<Trans>Paste here</Trans>}
              onClick={() => void browser.paste()}
            />
          </div>
        )}
      </div>

      {selected.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-accent/40 px-3 py-2">
          <span className="text-xs font-medium">
            <Trans>{selected.length} selected</Trans>
          </span>
          {entryActions(selected, selectedEntries).map((a) => (
            <ActionBtn
              key={a.key}
              size="xs"
              variant={a.destructive ? "destructive" : "outline"}
              inlineIcon={false}
              icon={a.icon}
              disabled={a.disabled}
              label={a.label}
              onClick={a.onSelect}
            />
          ))}
          <ActionBtn
            size="xs"
            inlineIcon={false}
            icon={XIcon}
            className="ml-auto"
            label={<Trans>Clear</Trans>}
            onClick={browser.clearSelection}
          />
        </div>
      )}

      {browser.error && (
        <p className="shrink-0 border-b px-3 py-2 text-xs break-words text-destructive">
          {browser.error}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="text-ui-smaller sticky top-0 z-10 flex h-10 items-center gap-3 border-b bg-muted px-4 text-muted-foreground">
          <Checkbox
            className="shrink-0"
            aria-label={i18n._("Select all")}
            disabled={!entries.length}
            checked={allSelected ? true : selected.length > 0 ? "indeterminate" : false}
            onCheckedChange={(c) => (c ? browser.selectAll() : browser.clearSelection())}
          />
          <span className="flex-1">
            <Trans>Name</Trans>
          </span>
          <span className="hidden w-20 text-right sm:block">
            <Trans>Size</Trans>
          </span>
          <span className="hidden w-24 text-right sm:block">
            <Trans>Modified</Trans>
          </span>
          <span className="w-6" />
        </div>
        {browser.path && (
          <button
            type="button"
            className="nav-item flex w-full items-center gap-3 px-3 py-2 text-left text-[13px]"
            onClick={() => browser.navigate(parentPath(browser.path))}
          >
            <span className="size-4 shrink-0" />
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">..</span>
          </button>
        )}
        {browser.loading && (
          <p className="px-3 py-3 text-xs text-muted-foreground">
            <Trans>Loading files...</Trans>
          </p>
        )}
        {!browser.loading && !browser.error && !entries.length && (
          <EmptyState
            className="min-h-64"
            icon={browser.filter ? <SearchIcon /> : <FolderIcon />}
            title={browser.filter ? i18n._("No matching files") : i18n._("This folder is empty")}
            action={
              browser.filter ? (
                <Button variant="outline" size="sm" onClick={() => browser.setFilter("")}>
                  <Trans>Clear filter</Trans>
                </Button>
              ) : canWrite ? (
                <ActionBtn
                  variant="outline"
                  icon={UploadIcon}
                  label={<Trans>Upload files</Trans>}
                  onClick={() => fileInputRef.current?.click()}
                />
              ) : undefined
            }
          />
        )}
        {entries.map((entry) => {
          const [dl, copy, cut, del] = entryActions([entry.path], [entry]);
          const Icon = entry.type === "directory" ? FolderIcon : FileIcon;
          return (
            <div
              key={entry.path}
              data-active={selectedSet.has(entry.path)}
              className="nav-item group flex min-h-11 cursor-default items-center gap-3 border-b border-border/40 px-4 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              role="button"
              tabIndex={0}
              onClick={(e) =>
                e.metaKey || e.ctrlKey || e.shiftKey
                  ? browser.toggleSelected(entry.path, { extend: e.shiftKey })
                  : browser.openEntry(entry)
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  browser.openEntry(entry);
                }
              }}
            >
              <Checkbox
                className="shrink-0"
                aria-label={i18n._("Select {name}", { name: entry.name })}
                checked={selectedSet.has(entry.path)}
                onClick={(e) => {
                  e.stopPropagation();
                  browser.toggleSelected(entry.path, { extend: e.shiftKey });
                }}
              />
              <Icon className="size-4 shrink-0 text-muted-foreground" />
              <span
                className={cn(
                  "flex-1 truncate text-[13px]",
                  entry.hidden && "text-muted-foreground",
                )}
              >
                {entry.name}
              </span>
              <span className="hidden w-20 text-right text-xs text-muted-foreground tabular-nums sm:block">
                {entry.type === "directory" ? "—" : formatFileSize(entry.size)}
              </span>
              <span className="hidden w-24 text-right text-xs text-muted-foreground tabular-nums sm:block">
                {formatFileTimestamp(entry.updatedAt)}
              </span>
              <MenuBtn
                icon={MoreHorizontalIcon}
                size="icon-xs"
                label={i18n._("Actions for {name}", { name: entry.name })}
                contentClass="w-44"
                stopPropagation
                items={[
                  {
                    key: "open",
                    label: (
                      <Trans>
                        {entry.type === "directory" ? <FolderIcon /> : <FileIcon />}Open
                      </Trans>
                    ),
                    onSelect: () => browser.openEntry(entry),
                  },
                  dl,
                  "sep",
                  {
                    key: "rename",
                    icon: PencilIcon,
                    label: <Trans>Rename</Trans>,
                    disabled: !canRename,
                    onSelect: () => void browser.renameEntry(entry),
                  },
                  copy,
                  cut,
                  "sep",
                  del,
                ]}
              />
            </div>
          );
        })}
      </div>

      {uploads.length > 0 && (
        <div className="flex max-h-40 shrink-0 flex-col gap-1.5 overflow-auto border-t px-3 py-2">
          {uploads.map((u) => (
            <div key={u.id} className="flex items-center gap-2 text-xs">
              <span className="w-40 truncate">{u.name}</span>
              {u.error ? (
                <span className="flex-1 truncate text-destructive">{u.error}</span>
              ) : (
                <span className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--ui2)]">
                  <span
                    className="block h-full bg-primary transition-[width] duration-150"
                    style={{ width: `${Math.round(u.progress * 100)}%` }}
                  />
                </span>
              )}
              <span className="w-10 shrink-0 text-right text-muted-foreground tabular-nums">
                {u.error ? "" : `${Math.round(u.progress * 100)}%`}
              </span>
            </div>
          ))}
        </div>
      )}

      {dragDepth > 0 && canWrite && (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-background/80 text-sm font-medium">
          <Trans>Drop to upload into {browser.path || "the working directory"}</Trans>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInput}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: "" } as Record<string, string>)}
        className="hidden"
        onChange={handleFileInput}
      />
    </div>
  );
}
