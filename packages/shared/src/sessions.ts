import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ApiSchemas } from "./api.ts";
import type { AgentThinkingLevel } from "./schemas.ts";

export type SessionFork = { sessionId: string; entryId: string };

export type SessionMetadata = {
  id: string;
  title: string;
  home?: boolean;
  userId: string;
  agentId: string;
  modelRefId: string;
  thinkingLevel: AgentThinkingLevel;
  revision: number;
  forkedFrom?: SessionFork;
  pinnedAt?: number;
  archivedAt?: number;
  taskId?: string;
  issueId?: string;
  collaborationId?: string;
  createdAt: number;
  updatedAt: number;
};

export type Session = SessionMetadata & {
  messages: AgentMessage[];
  messageEntryIds: string[];
  olderCursor?: string;
  observedAt?: number;
};

export type SessionSearchResult = ApiSchemas["SessionSearchResult"];
export type SessionImportResult = { sessions: Session[]; skipped: number };

type NullableMetaKeys =
  | "forkedFrom"
  | "pinnedAt"
  | "archivedAt"
  | "taskId"
  | "issueId"
  | "collaborationId";
export type SessionMetadataSource = Omit<SessionMetadata, NullableMetaKeys> & {
  [K in NullableMetaKeys]?: SessionMetadata[K] | null;
};

export function toSessionMetadata(s: SessionMetadataSource): SessionMetadata {
  return {
    id: s.id,
    title: s.title,
    ...(s.home ? { home: true } : {}),
    userId: s.userId,
    agentId: s.agentId,
    modelRefId: s.modelRefId,
    thinkingLevel: s.thinkingLevel,
    revision: s.revision,
    forkedFrom: s.forkedFrom ?? undefined,
    pinnedAt: s.pinnedAt ?? undefined,
    archivedAt: s.archivedAt ?? undefined,
    taskId: s.taskId ?? undefined,
    issueId: s.issueId ?? undefined,
    collaborationId: s.collaborationId ?? undefined,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function toSessionRow(s: SessionMetadataSource) {
  const { home: _home, ...metadata } = toSessionMetadata(s);
  return {
    ...metadata,
    forkedFrom: s.forkedFrom ?? null,
    pinnedAt: s.pinnedAt ?? null,
    archivedAt: s.archivedAt ?? null,
    taskId: s.taskId ?? null,
    issueId: s.issueId ?? null,
    collaborationId: s.collaborationId ?? null,
  };
}
