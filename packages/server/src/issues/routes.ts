import { z } from "zod";
import { createRouter, mount } from "../openapi/routes.ts";
import * as S from "../openapi/schemas.ts";
import * as svc from "./service.ts";

const scope = (c: { get(k: "user"): { id: string }; req: { param(k: "agentId"): string } }) =>
  [c.get("user").id, c.req.param("agentId")] as const;
const ids = (c: {
  get(k: "user"): { id: string };
  req: { param(k: "agentId" | "issueId"): string };
}) => [c.get("user").id, c.req.param("agentId"), c.req.param("issueId")] as const;

export function createIssueRoutes() {
  const route = createRouter();
  const on = mount(route, "Issues", { errors: [400, 404, 409], okDesc: "Issue detail" });
  const issue = [S.IssueDetailSchema, "Issue"] as const;
  const act = (
    target: Parameters<typeof on>[0],
    description: string,
    fn: (u: string, a: string, i: string) => unknown,
    ok:
      | readonly [typeof S.IssueDetailSchema, string]
      | typeof S.IssueDetailSchema = S.IssueDetailSchema,
  ) => on(target, { description, ok }, (c) => fn(...ids(c as never)));

  on(
    "GET /agents/{agentId}/issues listIssues",
    {
      description: "The caller's own issues on this agent",
      ok: [z.array(S.IssueSchema), "Issues"],
    },
    (c) => svc.readIssues(...scope(c)),
  );
  on(
    "POST /agents/{agentId}/issues createIssue",
    {
      description: "Saves an agent-owned brief without starting work.",
      body: S.IssueCreateRequestSchema,
      status: 201,
      ok: issue,
    },
    (c) => svc.createIssue(...scope(c), c.req.valid("json")),
  );
  on("GET /agents/{agentId}/issues/{issueId} getIssue", { ok: issue }, (c) =>
    svc.readIssueView(...ids(c)),
  );
  on(
    "PATCH /agents/{agentId}/issues/{issueId} updateIssue",
    {
      description: "Edit an idle brief or move unstarted work between backlog and todo.",
      body: S.IssuePatchRequestSchema,
      ok: issue,
    },
    (c) => svc.updateIssue(...ids(c), c.req.valid("json")),
  );
  on(
    "DELETE /agents/{agentId}/issues/{issueId} deleteIssue",
    {
      description:
        "Deletes the issue and all attempt sessions. Refused while a run is in progress.",
      ok: true,
    },
    async (c) => void (await svc.deleteIssue(...ids(c))),
  );
  act(
    "POST /agents/{agentId}/issues/{issueId}/adopt adoptIssue",
    "Adopt a proposed task and queue it as the receiving agent's owner.",
    svc.adoptIssue,
  );
  act(
    "POST /agents/{agentId}/issues/{issueId}/interrupt interruptIssue",
    "Stops the current run. The issue stays open for a reply.",
    svc.interruptIssue,
    issue,
  );
  act(
    "POST /agents/{agentId}/issues/{issueId}/cancel cancelIssue",
    "Stops any run and closes the issue as cancelled.",
    svc.cancelIssue,
    issue,
  );
  on(
    "POST /agents/{agentId}/issues/{issueId}/runs runIssue",
    {
      description:
        "Queue work; continue the conversation unless fresh is true. One issue runs per agent.",
      body: S.IssueRunRequestSchema,
      ok: S.IssueDetailSchema,
    },
    (c) => svc.runIssue(...ids(c), c.req.valid("json")),
  );
  on(
    "POST /agents/{agentId}/issues/{issueId}/notes addIssueNote",
    {
      description: "Save a note without triggering execution or changing status.",
      body: S.IssueNoteRequestSchema,
      ok: S.IssueDetailSchema,
    },
    (c) => svc.addIssueNote(...ids(c), c.req.valid("json").body),
  );
  on(
    "POST /agents/{agentId}/issues/{issueId}/updates sendIssueUpdate",
    {
      description: "Steer the active Pi lane; persist visible update delivery status.",
      body: S.IssueNoteRequestSchema,
      ok: S.IssueDetailSchema,
    },
    (c) => svc.sendIssueUpdate(...ids(c), c.req.valid("json").body),
  );
  act(
    "DELETE /agents/{agentId}/issues/{issueId}/queue removeIssueFromQueue",
    "Return a queued issue to Backlog; retain instructions in the discussion.",
    svc.removeIssueFromQueue,
  );
  on(
    "POST /agents/{agentId}/issues/{issueId}/queue/move moveQueuedIssue",
    {
      description: "Move a job up or down among this user's queued issues.",
      body: S.IssueQueueMoveRequestSchema,
      ok: S.IssueDetailSchema,
    },
    (c) => svc.moveQueuedIssue(...ids(c), c.req.valid("json").direction),
  );
  act(
    "POST /agents/{agentId}/issues/{issueId}/accept acceptIssue",
    "Accept a result in review and mark the issue done.",
    svc.acceptIssue,
  );
  act(
    "POST /agents/{agentId}/issues/{issueId}/reopen reopenIssue",
    "Reopen a closed issue without starting work.",
    svc.reopenIssue,
  );
  return route;
}
