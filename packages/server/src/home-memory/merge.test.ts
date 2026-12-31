import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

const root = await mkdtemp(join(tmpdir(), "carmel-memory-merge-"));
process.env.CARMEL_AGENT_DATA_DIR = root;
process.env.DATABASE_URL = ":memory:";
const { db, initialize } = await import("../db/index.ts");
const { agents, homeEvents } = await import("../db/schema.ts");
const { createSession, createUser, startEmbeddingServer } = await import("../test-support.ts");
const memory = await import("./service.ts");
const { saveKnowledgeSettings } = await import("../knowledge/service.ts");
const { saveKnowledgeEmbedding } = await import("../knowledge/embeddings.ts");
const { documentStamps } = await import("../knowledge/index-store.ts");
const {
  searchHomeMemory,
  refreshHomeMemoryIndex,
  waitHomeMemoryIndexJob,
  recallHomeMemories,
  homeMemoryIndexKey,
  startHomeMemoryIndexes,
  stopHomeMemoryIndexes,
} = await import("./search.ts");
const { homeMemoryPassage } = await import("./notebook.ts");
const { ensureHome } = await import("../services/agent-homes.ts");
const { buildHomeMemorySections, createHomeMemoryTools } = await import("./tools.ts");
const { createKnowledgeTools } = await import("../knowledge/tools.ts");
initialize();
const endpoint = await startEmbeddingServer();
await saveKnowledgeEmbedding({
  provider: "openai-compatible",
  baseUrl: endpoint.baseUrl,
  model: "test-embed",
});
after(async () => {
  await stopHomeMemoryIndexes();
  endpoint.close();
  await rm(root, { recursive: true, force: true });
});

function fixture() {
  const value = createSession();
  db.update(agents).set({ shared: true }).where(eq(agents.id, value.agentId)).run();
  return value;
}

async function refresh(userId: string, agentId: string) {
  refreshHomeMemoryIndex(userId, agentId);
  await waitHomeMemoryIndexJob(userId, agentId);
}

async function enableIndex(userId: string, agentId: string) {
  memory.setHomeMemorySettings(userId, agentId, { retrieval: { enabled: true } });
  await refresh(userId, agentId);
}

const indexedNotes = (userId: string, agentId: string) => [
  ...documentStamps(homeMemoryIndexKey(userId, agentId), "memories").keys(),
];

test("semantic results stay with their owner, follow edits, and fall back to keyword search", async () => {
  const value = fixture(),
    other = createUser();
  const own = memory.saveHomeMemory(value.userId, value.agentId, {
    title: "Meals",
    content: "Prefer lentil dishes.",
  });
  const foreign = memory.saveHomeMemory(other, value.agentId, { content: "Prefer a big meal." });
  await enableIndex(value.userId, value.agentId);
  await enableIndex(other, value.agentId);
  assert.deepEqual(indexedNotes(value.userId, value.agentId), [`${own.id}.md`]);
  assert.deepEqual(indexedNotes(other, value.agentId), [`${foreign.id}.md`]);
  const search = (query: string, mode: "semantic" | "deep" = "semantic") =>
    searchHomeMemory(value.userId, value.agentId, { query, mode });
  const result = await search("What should I eat?");
  assert.deepEqual(
    result.memories.map((note) => note.id),
    [own.id],
  );
  assert.equal(result.mode, "semantic");
  assert.match(
    buildHomeMemorySections(
      value.userId,
      value.agentId,
      "What should I eat?",
      100000,
      result.memories,
    ).home_memory_recall!,
    /lentil/,
  );
  memory.editHomeMemory(value.userId, value.agentId, own.id, {
    expectedRevision: 1,
    content: "Prefer mushroom dishes.",
  });
  const stale = await search("lentil");
  assert.deepEqual(stale.memories, []);
  assert.match(stale.warning!, /refresh/);
  endpoint.respond = () => 503;
  try {
    const fallback = await search("mushroom", "deep");
    assert.equal(fallback.mode, "fast");
    assert.equal(fallback.memories[0]?.id, own.id);
    assert.match(fallback.warning!, /503/);
  } finally {
    endpoint.respond = undefined;
  }
  memory.setHomeMemorySettings(value.userId, value.agentId, { mode: "off" });
  assert.deepEqual((await search("mushroom")).memories, []);
});

test("forgetting a shared note prunes the source agent's index by id and by phrase", async () => {
  const { userId, agentId } = fixture();
  const other = createSession({ userId });
  for (const byQuery of [false, true]) {
    const note = memory.saveHomeMemory(userId, agentId, {
      content: "Lives in Kyoto",
      aboutUser: true,
    });
    await enableIndex(userId, agentId);
    assert.deepEqual(indexedNotes(userId, agentId), [`${note.id}.md`]);
    if (byQuery) await memory.forgetHomeMemoryByQuery(userId, other.agentId, "Kyoto");
    else await memory.forgetHomeMemory(userId, other.agentId, note.id, note.revision);
    assert.deepEqual(indexedNotes(userId, agentId), []);
  }
});

test("automatic recall falls back to keywords when the endpoint misses its deadline", async () => {
  const value = fixture();
  const note = memory.saveHomeMemory(value.userId, value.agentId, {
    content: "Zephyrflux uses SQLite.",
  });
  await enableIndex(value.userId, value.agentId);
  endpoint.respond = () => new Promise(() => {});
  try {
    const recalled = await recallHomeMemories(value.userId, value.agentId, "Zephyrflux database");
    assert.deepEqual(
      recalled.map((item) => item.id),
      [note.id],
    );
  } finally {
    endpoint.respond = undefined;
  }
});

test("long-note keyword recall and memory_search return the matching passage with readable line ranges", async () => {
  const value = fixture();
  const home = ensureHome(value.userId, value.agentId);
  const fact = "The zephyrflux migration target is February 23.";
  const note = memory.saveHomeMemory(value.userId, value.agentId, {
    title: "Migration decisions",
    scope: "Project",
    aliases: ["migration"],
    content:
      "General migration introduction.\n".repeat(200) + fact + "\nBackground detail.\n".repeat(80),
  });
  const query = "zephyrflux migration target";
  const sections = buildHomeMemorySections(value.userId, value.agentId, query, 128000);
  const recalledText = sections.home_memory_recall!;
  assert.ok(recalledText.includes(note.id));
  assert.ok(recalledText.includes(fact));
  assert.ok(recalledText.length <= 700);
  const lineMatch = /lines (\d+)–(\d+)/u.exec(recalledText);
  assert.ok(lineMatch);
  const fromLine = Number(lineMatch[1]);
  const toLine = Number(lineMatch[2]);
  assert.ok(fromLine > 1);
  assert.ok(fromLine <= 201 && toLine >= 201);
  const event = db
    .insert(homeEvents)
    .values({
      id: crypto.randomUUID(),
      sessionId: home.sessionId,
      sourceKey: crypto.randomUUID(),
      kind: "input",
      origin: "web",
      prompt: { text: query },
      status: "done",
      createdAt: Date.now(),
    })
    .returning()
    .get();
  const tools = createHomeMemoryTools(value.userId, value.agentId, home.sessionId, event.id);
  const output = await tools
    .find((tool) => tool.name === "memory_search")!
    .execute({ query }, undefined as never, undefined as never);
  const response = JSON.parse((output.output![0] as { text: string }).text);
  const [passage] = response.memories;
  assert.ok(passage.content.includes(fact));
  assert.ok(passage.content.length <= 1200);
  assert.equal(response.truncated, true);
  const read = await tools
    .find((tool) => tool.name === "memory_read")!
    .execute(
      { id: note.id, fromLine: passage.fromLine, maxLines: passage.toLine - passage.fromLine + 1 },
      undefined as never,
      undefined as never,
    );
  assert.match(JSON.stringify(read), /February 23/);
  assert.equal(memory.readHomeMemory(value.userId, value.agentId, note.id).content, note.content);
  const paragraph = { ...note, content: "General background. ".repeat(300) + fact };
  assert.ok(homeMemoryPassage(paragraph, query, 600).content.includes(fact));
});

test("semantic passage locations survive document headers and select facts without shared query words", async () => {
  const value = fixture();
  const fact = "Pack waterproof walking boots for the trail.";
  const note = memory.saveHomeMemory(value.userId, value.agentId, {
    title: "旅行 🥾",
    scope: "Packing",
    content: "General packing background.\n".repeat(220) + fact + "\nOther details.\n".repeat(50),
  });
  await enableIndex(value.userId, value.agentId);
  const result = await searchHomeMemory(value.userId, value.agentId, {
    query: "rainy",
    mode: "semantic",
  });
  const [hit] = result.memories;
  assert.equal(hit?.content, note.content);
  assert.ok(hit.match && hit.match.start > 0);
  assert.ok(note.content.slice(hit.match.start, hit.match.end).includes(fact));
});

test("an edit while indexing leaves the index dirty, and forgetting removes its entry at once", async () => {
  const value = fixture();
  const save = (content: string) => memory.saveHomeMemory(value.userId, value.agentId, { content });
  const note = save("Original budget."),
    kept = save("Likes lentil soup.");
  const settings = () => memory.readHomeMemorySettings(value.userId, value.agentId);
  endpoint.respond = () => {
    endpoint.respond = undefined;
    memory.editHomeMemory(value.userId, value.agentId, note.id, {
      expectedRevision: 1,
      content: "Updated while indexing.",
    });
    return undefined;
  };
  await enableIndex(value.userId, value.agentId);
  assert.equal(settings().indexDirty, true);
  assert.equal(settings().indexStatus?.state, "ready");
  await refresh(value.userId, value.agentId);
  assert.equal(settings().indexDirty, false);
  assert.equal(settings().indexStatus?.needsEmbedding, 0);
  memory.setHomeMemorySettings(value.userId, value.agentId, { retrieval: { enabled: false } });
  await memory.forgetHomeMemory(value.userId, value.agentId, note.id, 2);
  assert.deepEqual(indexedNotes(value.userId, value.agentId), [`${kept.id}.md`]);
});

test("startup removes the plain-text notes earlier versions kept for the runner", async () => {
  const legacy = join(root, "home-memory", "scope", "notes");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "note.md"), "private");
  const undo = join(root, "home-memory-undo");
  await mkdir(undo);
  await writeFile(join(undo, "a".repeat(64) + ".json"), "private");
  await startHomeMemoryIndexes();
  assert.equal(existsSync(undo), false);
  assert.equal(existsSync(join(root, "home-memory")), false);
  await stopHomeMemoryIndexes();
});

test("Home has one memory tool set with long-note reads and exact edits; Knowledge has no memory tools", async () => {
  const value = fixture();
  const home = ensureHome(value.userId, value.agentId);
  const event = db
    .insert(homeEvents)
    .values({
      id: crypto.randomUUID(),
      sessionId: home.sessionId,
      sourceKey: crypto.randomUUID(),
      kind: "input",
      origin: "web",
      prompt: { text: "Remember this." },
      status: "done",
      createdAt: Date.now(),
    })
    .returning()
    .get();
  const tools = createHomeMemoryTools(value.userId, value.agentId, home.sessionId, event.id);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["memory_search", "memory_read", "memory_save", "memory_edit", "memory_forget"],
  );
  assert.deepEqual(
    createHomeMemoryTools(value.userId, value.agentId, value.sessionId, event.id),
    [],
  );
  await saveKnowledgeSettings(value.userId, value.agentId, { enabled: true });
  assert.deepEqual(
    createKnowledgeTools(value.userId, value.agentId).map((tool) => tool.name),
    ["knowledge_search", "knowledge_read"],
  );
  const note = memory.saveHomeMemory(value.userId, value.agentId, {
    title: "Long note",
    content: Array.from({ length: 200 }, (_, i) => `Line ${i}: ${"long content ".repeat(5)}`).join(
      "\n",
    ),
  });
  assert.ok(note.content.length > 2000);
  const read = tools.find((tool) => tool.name === "memory_read")!;
  const result = await read.execute(
    { id: note.id, fromLine: 150, maxLines: 2 },
    undefined as never,
    undefined as never,
  );
  assert.match(JSON.stringify(result), /Line 149:/);
  assert.doesNotMatch(JSON.stringify(result), /Line 148:/);
  const edit = tools.find((tool) => tool.name === "memory_edit")!;
  await edit.execute(
    {
      id: note.id,
      expectedRevision: 1,
      edits: [{ oldText: "Line 150:", newText: "Corrected line 150:" }],
    },
    undefined as never,
    undefined as never,
  );
  assert.match(
    memory.readHomeMemory(value.userId, value.agentId, note.id).content,
    /Corrected line 150:/,
  );
  await assert.rejects(
    edit.execute(
      { id: note.id, expectedRevision: 1, patch: { title: "Stale edit" } },
      undefined as never,
      undefined as never,
    ),
    /changed/,
  );
});
