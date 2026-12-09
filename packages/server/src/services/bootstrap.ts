import { and, eq, isNull } from "drizzle-orm";
import { sessions, users } from "../db/schema.ts";
import {
  serializeModelRef,
  serializeProviderConfig,
  serializePublicAgent,
  serializeUser,
  sessionMetadataSerializer,
} from "../serializers.ts";
import { readProviderConfigs, readVisibleAgents, readVisibleModelRefs } from "./agent-access.ts";
import { findAll } from "./db-helpers.ts";
import { readModelCatalog } from "./model-catalog.ts";

export const readBootstrapPayload = (userId: string) => ({
  users: findAll(users, eq(users.id, userId)).map(serializeUser),
  agents: readVisibleAgents(userId).map(serializePublicAgent),
  providerConfigs: readProviderConfigs().map(serializeProviderConfig),
  modelRefs: readVisibleModelRefs(userId).map(serializeModelRef),
  modelCatalog: readModelCatalog(),
  sessions: readSessionMetadataForUser(userId),
});

export const readSessionMetadataForUser = (userId: string) =>
  findAll(
    sessions,
    and(
      eq(sessions.userId, userId),
      isNull(sessions.archivedAt),
      isNull(sessions.taskId),
      isNull(sessions.issueId),
    ),
  )
    .sort((a, b) =>
      a.pinnedAt && b.pinnedAt
        ? b.pinnedAt - a.pinnedAt
        : a.pinnedAt
          ? -1
          : b.pinnedAt
            ? 1
            : b.updatedAt - a.updatedAt,
    )
    .map(sessionMetadataSerializer(userId));
