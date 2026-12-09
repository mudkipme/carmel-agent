import { z } from "zod";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import { runTaskNow } from "../runtime/task-scheduler.ts";
import * as tasks from "../services/agent-tasks.ts";

export function createAgentTaskRoutes() {
  const route = createRouter();
  const on = mount(route, "Tasks");

  on(
    "GET /agents/{agentId}/tasks listAgentTasks",
    { ok: [z.array(S.AgentTaskSchema), "Tasks"] },
    (c) => tasks.readAgentTasks(c.get("user"), c.req.param("agentId")),
  );
  on(
    "POST /agents/{agentId}/tasks createAgentTask",
    { body: S.AgentTaskCreateRequestSchema, status: 201, ok: [S.AgentTaskSchema, "Task"] },
    (c) => tasks.createAgentTask(c.get("user"), c.req.param("agentId"), c.req.valid("json")),
  );
  on(
    "PATCH /agents/{agentId}/tasks/{taskId} updateAgentTask",
    { body: S.AgentTaskPatchRequestSchema, ok: [S.AgentTaskSchema, "Task"] },
    (c) =>
      tasks.updateAgentTask(
        c.get("user"),
        c.req.param("agentId"),
        c.req.param("taskId"),
        c.req.valid("json"),
      ),
  );
  on("DELETE /agents/{agentId}/tasks/{taskId} deleteAgentTask", { ok: true }, (c) =>
    tasks.deleteAgentTask(c.get("user"), c.req.param("agentId"), c.req.param("taskId")),
  );
  on(
    "GET /agents/{agentId}/tasks/{taskId}/runs listAgentTaskRuns",
    { ok: [z.array(S.AgentTaskRunSchema), "Runs"] },
    (c) => tasks.readTaskRuns(c.get("user"), c.req.param("agentId"), c.req.param("taskId")),
  );
  on(
    "POST /agents/{agentId}/tasks/{taskId}/run runAgentTask",
    {
      ok: [
        z.object({
          outcome: z.string(),
          detail: z.string().optional(),
          sessionId: z.string().optional(),
        }),
        "Outcome",
      ],
    },
    (c) =>
      runTaskNow(tasks.readAgentTask(c.get("user"), c.req.param("agentId"), c.req.param("taskId"))),
  );

  return route;
}
