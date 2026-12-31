/** Isolated browser-test fixture. Never starts the production bootstrap or schedulers. */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stateDir = await mkdtemp(join(tmpdir(), "carmel-browser-tests-"));
const workspaceDir = join(stateDir, "workspace");
await mkdir(join(workspaceDir, "docs"), { recursive: true });
await Promise.all(
  Object.entries({
    "workspace-review.md": "# Workspace review\n\nUpdated draft.\n",
    "docs/guide.md": `# Preview guide\n\nA **formatted** document.\n\n| Feature | Status |\n| --- | --- |\n| Preview | Ready |\n\n\`\`\`ts\nconst ready = true;\n\`\`\`\n\n[Related notes](notes.markdown)\n\n![A local diagram](diagram.svg)\n\n<script>window.markdownPreviewExecuted = true</script>\n`,
    "docs/notes.markdown": "# Related notes\n\nThis is a second Markdown file.\n",
    "docs/plain.txt": "Plain text stays editable.\n",
    "docs/diagram.svg":
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48"><rect width="120" height="48" fill="#557755"/></svg>',
  }).map(([path, content]) => writeFile(join(workspaceDir, path), content)),
);

Object.assign(process.env, {
  DATABASE_URL: ":memory:",
  CARMEL_AGENT_DATA_DIR: stateDir,
  CARMEL_PODMAN_SOCKET: join(stateDir, "no-container-socket"),
  CLIENT_DIST_DIR: new URL("../../client/dist/", import.meta.url).pathname,
  CARMEL_SECRET_KEY: "isolated-browser-fixture-key",
});

const { serve } = await import("@hono/node-server");
const { eq } = await import("drizzle-orm");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
const { questionInputSchema, secretRequestInputSchema } = await import("@carmel-agent/shared");
const QRCode = (await import("qrcode")).default;
const { createApp } = await import("../src/app.ts");
const { hashPassword } = await import("../src/auth.ts");
const { attachBrowserSocket } = await import("../src/browser-socket.ts");
const { attachUpdateSocket } = await import("../src/update-socket.ts");
const { initialize } = await import("../src/db/index.ts");
const { imBindings, imCredentials, imIntegrations, imSetups } =
  await import("../src/db/im-schema.ts");
const {
  agents,
  agentTasks,
  agentTaskRuns,
  collaborations,
  issueAttempts,
  issues,
  modelRefs,
  sessions,
  users,
} = await import("../src/db/schema.ts");
const { fauxHarnessModels, openTestHarness } =
  await import("../src/effectors/testing/pi-harness.ts");
const { encryptIm } = await import("../src/im/service.ts");
const { createIssue, stopIssueQueue } = await import("../src/issues/service.ts");
const { browserControl } = await import("../src/runtime/browser-control.ts");
const { Helpers } = await import("../src/runtime/helpers.ts");
const { ensureHome } = await import("../src/services/agent-homes.ts");
const { insertRow, updateRows } = await import("../src/services/db-helpers.ts");
const { appendPiMessage, messageDraft, replacePiSessionMessages, withPiSession } =
  await import("../src/services/pi-session-storage.ts");
const { answerSecretRequest, createUserRequest, markUserReplySubmitted, pendingUserReply } =
  await import("../src/services/user-requests.ts");
const { agentEnvironmentId, createAgent, createSession, setAgentWorkingDir, startEmbeddingServer } =
  await import("../src/test-support.ts");
const { saveKnowledgeEmbedding } = await import("../src/knowledge/embeddings.ts");

stopIssueQueue();
initialize();
const embeddings = await startEmbeddingServer();
await saveKnowledgeEmbedding({
  provider: "openai-compatible",
  baseUrl: embeddings.baseUrl,
  model: "test-embed",
});
const timestamp = Date.now();
const fixture = createSession();
const userMsg = (content: string, ts = timestamp) => ({
  role: "user" as const,
  content,
  timestamp: ts,
});
const toolResultMsg = (
  call: { id: string; name: string },
  text: string,
  isError = false,
  ts = timestamp,
) => ({
  role: "toolResult" as const,
  toolCallId: call.id,
  toolName: call.name,
  content: [{ type: "text" as const, text }],
  isError,
  timestamp: ts,
});
const noticeMsg = (text: string, offset: number, extra: Record<string, unknown> = {}) => ({
  role: "homeNotice" as const,
  text,
  timestamp: timestamp + offset,
  ...extra,
});
const viewSource = (body: string) => `\`\`\`ui\n${body}\n\`\`\``;
const seedSession = (
  id: string,
  title: string,
  extra: Partial<typeof sessions.$inferInsert> = {},
) =>
  insertRow(sessions, {
    id,
    title,
    userId: fixture.userId,
    agentId: fixture.agentId,
    modelRefId: fixture.modelRefId,
    thinkingLevel: "off",
    createdAt: timestamp,
    updatedAt: timestamp,
    ...extra,
  });
const seedMessages = async (
  id: string,
  title: string,
  messages: Parameters<typeof replacePiSessionMessages>[1],
) => {
  seedSession(id, title);
  await replacePiSessionMessages(id, messages);
};
const seedIssue = (
  agentId: string,
  title: string,
  description: string,
  patch?: Partial<typeof issues.$inferInsert>,
) => {
  const issue = createIssue(fixture.userId, agentId, {
    title,
    description,
    criteria: [],
    priority: "normal",
  });
  if (patch) updateRows(issues, patch, eq(issues.id, issue.id));
  return issue;
};
const seedAttempt = (
  values: Partial<typeof issueAttempts.$inferInsert> & {
    id: string;
    issueId: string;
    brief: string;
  },
) => {
  const createdAt = values.createdAt ?? timestamp;
  insertRow(issueAttempts, {
    instructions: "",
    outcome: "succeeded",
    ...values,
    createdAt,
    finishedAt: createdAt + 1_000,
  });
};

updateRows(
  modelRefs,
  {
    modelId: "deepseek/deepseek-v4-a-deliberately-long-model-name",
    input: ["text", "image"],
    reasoning: true,
  },
  eq(modelRefs.id, fixture.modelRefId),
);
const secondAgentId = createAgent({
  ownerUserId: fixture.userId,
  defaultModelRefId: fixture.modelRefId,
});
updateRows(
  users,
  {
    username: "browser-test",
    passwordHash: await hashPassword("browser-test-password"),
    email: "browser@example.test",
    role: "admin",
  },
  eq(users.id, fixture.userId),
);
updateRows(
  agents,
  {
    name: "Browser test agent",
    generativeUiEnabled: true,
    permissions: { read: true, write: true, edit: true, bash: true, network: false },
  },
  eq(agents.id, fixture.agentId),
);
setAgentWorkingDir(fixture.agentId, workspaceDir);
updateRows(agents, { name: "Second agent" }, eq(agents.id, secondAgentId));
setAgentWorkingDir(secondAgentId, stateDir);

const fixtureIntegrationId = "browser-telegram-integration";
insertRow(imIntegrations, {
  id: fixtureIntegrationId,
  agentId: fixture.agentId,
  userId: fixture.userId,
  platform: "telegram",
  botId: "browser-fixture-bot",
  botName: "Carmel test bot",
  status: "connected",
  updatedAt: timestamp,
});
insertRow(imCredentials, {
  integrationId: fixtureIntegrationId,
  value: encryptIm({ token: "fixture_never_used" }),
});
insertRow(imBindings, {
  integrationId: fixtureIntegrationId,
  senderId: "paired-browser-user",
  chatId: "private-browser-chat",
});
insertRow(imSetups, {
  id: "browser-feishu-setup",
  agentId: fixture.agentId,
  userId: fixture.userId,
  platform: "feishu",
  status: "authorizing",
  expiresAt: timestamp + 600_000,
  createdAt: timestamp,
  nextPollAt: timestamp + 5000,
  state: encryptIm({
    deviceCode: "fixture_device_code",
    verificationUrl: "https://accounts.feishu.cn/fixture",
    qrDataUrl: await QRCode.toDataURL("https://accounts.feishu.cn/fixture"),
  }),
});

const pendingSessionId = "browser-pending-session";
seedSession(pendingSessionId, "Interrupted lookup");
const { faux, ...pendingModels } = fauxHarnessModels();
faux.setResponses([fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" })]);
let entered!: () => void;
const started = new Promise<void>((resolve) => void (entered = resolve));
const checkpoint = await openTestHarness(pendingSessionId, {
  ...pendingModels,
  tools: [
    {
      name: "lookup",
      label: "Lookup",
      description: "Pending lookup",
      replay: "safe",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute(_id, _args, _update, _tools, _invocation, context) {
        entered();
        await new Promise((_, reject) =>
          context.abortSignal!.addEventListener(
            "abort",
            () => reject(context.abortSignal!.reason),
            { once: true },
          ),
        );
        return { content: [] };
      },
    },
  ],
});
await checkpoint.session.conversation.submit(
  { type: "input", content: "Look up a record", whenBusy: "reject" },
  checkpoint.context,
);
await started;
await checkpoint.close();

const previousSessionId = "browser-previous-session";
seedSession(previousSessionId, "Previous issue conversation");
const reviewIssue = seedIssue(
  fixture.agentId,
  "Review the deployment guide",
  "Check the setup instructions.",
  { sessionId: fixture.sessionId, status: "in_review" },
);
const backlogIssue = seedIssue(fixture.agentId, "Explain backups", "For later.");
for (const sid of [fixture.sessionId, previousSessionId])
  updateRows(sessions, { issueId: reviewIssue.id }, eq(sessions.id, sid));
for (const [id, sessionId, createdAt, summary, evidence, after] of [
  [
    "browser-current-attempt",
    fixture.sessionId,
    timestamp,
    "Ready for review.",
    "The setup commands were checked against the project configuration. All local checks passed.",
    "Final verified deployment guide",
  ],
  [
    "browser-previous-attempt",
    previousSessionId,
    timestamp - 10_000,
    "Earlier verification result.",
    "Initial review before the final verification.",
    "First draft of the deployment guide",
  ],
] as const) {
  seedAttempt({
    id,
    issueId: reviewIssue.id,
    sessionId,
    brief: "Check the guide.",
    summary,
    evidence,
    createdAt,
    snapshot: {
      files: [
        {
          path: "docs/deployment.md",
          change: "modified",
          before: "Original deployment guide",
          after,
        },
      ],
      capturedAt: createdAt + 1_000,
    },
  });
}

const taskName =
  "Review the deployment guide and keep this deliberately long task title and all its controls usable on a narrow mobile screen";
insertRow(agentTasks, {
  id: "browser-task",
  agentId: fixture.agentId,
  userId: fixture.userId,
  name: taskName,
  prompt: "Review the guide.",
  scheduleKind: "interval",
  scheduleValue: "86400000",
  status: "paused",
  createdAt: timestamp,
  updatedAt: timestamp,
});
const taskSessionId = "browser-task-session";
seedSession(taskSessionId, taskName, { taskId: "browser-task" });
insertRow(agentTaskRuns, {
  id: "browser-task-run",
  taskId: "browser-task",
  scheduledFor: timestamp,
  startedAt: timestamp,
  finishedAt: timestamp + 1_000,
  outcome: "succeeded",
  sessionId: taskSessionId,
});

const chatSessionId = "browser-chat-session";
const chatCalls = [
  fauxToolCall("read", { path: "docs/deployment.md" }, { id: "preview-read" }),
  fauxToolCall("bash", { command: "pnpm check" }, { id: "preview-bash" }),
  fauxToolCall("mcp__docs__search", { query: "deployment checklist" }, { id: "preview-search" }),
];
const chatOutputs = [
  "# Deployment\n\nInstall dependencies and configure your environment.",
  "All checks passed.\n<script>This is plain tool output, not markup.</script>",
  "Search service unavailable. The local guide is still available.",
];
await seedMessages(chatSessionId, "Make the deployment guide easier to follow", [
  userMsg("Review the deployment guide and make the setup instructions easier to follow."),
  fauxAssistantMessage(
    [
      {
        type: "thinking",
        thinking:
          "I’ll check the guide against the project configuration, then verify the commands.",
      },
      { type: "text", text: "I’ll read the current guide and check the setup steps." },
      ...chatCalls,
    ],
    { stopReason: "toolUse" },
  ),
  ...chatCalls.map((call, i) => toolResultMsg(call, chatOutputs[i]!, i === 2)),
  fauxAssistantMessage(
    "## A clearer path to deployment\n\nThe guide now separates **initial setup** from **everyday updates**, with a short checklist for each.\n\n- Start with the required environment variables.\n- Install dependencies and run the checks.\n- Build the app, then start the server.\n\n```bash\npnpm install --frozen-lockfile\npnpm check\npnpm build\n```\n\nThe local checks passed. The documentation search was unavailable, so I used the repository’s guide.",
  ),
]);

const generativeUiSessionId = "browser-generative-ui-session";
await seedMessages(generativeUiSessionId, "Plan a party budget", [
  userMsg(`Can you run this?\n\n${viewSource("<b>User-supplied markup</b>")}`),
  fauxAssistantMessage(
    `Each guest costs $25.\n\n${viewSource(`<label>Guests <input id="guests" type="number" value="4"></label>
<p>Total: <strong id="total"></strong></p>
<button id="use">Use this</button>
<a id="docs" href="https://example.com/venue">Venue</a>
<pre id="probe"></pre>
<script>
  const guests = document.getElementById("guests");
  const update = () => { document.getElementById("total").textContent = "$" + guests.value * 25; };
  guests.addEventListener("input", update);
  update();
  document.getElementById("use").addEventListener("click", () => chat.suggestMessage("Plan for " + guests.value + " guests"));
  chat.suggestMessage("Sent without a click");
  (async () => {
    const blocked = async (action) => { try { await action(); return false; } catch { return true; } };
    const results = {
      page: await blocked(() => parent.document.title),
      cookies: await blocked(() => document.cookie),
      storage: await blocked(() => localStorage.length),
      api: await blocked(() => fetch("/api/health")),
      popup: await blocked(() => { if (!window.open("/")) throw new Error(); }),
      topNavigation: await blocked(() => { top.location = "/api/health"; }),
      image: await blocked(() => new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = resolve;
        image.onerror = reject;
        image.src = new URL("/favicon.ico", document.baseURI).href;
      })),
    };
    document.getElementById("probe").textContent = Object.entries(results).map(([name, ok]) => name + ":" + (ok ? "blocked" : "ALLOWED")).join(" ");
  })();
</script>`)}\n\nChange the number to see the total.`,
  ),
]);

const chartSessionId = "browser-chart-session";
await seedMessages(chartSessionId, "Compare monthly sales", [
  userMsg("Chart the sales."),
  fauxAssistantMessage(
    viewSource(`<button id="next">Next year</button>
<canvas id="sales" role="img" aria-label="Sales rise from January to March"></canvas>
<script>
  const chart = new Chart(document.getElementById("sales"), {
    type: "bar",
    data: { labels: ["Jan", "Feb", "Mar"], datasets: [{ label: "Sales", data: [3, 5, 8] }] },
    options: { animation: false },
  });
  document.getElementById("next").addEventListener("click", () => {
    chart.data.datasets = [{ label: "Sales", data: [8, 8, 8] }];
    chart.update();
  });
</script>`),
  ),
]);

const homeIssue = seedIssue(
  secondAgentId,
  "Check k3s cluster health",
  "Run a read-only health check.",
  { status: "needs_input" },
);
const homeReviewIssue = seedIssue(
  secondAgentId,
  "Review the cluster configuration",
  "Review the configuration.",
  { status: "in_review" },
);
seedAttempt({
  id: "browser-home-issue-attempt",
  issueId: homeIssue.id,
  brief: "Check cluster health.",
  summary: "A read-only kubeconfig is needed.",
  evidence:
    "Client scan: kubectl is missing. KUBECONFIG is unset. Checks and artifacts remain on this page.",
});

const collaborationSessionId = "browser-collaboration-timeline";
await seedMessages(collaborationSessionId, "Collaboration timeline", [
  userMsg("Start collaboration", timestamp + 10),
  {
    ...fauxAssistantMessage(
      [
        fauxToolCall(
          "ask_agent",
          { agentId: secondAgentId, question: "Review the deployment." },
          { id: "timeline-ask" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    timestamp: timestamp + 15,
  },
  toolResultMsg(
    { id: "timeline-ask", name: "ask_agent" },
    JSON.stringify({ id: "collaboration_timeline", waiting: true }),
    false,
    timestamp + 20,
  ),
  { ...fauxAssistantMessage("Original collaboration result"), timestamp: timestamp + 30 },
  userMsg("Later follow-up message", timestamp + 40),
  { ...fauxAssistantMessage("Latest unrelated answer"), timestamp: timestamp + 50 },
]);
insertRow(collaborations, {
  id: "collaboration_timeline",
  userId: fixture.userId,
  sourceAgentId: fixture.agentId,
  targetAgentId: secondAgentId,
  sourceSessionId: collaborationSessionId,
  kind: "consult",
  status: "answered",
  request: "Review the deployment.",
  answer: "Reviewed.",
  sourceKey: "browser:collaboration-timeline",
  createdAt: timestamp + 20,
});

const { saveConnection, createCollaboration } = await import("../src/collaborations/service.ts");
saveConnection(fixture.userId, fixture.agentId, {
  peerAgentId: secondAgentId,
  direction: "outgoing",
  capabilities: { consult: false, createTask: true, queueTask: false },
});
const proposalIssueId = createCollaboration(
  { userId: fixture.userId, agentId: fixture.agentId, sessionId: collaborationSessionId },
  secondAgentId,
  "browser-proposal",
  "Review the backup process.",
  { title: "Review the backup process", description: "Review the backup process." },
).targetIssueId!;
insertRow(collaborations, {
  id: "browser-delegated-task",
  userId: fixture.userId,
  sourceAgentId: fixture.agentId,
  targetAgentId: secondAgentId,
  sourceSessionId: fixture.sessionId,
  sourceIssueId: reviewIssue.id,
  targetIssueId: homeIssue.id,
  kind: "task",
  status: "answered",
  request: "Check the cluster.",
  sourceKey: "browser:delegated-task",
  createdAt: timestamp,
});

const issueHome = ensureHome(fixture.userId, secondAgentId);
await replacePiSessionMessages(issueHome.sessionId, [
  userMsg("Check the cluster and review its configuration."),
  fauxAssistantMessage(
    `I've queued [a read-only cluster check](/agents/${secondAgentId}/issues/${homeIssue.id}). You can keep chatting while it runs.`,
  ),
  noticeMsg(
    `[${homeIssue.title}](/agents/${secondAgentId}/issues/${homeIssue.id}?from=home) — needs_input\n\nA read-only kubeconfig is needed.\n\nClient scan: kubectl is missing. KUBECONFIG is unset. Checks and artifacts remain on this page.`,
    1,
  ),
  fauxAssistantMessage(
    "The health check needs a read-only kubeconfig. Add it securely, then tell me which path to use.",
  ),
  noticeMsg("Configuration review delivered.", 2, {
    issue: {
      id: homeReviewIssue.id,
      agentId: secondAgentId,
      title: homeReviewIssue.title,
      status: "in_review",
      lastRunOutcome: "succeeded",
    },
  }),
  noticeMsg("Browser test agent replied.", 3, {
    collaboration: {
      id: "collaboration_browser_reply",
      agentId: fixture.agentId,
      agentName: "Old agent name",
      taskId: reviewIssue.id,
      answer:
        "## Deployment findings\n\n" +
        "Verified the local checkout and documented deployment configuration. ".repeat(12) +
        "\n\n- Review runtime health separately.\n- Credentials remain with the receiving agent.",
    },
  }),
  noticeMsg(
    `Agent ${fixture.agentId} replied to collaboration collaboration_legacy_reply:\nSaved collaboration findings.`,
    4,
  ),
]);

const { saveHomeMemory } = await import("../src/home-memory/service.ts");
const memoryPrompt = "I prefer updates on Thursdays.";
const memoryEntry = await withPiSession(issueHome.sessionId, async (pi) => {
  const entry = await appendPiMessage(pi, userMsg(memoryPrompt));
  await appendPiMessage(pi, fauxAssistantMessage("Thursday updates it is."));
  return entry;
});
saveHomeMemory(
  fixture.userId,
  secondAgentId,
  { content: "Prefers Thursday updates." },
  {
    origin: "automatic",
    eventId: "",
    entryId: null,
    quote: memoryPrompt,
    sources: [{ sessionId: issueHome.sessionId, entryId: memoryEntry }],
  },
);

const seedSubtask = (sessionId: string, agentId: string, longConversation = false) =>
  withPiSession(sessionId, (taskSession) =>
    taskSession.conversation.commit(async (tx) => {
      const state = await tx.doc(Helpers);
      const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const answer = "Verified database connections. All eleven applications were checked.";
      await tx.appendEntry(child.id, messageDraft(userMsg("Verify the database connections.")));
      await tx.appendEntry(child.id, messageDraft(fauxAssistantMessage(answer)));
      state.items[String(child.id)] = {
        userId: fixture.userId,
        agentId,
        callId: 0,
        id: child.id,
        parentId: taskSession.conversation.id,
        name: "Database verification",
        task: "Verify the database connections.",
        background: true,
        createdAt: timestamp,
        wakeAt: timestamp,
        deadline: timestamp + 300_000,
        status: "done",
        answer,
      };
      if (longConversation) {
        const steps = Array.from(
          { length: 40 },
          (_, i) =>
            `Verification step ${i + 1}: checked the application and its database connection.`,
        ).join("\n\n");
        await tx.appendEntry(
          taskSession.conversation.id,
          messageDraft(fauxAssistantMessage(steps)),
        );
      }
      await tx.appendEntry(
        taskSession.conversation.id,
        messageDraft(
          noticeMsg(
            `[Open helper](/agents/${agentId}/sessions/${sessionId}/helpers/${child.id})`,
            3,
          ),
        ),
      );
      return child.id;
    }, BACKGROUND_CONTEXT),
  );
const subtaskId = await seedSubtask(fixture.sessionId, fixture.agentId, true);
await seedSubtask(issueHome.sessionId, secondAgentId);

const app = createApp();
const questionSessionId = "browser-question-session";
const multipleQuestionSessionId = "browser-multiple-question-session";
const secretSessionId = "browser-secret-session";
const declineSessionId = "browser-decline-session";
const receiptSessionId = "browser-receipt-session";
const branchQuestion = {
  question: "Which branch should I use?",
  options: [
    { id: "main", label: "Main" },
    { id: "develop", label: "Develop" },
  ],
};
type PiSessionHandle = Parameters<Parameters<typeof withPiSession>[1]>[0];
async function seedRequest<K extends "question" | "secret">(
  sessionId: string,
  title: string,
  kind: K,
  input: K extends "question"
    ? Parameters<typeof questionInputSchema.parse>[0]
    : Parameters<typeof secretRequestInputSchema.parse>[0],
  after?: (pi: PiSessionHandle, req: ReturnType<typeof createUserRequest>) => Promise<void>,
) {
  seedSession(sessionId, title);
  await withPiSession(sessionId, async (pi) => {
    const ctx = {
      sessionId,
      conversationId: String(pi.conversation.id),
      callId: "fixture-request",
    };
    const req =
      kind === "question"
        ? createUserRequest(ctx, "question", questionInputSchema.parse(input))
        : createUserRequest(ctx, "secret", secretRequestInputSchema.parse(input));
    await after?.(pi, req);
  });
}
await seedRequest(questionSessionId, "Choose a branch", "question", branchQuestion, (pi) =>
  pi.conversation.commit(async (tx) => {
    for (let i = 0; i < 30; i++) {
      await tx.appendEntry(pi.conversation.id, {
        kind: "pi.user",
        model: [userMsg(`Earlier question ${i + 1}`, timestamp + i)],
      });
      await tx.appendEntry(pi.conversation.id, {
        kind: "pi.assistant",
        model: [
          fauxAssistantMessage(
            `Earlier progress ${i + 1}.\n\nThe agent reviewed the project and is waiting for your answer before continuing.`,
          ),
        ],
      });
    }
  }, BACKGROUND_CONTEXT),
);
await seedRequest(multipleQuestionSessionId, "Choose environments", "question", {
  question: "Which environments should be deployed?",
  options: [
    { id: "dev", label: "Development" },
    { id: "staging", label: "Staging" },
  ],
  multiple: true,
  allowFreeText: false,
});
await seedRequest(secretSessionId, "Connect GitHub", "secret", {
  name: "GITHUB_TOKEN",
  reason: "Authenticate GitHub to create a pull request.",
});
await seedRequest(declineSessionId, "Optional question", "question", branchQuestion);
await seedRequest(
  receiptSessionId,
  "Credential receipts",
  "secret",
  { name: "GH_TOKEN", reason: "Connect GitHub" },
  async (pi, req) => {
    answerSecretRequest(fixture.userId, receiptSessionId, req.id, "fixture-only-credential");
    await appendPiMessage(pi, userMsg(pendingUserReply(receiptSessionId)!.text));
    markUserReplySubmitted(req.id);
    await pi.conversation.commit(
      (tx) =>
        tx.appendEntry(pi.conversation.id, {
          kind: "carmel.user-request-response",
          data: {
            carmelUserRequestReceipt: {
              requestId: "fixture-question",
              kind: "question",
              status: "answered",
              question: "Which branch?",
              answer: "Main",
            },
          },
          model: [userMsg("Internal question response", timestamp + 1)],
        }),
      BACKGROUND_CONTEXT,
    );
  },
);

let delayFirstChatConnection = true;
const server = serve(
  {
    fetch: async (request, env) => {
      if (
        delayFirstChatConnection &&
        new URL(request.url).pathname === `/api/sessions/${chatSessionId}/connection`
      ) {
        delayFirstChatConnection = false;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      return app.fetch(request, env);
    },
    port: 0,
    hostname: "127.0.0.1",
  },
  (address) => {
    console.log(
      JSON.stringify({
        url: `http://127.0.0.1:${address.port}`,
        agentId: fixture.agentId,
        secondAgentId,
        proposalIssueId,
        homeIssueId: homeIssue.id,
        homeReviewIssueId: homeReviewIssue.id,
        reviewIssueId: reviewIssue.id,
        subtaskId,
        subtaskSessionId: fixture.sessionId,
        backlogIssueId: backlogIssue.id,
        previousSessionId,
        pendingSessionId,
        taskSessionId,
        taskName,
        chatSessionId,
        generativeUiSessionId,
        chartSessionId,
        collaborationSessionId,
        questionSessionId,
        multipleQuestionSessionId,
        secretSessionId,
        declineSessionId,
        receiptSessionId,
      }),
    );
  },
);
const httpServer = server as unknown as import("node:http").Server;
const updateSockets = attachUpdateSocket(httpServer);
const browserSockets = attachBrowserSocket(httpServer, async (_agent, onMessage) => {
  let clipboardText = "Copied from the remote page";
  let acknowledged = 0;
  const frame = (seq: number) =>
    onMessage({
      type: "frame",
      seq,
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=",
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
    });
  queueMicrotask(() => {
    onMessage({ type: "ready" });
    onMessage({ type: "url", url: "https://example.test/login" });
    frame(1);
  });
  return {
    send: (message) => {
      const cmd = message as {
        type: string;
        id: number;
        args: string[];
        seq: number;
        requestId: string;
        operation: string;
        text?: string;
      };
      if (cmd.type === "clipboard") {
        if (cmd.operation === "paste") clipboardText = cmd.text ?? "";
        onMessage({
          type: "clipboard_result",
          requestId: cmd.requestId,
          ...(cmd.operation === "copy" ? { text: clipboardText } : {}),
        });
      } else if (cmd.type === "ack" && cmd.seq > acknowledged) {
        acknowledged = cmd.seq;
        if (acknowledged === 1) frame(2);
        else if (acknowledged === 2)
          onMessage({ type: "url", url: "https://example.test/login?stream=live" });
      } else if (cmd.type === "command") {
        if (cmd.args[0] === "open") onMessage({ type: "url", url: cmd.args[1]! });
        onMessage({ type: "command_done", id: cmd.id });
      }
    },
    close: () => {},
  };
});
void browserControl(agentEnvironmentId(fixture.agentId)).requestHelp(
  "Please sign in to the billing portal.",
);
const stop = () => {
  for (const ws of [updateSockets, browserSockets]) {
    for (const client of ws.clients) client.terminate();
    ws.close();
  }
  embeddings.close();
  server.close(
    () => void rm(stateDir, { recursive: true, force: true }).finally(() => process.exit(0)),
  );
  if ("closeAllConnections" in server) server.closeAllConnections();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
