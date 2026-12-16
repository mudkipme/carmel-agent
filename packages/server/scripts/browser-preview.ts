/** Isolated browser-test fixture. Never starts the production bootstrap or schedulers. */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stateDir = await mkdtemp(join(tmpdir(), "carmel-browser-tests-"));
const workspaceDir = join(stateDir, "workspace");
await mkdir(join(workspaceDir, "docs"), { recursive: true });
await Promise.all([
  writeFile(join(workspaceDir, "workspace-review.md"), "# Workspace review\n\nUpdated draft.\n"),
  writeFile(
    join(workspaceDir, "docs", "guide.md"),
    [
      "# Preview guide",
      "",
      "A **formatted** document.",
      "",
      "| Feature | Status |",
      "| --- | --- |",
      "| Preview | Ready |",
      "",
      "```ts",
      "const ready = true;",
      "```",
      "",
      "[Related notes](notes.markdown)",
      "",
      "![A local diagram](diagram.svg)",
      "",
      "<script>window.markdownPreviewExecuted = true</script>",
      "",
    ].join("\n"),
  ),
  writeFile(
    join(workspaceDir, "docs", "notes.markdown"),
    "# Related notes\n\nThis is a second Markdown file.\n",
  ),
  writeFile(join(workspaceDir, "docs", "plain.txt"), "Plain text stays editable.\n"),
  writeFile(
    join(workspaceDir, "docs", "diagram.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48"><rect width="120" height="48" fill="#557755"/></svg>',
  ),
]);

process.env.DATABASE_URL = ":memory:";
process.env.CARMEL_AGENT_DATA_DIR = stateDir;
process.env.CARMEL_PODMAN_SOCKET = join(stateDir, "no-container-socket");
process.env.CLIENT_DIST_DIR = new URL("../../client/dist/", import.meta.url).pathname;
process.env.CARMEL_SECRET_KEY = "isolated-browser-fixture-key";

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
const { db, initialize } = await import("../src/db/index.ts");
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
const {
  appendPiMessage,
  closePiSession,
  messageDraft,
  openPiSession,
  replacePiSessionMessages,
  withPiSession,
} = await import("../src/services/pi-session-storage.ts");
const { answerSecretRequest, createUserRequest, markUserReplySubmitted, pendingUserReply } =
  await import("../src/services/user-requests.ts");
const { agentEnvironmentId, createAgent, createSession, setAgentWorkingDir } =
  await import("../src/test-support.ts");

stopIssueQueue();
initialize();
const timestamp = Date.now();
const fixture = createSession();
const seedSession = (
  id: string,
  title: string,
  extra: Partial<typeof sessions.$inferInsert> = {},
) =>
  db
    .insert(sessions)
    .values({
      id,
      title,
      userId: fixture.userId,
      agentId: fixture.agentId,
      modelRefId: fixture.modelRefId,
      thinkingLevel: "off",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...extra,
    })
    .run();

db.update(modelRefs)
  .set({
    modelId: "deepseek/deepseek-v4-a-deliberately-long-model-name",
    input: ["text", "image"],
    reasoning: true,
  })
  .where(eq(modelRefs.id, fixture.modelRefId))
  .run();
const secondAgentId = createAgent({
  ownerUserId: fixture.userId,
  defaultModelRefId: fixture.modelRefId,
});
db.update(users)
  .set({
    username: "browser-test",
    passwordHash: await hashPassword("browser-test-password"),
    email: "browser@example.test",
    role: "admin",
  })
  .where(eq(users.id, fixture.userId))
  .run();
db.update(agents)
  .set({
    name: "Browser test agent",
    generativeUiEnabled: true,
    permissions: { read: true, write: true, edit: true, bash: true, network: false },
  })
  .where(eq(agents.id, fixture.agentId))
  .run();
setAgentWorkingDir(fixture.agentId, workspaceDir);
db.update(agents).set({ name: "Second agent" }).where(eq(agents.id, secondAgentId)).run();
setAgentWorkingDir(secondAgentId, stateDir);

const fixtureIntegrationId = "browser-telegram-integration";
db.insert(imIntegrations)
  .values({
    id: fixtureIntegrationId,
    agentId: fixture.agentId,
    userId: fixture.userId,
    platform: "telegram",
    botId: "browser-fixture-bot",
    botName: "Carmel test bot",
    status: "connected",
    updatedAt: timestamp,
  })
  .run();
db.insert(imCredentials)
  .values({
    integrationId: fixtureIntegrationId,
    value: encryptIm({ token: "fixture_never_used" }),
  })
  .run();
db.insert(imBindings)
  .values({
    integrationId: fixtureIntegrationId,
    senderId: "paired-browser-user",
    chatId: "private-browser-chat",
  })
  .run();
db.insert(imSetups)
  .values({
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
  })
  .run();

const pendingSessionId = "browser-pending-session";
seedSession(pendingSessionId, "Interrupted lookup");
const { faux, ...pendingModels } = fauxHarnessModels();
faux.setResponses([fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" })]);
let entered!: () => void;
const started = new Promise<void>((resolve) => {
  entered = resolve;
});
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
const reviewIssue = createIssue(fixture.userId, fixture.agentId, {
  title: "Review the deployment guide",
  description: "Check the setup instructions.",
  criteria: [],
  priority: "normal",
});
const backlogIssue = createIssue(fixture.userId, fixture.agentId, {
  title: "Explain backups",
  description: "For later.",
  criteria: [],
  priority: "normal",
});
db.update(issues)
  .set({ sessionId: fixture.sessionId, status: "in_review" })
  .where(eq(issues.id, reviewIssue.id))
  .run();
for (const sid of [fixture.sessionId, previousSessionId])
  db.update(sessions).set({ issueId: reviewIssue.id }).where(eq(sessions.id, sid)).run();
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
  db.insert(issueAttempts)
    .values({
      id,
      issueId: reviewIssue.id,
      sessionId,
      instructions: "",
      brief: "Check the guide.",
      outcome: "succeeded",
      summary,
      evidence,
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
      createdAt,
      finishedAt: createdAt + 1_000,
    })
    .run();
}

const taskName =
  "Review the deployment guide and keep this deliberately long task title and all its controls usable on a narrow mobile screen";
db.insert(agentTasks)
  .values({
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
  })
  .run();
const taskSessionId = "browser-task-session";
seedSession(taskSessionId, taskName, { taskId: "browser-task" });
db.insert(agentTaskRuns)
  .values({
    id: "browser-task-run",
    taskId: "browser-task",
    scheduledFor: timestamp,
    startedAt: timestamp,
    finishedAt: timestamp + 1_000,
    outcome: "succeeded",
    sessionId: taskSessionId,
  })
  .run();

const chatSessionId = "browser-chat-session";
seedSession(chatSessionId, "Make the deployment guide easier to follow");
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
await replacePiSessionMessages(chatSessionId, [
  {
    role: "user",
    content: "Review the deployment guide and make the setup instructions easier to follow.",
    timestamp,
  },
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
  ...chatCalls.map((call, i) => ({
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text" as const, text: chatOutputs[i]! }],
    isError: i === 2,
    timestamp,
  })),
  fauxAssistantMessage(
    "## A clearer path to deployment\n\nThe guide now separates **initial setup** from **everyday updates**, with a short checklist for each.\n\n- Start with the required environment variables.\n- Install dependencies and run the checks.\n- Build the app, then start the server.\n\n```bash\npnpm install --frozen-lockfile\npnpm check\npnpm build\n```\n\nThe local checks passed. The documentation search was unavailable, so I used the repository’s guide.",
  ),
]);

const generativeUiSessionId = "browser-generative-ui-session";
seedSession(generativeUiSessionId, "Plan a party budget");
const viewSource = (body: string) => ["```ui", body, "```"].join("\n");
await replacePiSessionMessages(generativeUiSessionId, [
  {
    role: "user",
    content: `Can you run this?\n\n${viewSource("<b>User-supplied markup</b>")}`,
    timestamp,
  },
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
seedSession(chartSessionId, "Compare monthly sales");
await replacePiSessionMessages(chartSessionId, [
  { role: "user", content: "Chart the sales.", timestamp },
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

const homeIssue = createIssue(fixture.userId, secondAgentId, {
  title: "Check k3s cluster health",
  description: "Run a read-only health check.",
  criteria: [],
  priority: "normal",
});
const homeReviewIssue = createIssue(fixture.userId, secondAgentId, {
  title: "Review the cluster configuration",
  description: "Review the configuration.",
  criteria: [],
  priority: "normal",
});
db.update(issues).set({ status: "needs_input" }).where(eq(issues.id, homeIssue.id)).run();
db.update(issues).set({ status: "in_review" }).where(eq(issues.id, homeReviewIssue.id)).run();
db.insert(issueAttempts)
  .values({
    id: "browser-home-issue-attempt",
    issueId: homeIssue.id,
    instructions: "",
    brief: "Check cluster health.",
    outcome: "succeeded",
    summary: "A read-only kubeconfig is needed.",
    evidence:
      "Client scan: kubectl is missing. KUBECONFIG is unset. Checks and artifacts remain on this page.",
    createdAt: timestamp,
    finishedAt: timestamp + 1000,
  })
  .run();

const collaborationSessionId = "browser-collaboration-timeline";
seedSession(collaborationSessionId, "Collaboration timeline");
await replacePiSessionMessages(collaborationSessionId, [
  { role: "user", content: "Start collaboration", timestamp: timestamp + 10 },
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
  {
    role: "toolResult",
    toolCallId: "timeline-ask",
    toolName: "ask_agent",
    content: [
      { type: "text", text: JSON.stringify({ id: "collaboration_timeline", waiting: true }) },
    ],
    isError: false,
    timestamp: timestamp + 20,
  },
  { ...fauxAssistantMessage("Original collaboration result"), timestamp: timestamp + 30 },
  { role: "user", content: "Later follow-up message", timestamp: timestamp + 40 },
  { ...fauxAssistantMessage("Latest unrelated answer"), timestamp: timestamp + 50 },
]);
db.insert(collaborations)
  .values({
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
  })
  .run();

const issueHome = ensureHome(fixture.userId, secondAgentId);
await replacePiSessionMessages(issueHome.sessionId, [
  { role: "user", content: "Check the cluster and review its configuration.", timestamp },
  fauxAssistantMessage(
    `I've queued [a read-only cluster check](/agents/${secondAgentId}/issues/${homeIssue.id}). You can keep chatting while it runs.`,
  ),
  {
    role: "homeNotice",
    text: `[${homeIssue.title}](/agents/${secondAgentId}/issues/${homeIssue.id}?from=home) — needs_input\n\nA read-only kubeconfig is needed.\n\nClient scan: kubectl is missing. KUBECONFIG is unset. Checks and artifacts remain on this page.`,
    timestamp: timestamp + 1,
  },
  fauxAssistantMessage(
    "The health check needs a read-only kubeconfig. Add it securely, then tell me which path to use.",
  ),
  {
    role: "homeNotice",
    text: "Configuration review delivered.",
    issue: {
      id: homeReviewIssue.id,
      agentId: secondAgentId,
      title: homeReviewIssue.title,
      status: "in_review",
      lastRunOutcome: "succeeded",
    },
    timestamp: timestamp + 2,
  },
  {
    role: "homeNotice",
    text: "Browser test agent replied.",
    collaboration: {
      id: "collaboration_browser_reply",
      agentId: fixture.agentId,
      agentName: "Old agent name",
      sessionId: fixture.sessionId,
      answer:
        "## Deployment findings\n\n" +
        "Verified the local checkout and documented deployment configuration. ".repeat(12) +
        "\n\n- Review runtime health separately.\n- Credentials remain with the receiving agent.",
    },
    timestamp: timestamp + 3,
  },
  {
    role: "homeNotice",
    text: `Agent ${fixture.agentId} replied to collaboration collaboration_legacy_reply:\nSaved collaboration findings.`,
    timestamp: timestamp + 4,
  },
]);

async function seedSubtask(sessionId: string, agentId: string, longConversation = false) {
  const taskSession = await openPiSession(sessionId);
  const subtaskId = await taskSession.conversation.commit(async (tx) => {
    const state = await tx.doc(Helpers);
    const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await tx.appendEntry(
      child.id,
      messageDraft({ role: "user", content: "Verify the database connections.", timestamp }),
    );
    await tx.appendEntry(
      child.id,
      messageDraft(
        fauxAssistantMessage(
          "Verified database connections. All eleven applications were checked.",
        ),
      ),
    );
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
      answer: "Verified database connections. All eleven applications were checked.",
    };
    if (longConversation) {
      await tx.appendEntry(
        taskSession.conversation.id,
        messageDraft(
          fauxAssistantMessage(
            Array.from(
              { length: 40 },
              (_, i) =>
                `Verification step ${i + 1}: checked the application and its database connection.`,
            ).join("\n\n"),
          ),
        ),
      );
    }
    await tx.appendEntry(
      taskSession.conversation.id,
      messageDraft({
        role: "homeNotice",
        text: `[Open helper](/agents/${agentId}/sessions/${sessionId}/helpers/${child.id})`,
        timestamp: timestamp + 3,
      }),
    );
    return child.id;
  }, BACKGROUND_CONTEXT);
  await closePiSession(taskSession);
  return subtaskId;
}
const subtaskId = await seedSubtask(fixture.sessionId, fixture.agentId, true);
await seedSubtask(issueHome.sessionId, secondAgentId);

const app = createApp();
const questionSessionId = "browser-question-session";
const multipleQuestionSessionId = "browser-multiple-question-session";
const secretSessionId = "browser-secret-session";
const declineSessionId = "browser-decline-session";
const receiptSessionId = "browser-receipt-session";
for (const [sessionId, title] of [
  [questionSessionId, "Choose a branch"],
  [multipleQuestionSessionId, "Choose environments"],
  [secretSessionId, "Connect GitHub"],
  [declineSessionId, "Optional question"],
  [receiptSessionId, "Credential receipts"],
] as const) {
  seedSession(sessionId, title);
  await withPiSession(sessionId, async (pi) => {
    const context = {
      sessionId,
      conversationId: String(pi.conversation.id),
      callId: "fixture-request",
    };
    if (sessionId === receiptSessionId) {
      const request = createUserRequest(
        context,
        "secret",
        secretRequestInputSchema.parse({ name: "GH_TOKEN", reason: "Connect GitHub" }),
      );
      answerSecretRequest(fixture.userId, sessionId, request.id, "fixture-only-credential");
      await appendPiMessage(pi, {
        role: "user",
        content: pendingUserReply(sessionId)!.text,
        timestamp,
      });
      markUserReplySubmitted(request.id);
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
            model: [
              { role: "user", content: "Internal question response", timestamp: timestamp + 1 },
            ],
          }),
        BACKGROUND_CONTEXT,
      );
    } else if (sessionId === secretSessionId) {
      createUserRequest(
        context,
        "secret",
        secretRequestInputSchema.parse({
          name: "GITHUB_TOKEN",
          reason: "Authenticate GitHub to create a pull request.",
        }),
      );
    } else {
      createUserRequest(
        context,
        "question",
        questionInputSchema.parse(
          sessionId === multipleQuestionSessionId
            ? {
                question: "Which environments should be deployed?",
                options: [
                  { id: "dev", label: "Development" },
                  { id: "staging", label: "Staging" },
                ],
                multiple: true,
                allowFreeText: false,
              }
            : {
                question: "Which branch should I use?",
                options: [
                  { id: "main", label: "Main" },
                  { id: "develop", label: "Develop" },
                ],
              },
        ),
      );
    }
    if (sessionId === questionSessionId) {
      await pi.conversation.commit(async (tx) => {
        for (let i = 0; i < 30; i++) {
          await tx.appendEntry(pi.conversation.id, {
            kind: "pi.user",
            model: [
              { role: "user", content: `Earlier question ${i + 1}`, timestamp: timestamp + i },
            ],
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
      }, BACKGROUND_CONTEXT);
    }
  });
}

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
const updateSockets = attachUpdateSocket(server as unknown as import("node:http").Server);
const browserSockets = attachBrowserSocket(
  server as unknown as import("node:http").Server,
  async (_agent, onMessage) => {
    let clipboardText = "Copied from the remote page";
    const frame = (seq: number) =>
      onMessage({
        type: "frame",
        seq,
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=",
        metadata: { deviceWidth: 1280, deviceHeight: 720 },
      });
    let acknowledged = 0;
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
        }
        if (cmd.type === "ack" && cmd.seq > acknowledged) {
          acknowledged = cmd.seq;
          if (acknowledged === 1) frame(2);
          if (acknowledged === 2)
            onMessage({ type: "url", url: "https://example.test/login?stream=live" });
        }
        if (cmd.type === "command") {
          if (cmd.args[0] === "open") onMessage({ type: "url", url: cmd.args[1]! });
          onMessage({ type: "command_done", id: cmd.id });
        }
      },
      close: () => {},
    };
  },
);
void browserControl(agentEnvironmentId(fixture.agentId)).requestHelp(
  "Please sign in to the billing portal.",
);
const stop = () => {
  for (const client of updateSockets.clients) client.terminate();
  updateSockets.close();
  for (const client of browserSockets.clients) client.terminate();
  browserSockets.close();
  server.close(
    () => void rm(stateDir, { recursive: true, force: true }).finally(() => process.exit(0)),
  );
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
