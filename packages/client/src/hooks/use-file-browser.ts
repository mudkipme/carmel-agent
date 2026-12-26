import { i18n } from "@lingui/core";
import { useLingui } from "@lingui/react";
import type { AgentConfig, AgentFileEntry } from "@carmel-agent/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirmAction, promptText } from "@/lib/action-dialogs";
import { api } from "@/lib/api";
import { clientHost } from "@/lib/client-host";
import { errorMessage, showError } from "@/lib/errors";

export type FileSortKey = "name" | "size" | "updatedAt";
export type FileSort = { key: FileSortKey; ascending: boolean };
export type FileClipboard = { operation: "move" | "copy"; paths: string[] };
export type FileUpload = { id: string; name: string; progress: number; error?: string };
export type UploadCandidate = { file: File; relativePath: string };

const joinPath = (dir: string, name: string) => [dir, name].filter(Boolean).join("/");
const sanitizeUploadPath = (p: string) =>
  p
    .replaceAll("\\", "/")
    .split("/")
    .filter((s) => s && s !== "." && s !== "..")
    .join("/");
const reportFailures = (title: string, failed: { path: string; error: string }[]) => {
  if (failed.length)
    showError(title, new Error(failed.map((f) => `${f.path}: ${f.error}`).join("\n")));
};

export function downloadAgentFiles(agentId: string, paths: string[]) {
  if (!paths.length) return;
  const url = api.getAgentFileDownloadUrl(agentId, paths);
  if (clientHost.transport) return clientHost.transport.download(url);
  const link = Object.assign(document.createElement("a"), {
    href: url,
    rel: "noopener",
  });
  document.body.append(link);
  link.click();
  link.remove();
}

export function useFileBrowser({
  agent,
  onOpenFile,
}: {
  agent?: AgentConfig;
  onOpenFile?: (path: string) => void;
}) {
  const { i18n } = useLingui();
  const agentId = agent?.id;
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<AgentFileEntry[]>([]);
  const [loading, setLoading] = useState(Boolean(agentId));
  const [error, setError] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<FileSort>({ key: "name", ascending: true });
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<FileClipboard>();
  const [uploads, setUploads] = useState<FileUpload[]>([]);
  const reqRef = useRef(0);
  const pathRef = useRef("");
  const hiddenRef = useRef(false);
  const anchorRef = useRef("");

  const loadEntries = useCallback(
    async (nextPath: string, hidden: boolean, spinner = true) => {
      if (!agentId) return;
      const reqId = ++reqRef.current;
      if (spinner) {
        setLoading(true);
        setError("");
      }
      try {
        const res = await api.listAgentFiles(agentId, nextPath, hidden);
        if (reqId === reqRef.current) setEntries(res.entries);
      } catch (err) {
        if (reqId !== reqRef.current) return;
        setEntries([]);
        setError(errorMessage(err, i18n._("Unable to load files")));
      } finally {
        if (reqId === reqRef.current) setLoading(false);
      }
    },
    [agentId, i18n],
  );

  useEffect(() => {
    const t = setTimeout(() => void loadEntries(pathRef.current, hiddenRef.current, false), 0);
    return () => clearTimeout(t);
  }, [loadEntries]);

  const refresh = () => void loadEntries(pathRef.current, hiddenRef.current);

  const navigate = (nextPath: string) => {
    pathRef.current = nextPath;
    reqRef.current += 1;
    anchorRef.current = "";
    setPath(nextPath);
    setEntries([]);
    setSelectedPaths([]);
    setError("");
    setLoading(true);
    void loadEntries(nextPath, hiddenRef.current);
  };

  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
    return [...list].sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      const dir = sort.ascending ? 1 : -1;
      return sort.key === "size"
        ? dir * ((a.size ?? 0) - (b.size ?? 0))
        : sort.key === "updatedAt"
          ? dir * (a.updatedAt - b.updatedAt)
          : dir * a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  }, [entries, filter, sort]);

  const visibleSet = useMemo(() => new Set(visibleEntries.map((e) => e.path)), [visibleEntries]);
  const selected = selectedPaths.filter((p) => visibleSet.has(p));
  const selectedSet = new Set(selected);

  const toggleSelected = (entryPath: string, { extend }: { extend?: boolean } = {}) => {
    const anchor = visibleEntries.findIndex((e) => e.path === anchorRef.current);
    const target = visibleEntries.findIndex((e) => e.path === entryPath);
    if (extend && anchor >= 0 && target >= 0) {
      const [from, to] = anchor < target ? [anchor, target] : [target, anchor];
      setSelectedPaths((c) => [
        ...new Set([...c, ...visibleEntries.slice(from, to + 1).map((e) => e.path)]),
      ]);
      return;
    }
    anchorRef.current = entryPath;
    setSelectedPaths((c) =>
      c.includes(entryPath) ? c.filter((p) => p !== entryPath) : [...c, entryPath],
    );
  };

  const createEntry = async (type: AgentFileEntry["type"]) => {
    if (!agentId) return;
    const name = (
      await promptText({
        title: type === "directory" ? i18n._("Folder name") : i18n._("File name"),
        actionLabel: type === "directory" ? i18n._("Create folder") : i18n._("Create file"),
      })
    )?.trim();
    if (!name) return;
    try {
      await api.createAgentFileEntry(agentId, joinPath(pathRef.current, name), type);
      refresh();
    } catch (err) {
      showError(i18n._("Unable to create entry"), err);
    }
  };

  const renameEntry = async (entry: AgentFileEntry) => {
    if (!agentId) return;
    const name = (
      await promptText({
        title: i18n._("Rename {name}", { name: entry.name }),
        initialValue: entry.name,
      })
    )?.trim();
    if (!name || name === entry.name) return;
    try {
      await api.renameAgentFileEntry(agentId, entry.path, joinPath(parentPath(entry.path), name));
      refresh();
    } catch (err) {
      showError(i18n._("Unable to rename entry"), err);
    }
  };

  const deleteEntries = async (targets: AgentFileEntry[]) => {
    if (!agentId || !targets.length) return;
    const label =
      targets.length === 1
        ? `“${targets[0].name}”`
        : i18n._("{count, plural, one {# item} other {# items}}", { count: targets.length });
    if (
      !(await confirmAction({
        title: i18n._("Delete {label}?", { label }),
        description:
          targets.length === 1 && targets[0].type === "directory"
            ? i18n._("The folder and everything inside it will be permanently deleted.")
            : i18n._("The selected entries will be permanently deleted."),
        actionLabel: i18n._("Delete"),
      }))
    )
      return;
    try {
      const res = await api.batchAgentFiles(agentId, {
        operation: "delete",
        paths: targets.map((e) => e.path),
      });
      reportFailures(i18n._("Some entries could not be deleted"), res.failed);
      setSelectedPaths((c) => c.filter((p) => !res.completed.includes(p)));
      refresh();
    } catch (err) {
      showError(i18n._("Unable to delete entries"), err);
    }
  };

  const uploadFiles = async (candidates: UploadCandidate[]) => {
    if (!agentId || !candidates.length) return;
    const dir = pathRef.current;
    const targets = candidates.map(({ file, relativePath }) => {
      const name = sanitizeUploadPath(relativePath) || file.name;
      return { file, name, targetPath: joinPath(dir, name) };
    });
    const existing = new Set(entries.map((e) => e.name));
    const clashes = targets.filter(({ name }) => !name.includes("/") && existing.has(name));
    let overwrite = false;
    if (clashes.length) {
      overwrite = await confirmAction({
        title:
          clashes.length === 1
            ? i18n._("Replace “{name}”?", { name: clashes[0].name })
            : i18n._("Replace {length} files?", { length: clashes.length }),
        description: i18n._("Files with the same name in this folder will be overwritten."),
        actionLabel: i18n._("Replace"),
      });
      if (!overwrite) return;
    }

    const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setUploads(targets.map(({ name }, i) => ({ id: `${batchId}-${i}`, name, progress: 0 })));
    const failures: string[] = [];
    for (const [i, { file, name, targetPath }] of targets.entries()) {
      const id = `${batchId}-${i}`;
      try {
        await api.uploadAgentFile(agentId, targetPath, file, {
          overwrite,
          onProgress: (progress) =>
            setUploads((c) => c.map((u) => (u.id === id ? { ...u, progress } : u))),
        });
      } catch (err) {
        const message = errorMessage(err, i18n._("Upload failed"));
        failures.push(`${name}: ${message}`);
        setUploads((c) => c.map((u) => (u.id === id ? { ...u, error: message } : u)));
      }
    }
    if (failures.length) {
      showError(
        failures.length === 1
          ? i18n._("Upload failed")
          : i18n._("{length} uploads failed", { length: failures.length }),
        new Error(failures.join("\n")),
      );
    } else setUploads([]);
    refresh();
  };

  const paste = async () => {
    if (!agentId || !clipboard) return;
    try {
      const res = await api.batchAgentFiles(agentId, {
        operation: clipboard.operation,
        paths: clipboard.paths,
        destination: pathRef.current,
      });
      reportFailures(
        clipboard.operation === "move"
          ? i18n._("Some entries could not be moved")
          : i18n._("Some entries could not be copied"),
        res.failed,
      );
      if (clipboard.operation === "move" || !res.failed.length) setClipboard(undefined);
      refresh();
    } catch (err) {
      showError(i18n._("Unable to paste entries"), err);
    }
  };

  return {
    agentId,
    path,
    entries: visibleEntries,
    loading,
    error,
    showHidden,
    setShowHidden: (h: boolean) => {
      hiddenRef.current = h;
      setShowHidden(h);
      void loadEntries(pathRef.current, h);
    },
    filter,
    setFilter,
    sort,
    setSort,
    selected,
    selectedSet,
    selectedEntries: visibleEntries.filter((e) => selectedSet.has(e.path)),
    toggleSelected,
    selectAll: () => setSelectedPaths(visibleEntries.map((e) => e.path)),
    clearSelection: () => setSelectedPaths([]),
    clipboard,
    uploads,
    navigate,
    refresh,
    openEntry: (e: AgentFileEntry) =>
      e.type === "directory" ? navigate(e.path) : onOpenFile?.(e.path),
    createEntry,
    renameEntry,
    deleteEntries,
    download: (paths: string[]) => agentId && downloadAgentFiles(agentId, paths),
    uploadFiles,
    cut: (paths: string[]) => setClipboard({ operation: "move", paths }),
    copy: (paths: string[]) => setClipboard({ operation: "copy", paths }),
    paste,
  };
}

export const parentPath = (p: string) => p.split("/").filter(Boolean).slice(0, -1).join("/");

export function formatFileSize(bytes?: number) {
  if (bytes === undefined) return "";
  if (bytes < 1000) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = bytes / 1000,
    u = 0;
  while (val >= 1000 && u < units.length - 1) {
    val /= 1000;
    u += 1;
  }
  return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[u]}`;
}

export function formatFileTimestamp(ts: number) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return Date.now() - ts < 86_400_000
    ? d.toLocaleTimeString(i18n.locale, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(i18n.locale, {
        month: "short",
        day: "numeric",
        year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
      });
}

export const toUploadCandidates = (files: FileList | File[]): UploadCandidate[] =>
  [...files].map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));

export async function readDroppedFiles(dt: DataTransfer): Promise<UploadCandidate[]> {
  const roots = [...dt.items]
    .filter((i) => i.kind === "file")
    .map((i) => i.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => Boolean(e));
  if (!roots.length) return toUploadCandidates(dt.files);
  const out: UploadCandidate[] = [];
  const visit = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise<File | undefined>((r) =>
        (entry as FileSystemFileEntry).file(r, () => r(undefined)),
      );
      if (file) out.push({ file, relativePath });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (
      let batch: FileSystemEntry[];
      (batch = await new Promise((r) => reader.readEntries(r, () => r([])))).length;
    ) {
      for (const child of batch) await visit(child, relativePath);
    }
  };
  for (const root of roots) await visit(root, "");
  return out;
}
