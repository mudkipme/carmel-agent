import { createIntegrationRoutes } from "./integrations.ts";
import { createCollaborationRoutes } from "../collaborations/routes.ts";
import { createHomeMemoryRoutes } from "../home-memory/index.ts";
import { createImIntegrationRoutes } from "../im/routes.ts";
import { createIssueRoutes } from "../issues/routes.ts";
import { createKnowledgeRoutes } from "../knowledge/routes.ts";
import { createRouter } from "../openapi/routes.ts";
import { createHomeRoutes } from "./agent-homes.ts";
import { createAgentRunRoutes } from "./agent-runs.ts";
import { createAgentTaskRoutes } from "./agent-tasks.ts";
import { createAgentRoutes } from "./agents.ts";
import { createApiKeyRoutes } from "./api-keys.ts";
import { createAuthRoutes } from "./auth.ts";
import { createEnvironmentSecretRoutes } from "./environment-secrets.ts";
import { createEnvironmentRoutes } from "./environments.ts";
import { createHelperRoutes } from "./helpers.ts";
import { createModelRoutes } from "./models.ts";
import { createProviderConfigRoutes } from "./provider-configs.ts";
import { createPublicShareRoutes } from "./public-shares.ts";
import { createSessionRoutes } from "./sessions.ts";
import { createSystemRoutes } from "./system.ts";
import { createUserRequestRoutes } from "./user-requests.ts";
import { createUserRoutes } from "./users.ts";

export function createApiRoutes() {
  const api = createRouter();
  for (const [path, sub] of [
    ["/", createSystemRoutes()],
    ["/integrations", createIntegrationRoutes()],
    ["/auth", createAuthRoutes()],
    ["/", createPublicShareRoutes()],
    ["/", createUserRoutes()],
    ["/", createApiKeyRoutes()],
    ["/", createModelRoutes()],
    ["/", createProviderConfigRoutes()],
    ["/", createAgentRoutes()],
    ["/", createEnvironmentRoutes()],
    ["/", createEnvironmentSecretRoutes()],
    ["/", createUserRequestRoutes()],
    ["/", createImIntegrationRoutes()],
    ["/", createKnowledgeRoutes()],
    ["/", createAgentTaskRoutes()],
    ["/", createIssueRoutes()],
    ["/", createCollaborationRoutes()],
    ["/", createAgentRunRoutes()],
    ["/", createSessionRoutes()],
    ["/", createHomeRoutes()],
    ["/", createHomeMemoryRoutes()],
    ["/", createHelperRoutes()],
  ] as const)
    api.route(path, sub);
  return api;
}
