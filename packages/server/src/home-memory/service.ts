import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  homeMemoryInputSchema,
  homeMemoryPatchSchema,
  homeMemorySettingsSchema,
  type HomeMemory,
  type HomeMemoryForgettingRule,
  type HomeMemoryInput,
  type HomeMemoryOverview,
  type HomeMemoryPatch,
  type HomeMemoryRevision,
} from "@carmel-agent/shared";
import { db, sqlite } from "../db/index.ts";
import {
  agents,
  environmentSecrets,
  homeMemories,
  homeMemoryCaptures,
  homeMemoryRevisions,
  homeMemorySettings,
} from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { knowledgeEmbeddingModel } from "../knowledge/index-runner.ts";
import { revealSecret } from "../security.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import {
  countMatchedTerms,
  extractLiteralAnchors,
  extractSearchTerms as homeMemoryQueryTerms,
  ftsTermExpression,
  hasCjk,
  matchesLiteralAnchors,
  queryEffectiveLength as memoryQueryEffectiveLength,
  requiredTermMatches,
  sameSearchWord as sameMemoryWord,
} from "../text-search.ts";
import {
  HOME_MEMORY_MAX_BYTES,
  HOME_MEMORY_MAX_LINES,
  homeMemoryNotebookFits,
  homeMemoryNotebookSize,
} from "./notebook.ts";
import { emptyMemoryIndexStatus, purgeHomeMemoryIndex } from "./search.ts";
import { hasHomeMemoryUpkeepUndo } from "./upkeep.ts";

export { hasCjk, homeMemoryQueryTerms, memoryQueryEffectiveLength, sameMemoryWord };

type MemoryRow = typeof homeMemories.$inferSelect;
const owner = (userId: string, agentId: string) =>
  and(eq(homeMemories.userId, userId), eq(homeMemories.agentId, agentId));
const settingsOwner = (userId: string, agentId: string) =>
  and(eq(homeMemorySettings.userId, userId), eq(homeMemorySettings.agentId, agentId));
const patchSettings = (
  userId: string,
  agentId: string,
  patch: Partial<typeof homeMemorySettings.$inferInsert>,
) => db.update(homeMemorySettings).set(patch).where(settingsOwner(userId, agentId)).run();
const noteSearchText = (n: Pick<HomeMemory, "title" | "scope" | "content" | "aliases">) =>
  `${n.title} ${n.scope} ${n.content} ${n.aliases.join(" ")}`;

export const ABOUT_USER_SLOT_PREFIX = "about-user:";
export const isAboutUserSlot = (slot: string) => slot.startsWith(ABOUT_USER_SLOT_PREFIX);
export const formatMemorySlot = (slot: string, aboutUser?: boolean) => {
  const clean = isAboutUserSlot(slot) ? slot.slice(ABOUT_USER_SLOT_PREFIX.length) : slot;
  return aboutUser === true
    ? `${ABOUT_USER_SLOT_PREFIX}${clean}`
    : aboutUser === false
      ? clean
      : slot;
};
export const memoryIdentity = (text: string) =>
  text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
export const factIdentity = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+\-./#]+/gu, " ")
    .replace(/(^|\s)-(?![\p{N}])/gu, "$1")
    .replace(/[./]+(?=\s|$)/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const ALWAYS_CORE =
  /\b(?:allerg\w*|anaphyla\w*|intoleran\w*|vegetarian|vegan|halal|kosher|gluten|lactose|diet\w*|diabet\w*|asthma\w*|epilep\w*|pregnan\w*|medicat\w*|medicine|medical|disabilit\w*|wheelchair|blind|deaf|health)\b|(?:过敏|素食|忌口|糖尿病|哮喘|医疗|健康)/iu;
export const alwaysCoreMemory = (content: string, scope = "") =>
  ALWAYS_CORE.test(`${scope} ${content}`);

export function passageMatches(text: string, passage: string) {
  const normText = memoryIdentity(text),
    normPassage = memoryIdentity(passage);
  if (!normPassage) return false;
  if (hasCjk(normPassage)) return normText.includes(normPassage);
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${normPassage.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}])`,
    "u",
  ).test(normText);
}

export const memoryTokens = (
  m: Pick<HomeMemory, "content" | "scope"> & Partial<Pick<HomeMemory, "id" | "revision">>,
) =>
  estimateTextTokens(
    JSON.stringify({ id: m.id, revision: m.revision, scope: m.scope, content: m.content }),
  );

const hashNorm = (text: string) => createHash("sha256").update(memoryIdentity(text)).digest("hex");
const emptyScopeHash = hashNorm("");
const forgetIgnored = new Set(["users", "prefer", "prefers", "like", "likes"]);

function homeMemoryForgettingRule(fact: {
  content: string;
  scope: string;
  slot?: string;
}): HomeMemoryForgettingRule {
  const terms: string[] = [];
  for (const term of homeMemoryQueryTerms(fact.content)) {
    if (forgetIgnored.has(term)) continue;
    const stemmed =
      !hasCjk(term) && term.length > 4 && term.endsWith("s") && !term.endsWith("ss")
        ? term.slice(0, -1)
        : term;
    if (!terms.includes(stemmed)) terms.push(stemmed);
  }
  return {
    contentHash: hashNorm(fact.content),
    slotHash: fact.slot ? hashNorm(fact.slot) : null,
    scopeHash: hashNorm(fact.scope),
    terms: terms.map(hashNorm),
  };
}

function matchesForgottenMemory(rule: HomeMemoryForgettingRule, fact: HomeMemoryForgettingRule) {
  if (rule.contentHash === fact.contentHash || (rule.slotHash && rule.slotHash === fact.slotHash))
    return true;
  if (!rule.terms.length || !fact.terms.length) return false;
  const set = new Set(rule.terms);
  const overlap = fact.terms.filter((t) => set.has(t)).length;
  const min = Math.min(
    rule.terms.length,
    rule.scopeHash === fact.scopeHash || rule.scopeHash === emptyScopeHash ? 2 : 3,
  );
  return (
    overlap >= min && overlap >= Math.ceil(Math.min(rule.terms.length, fact.terms.length) * 0.8)
  );
}

export function readHomeMemorySettings(userId: string, agentId: string) {
  if (!readVisibleAgent(userId, agentId)) throw new HttpError("Agent not found.", 404);
  db.insert(homeMemorySettings)
    .values({ userId, agentId, mode: "automatic" })
    .onConflictDoNothing()
    .run();
  return db.select().from(homeMemorySettings).where(settingsOwner(userId, agentId)).get()!;
}

export const isHomeMemoryForgotten = (
  userId: string,
  agentId: string,
  fact: { content: string; scope: string; slot?: string },
) => {
  const fp = homeMemoryForgettingRule(fact);
  return readHomeMemorySettings(userId, agentId).forgotten.some((rule) =>
    matchesForgottenMemory(rule, fp),
  );
};

function allowHomeMemoryAgain(
  userId: string,
  agentId: string,
  fact: { content: string; scope: string; slot?: string },
) {
  const settings = readHomeMemorySettings(userId, agentId);
  const fp = homeMemoryForgettingRule(fact);
  const forgotten = settings.forgotten.filter((rule) => !matchesForgottenMemory(rule, fp));
  if (forgotten.length !== settings.forgotten.length) patchSettings(userId, agentId, { forgotten });
}

export const invalidateHomeCapture = (userId: string, agentId: string) =>
  db
    .update(homeMemorySettings)
    .set({ generation: sql`${homeMemorySettings.generation} + 1` })
    .where(settingsOwner(userId, agentId))
    .run();

export function setHomeMemorySettings(userId: string, agentId: string, input: unknown) {
  const value = homeMemorySettingsSchema.parse(input);
  const previous = readHomeMemorySettings(userId, agentId);
  const mode = value.mode ?? previous.mode,
    retrieval = value.retrieval ?? previous.retrieval;
  const modeChanged = previous.mode !== mode,
    retrievalChanged = JSON.stringify(retrieval) !== JSON.stringify(previous.retrieval);
  if (!modeChanged && !retrievalChanged) return previous;
  patchSettings(userId, agentId, {
    mode,
    retrieval,
    ...(modeChanged ? { learnAfter: now(), generation: previous.generation + 1, error: null } : {}),
    ...(retrievalChanged ? { indexStatus: null, indexDirty: true } : {}),
  });
  return readHomeMemorySettings(userId, agentId);
}

export function rejectHomeMemorySecrets(agentId: string, text: string) {
  const known = db
    .select({ value: environmentSecrets.value })
    .from(environmentSecrets)
    .innerJoin(agents, eq(agents.environmentId, environmentSecrets.environmentId))
    .where(eq(agents.id, agentId))
    .all();
  if (
    /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_)[\w-]{16,}|\b(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/iu.test(
      text,
    ) ||
    known.some(({ value }) => {
      const s = revealSecret(value);
      return Boolean(s && s.length >= 4 && text.includes(s));
    })
  )
    throw new HttpError("Store credentials in Secrets, not Home memory.", 400);
}

export function serializeHomeMemory(row: MemoryRow): HomeMemory {
  const { userId: _u, agentId: _a, slot, ...memory } = row;
  return isAboutUserSlot(slot) ? { ...memory, aboutUser: true } : memory;
}

const queryOtherSharedAboutUser = (userId: string, agentId: string) =>
  db
    .select()
    .from(homeMemories)
    .where(
      and(
        eq(homeMemories.userId, userId),
        sql`${homeMemories.agentId} != ${agentId}`,
        sql`${homeMemories.slot} LIKE 'about-user:%'`,
        sql`(${homeMemories.expiresAt} IS NULL OR ${homeMemories.expiresAt} > ${now()})`,
      ),
    )
    .orderBy(desc(homeMemories.updatedAt), homeMemories.id)
    .all();

export function sharedAboutUserMemories(userId: string, agentId: string): HomeMemory[] {
  readHomeMemorySettings(userId, agentId);
  const own = activeHomeMemories(userId, agentId);
  const seenFacts = new Set(own.map((n) => factIdentity(n.content)).filter(Boolean));
  const seenSlots = new Set(
    own
      .map((n) => (isAboutUserSlot(n.slot) ? n.slot.slice(ABOUT_USER_SLOT_PREFIX.length) : n.slot))
      .filter(Boolean),
  );
  const shared: HomeMemory[] = [];
  for (const row of queryOtherSharedAboutUser(userId, agentId)) {
    if (
      !readVisibleAgent(userId, row.agentId) ||
      readHomeMemorySettings(userId, row.agentId).mode === "off" ||
      isHomeMemoryForgotten(userId, agentId, row)
    )
      continue;
    const identity = factIdentity(row.content),
      slotKey = row.slot.slice(ABOUT_USER_SLOT_PREFIX.length);
    if (!identity || seenFacts.has(identity) || (slotKey && seenSlots.has(slotKey))) continue;
    seenFacts.add(identity);
    if (slotKey) seenSlots.add(slotKey);
    shared.push(serializeHomeMemory(row));
  }
  return shared;
}

function requireMemory(userId: string, agentId: string, memoryId: string) {
  readHomeMemorySettings(userId, agentId);
  const row = db
    .select()
    .from(homeMemories)
    .where(and(owner(userId, agentId), eq(homeMemories.id, memoryId)))
    .get();
  if (!row) throw new HttpError("Memory not found.", 404);
  return row;
}

export const readHomeMemory = (userId: string, agentId: string, memoryId: string) =>
  serializeHomeMemory(requireMemory(userId, agentId, memoryId));

export function activeHomeMemories(userId: string, agentId: string) {
  readHomeMemorySettings(userId, agentId);
  return db
    .select()
    .from(homeMemories)
    .where(
      and(
        owner(userId, agentId),
        sql`(${homeMemories.expiresAt} IS NULL OR ${homeMemories.expiresAt} > ${now()})`,
      ),
    )
    .orderBy(desc(homeMemories.pinned), desc(homeMemories.updatedAt), homeMemories.id)
    .all();
}

export const coreHomeMemories = (userId: string, agentId: string) =>
  activeHomeMemories(userId, agentId)
    .filter((n) => n.pinned || n.placement === "core")
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    );

function availablePlacement(
  userId: string,
  agentId: string,
  value: Pick<HomeMemory, "id" | "revision" | "content" | "scope" | "placement" | "expiresAt">,
  automatic: boolean,
) {
  if (value.placement !== "core" || (value.expiresAt !== null && value.expiresAt <= now()))
    return value.placement;
  const existing = coreHomeMemories(userId, agentId).filter((n) => n.id !== value.id);
  if (homeMemoryNotebookFits([...existing, value])) return "core";
  if (automatic) return "topic";
  if (homeMemoryNotebookFits([...existing.filter((n) => n.pinned), value])) return "core";
  throw new HttpError(
    "Core memory is limited to 200 lines / 24,000 bytes. Shorten a note or move a core note to topics first.",
    400,
  );
}

function commitMemoryUpdate(
  memoryId: string,
  row: MemoryRow,
  patch: Partial<typeof homeMemories.$inferInsert>,
) {
  const updated = db
    .update(homeMemories)
    .set({ ...patch, revision: row.revision + 1, updatedAt: now() })
    .where(eq(homeMemories.id, memoryId))
    .returning()
    .get()!;
  saveRevision(updated);
  return updated;
}

function reserveCoreContext(userId: string, agentId: string, preferredId?: string) {
  const rank = { preference: 0, fact: 1, decision: 2 };
  const notes = coreHomeMemories(userId, agentId).sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Number(b.id === preferredId) - Number(a.id === preferredId) ||
      Number(alwaysCoreMemory(b.content, b.scope)) - Number(alwaysCoreMemory(a.content, a.scope)) ||
      Number(a.origin === "automatic") - Number(b.origin === "automatic") ||
      rank[a.kind] - rank[b.kind] ||
      b.updatedAt - a.updatedAt ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
  const kept: typeof notes = [];
  for (const note of notes) {
    if (homeMemoryNotebookFits([...kept, note])) kept.push(note);
    else commitMemoryUpdate(note.id, note, { placement: "topic" });
  }
}

export function searchHomeMemories(
  userId: string,
  agentId: string,
  query: string,
  limit = 20,
): HomeMemory[] {
  readHomeMemorySettings(userId, agentId);
  const terms = homeMemoryQueryTerms(query);
  if (!terms.length) return [];
  const bound = Math.min(20, Math.max(1, limit)),
    minMatches = requiredTermMatches(terms);
  const nonCjkTerms = terms.filter((t) => !hasCjk(t));
  const ftsIds: string[] = [];
  if (nonCjkTerms.length) {
    try {
      const rows = sqlite
        .prepare(
          "SELECT m.id FROM home_memory_search f JOIN home_memories m ON m.id = f.memory_id WHERE home_memory_search MATCH ? AND m.user_id = ? AND m.agent_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY rank, m.id LIMIT ?",
        )
        .all(
          nonCjkTerms.map(ftsTermExpression).join(" OR "),
          userId,
          agentId,
          now(),
          bound * 2,
        ) as Array<{ id: string }>;
      for (const r of rows) ftsIds.push(r.id);
    } catch {}
  }
  const ftsRank = new Map(ftsIds.map((mid, i) => [mid, i]));
  const anchors = extractLiteralAnchors(query);
  return activeHomeMemories(userId, agentId)
    .map(serializeHomeMemory)
    .filter((n) => !anchors.length || matchesLiteralAnchors(noteSearchText(n), anchors))
    .map((note) => ({
      note,
      matched: countMatchedTerms(noteSearchText(note), terms, false),
      rank: ftsRank.get(note.id) ?? 9999,
    }))
    .filter(({ matched }) => matched >= minMatches)
    .sort(
      (a, b) =>
        b.matched - a.matched ||
        a.rank - b.rank ||
        b.note.updatedAt - a.note.updatedAt ||
        a.note.id.localeCompare(b.note.id),
    )
    .slice(0, bound)
    .map(({ note }) => note);
}

export function readHomeMemoryOverview(
  userId: string,
  agentId: string,
  query = "",
  offset = 0,
): HomeMemoryOverview {
  const settings = readHomeMemorySettings(userId, agentId);
  const rows = db
    .select()
    .from(homeMemories)
    .where(owner(userId, agentId))
    .all()
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.placement === "core") - Number(a.placement === "core") ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  const core = coreHomeMemories(userId, agentId),
    coreSize = homeMemoryNotebookSize(core);
  const normQuery = memoryIdentity(query),
    terms = normQuery ? homeMemoryQueryTerms(query) : [],
    minMatches = terms.length ? requiredTermMatches(terms) : 0;
  const matches = !normQuery
    ? rows
    : rows.filter(
        (r) =>
          memoryIdentity(noteSearchText(r)).includes(normQuery) ||
          (terms.length > 0 && countMatchedTerms(noteSearchText(r), terms, false) >= minMatches),
      );
  return {
    mode: settings.mode,
    retrieval: settings.retrieval,
    indexStatus: settings.retrieval.enabled
      ? (settings.indexStatus ?? emptyMemoryIndexStatus)
      : { ...emptyMemoryIndexStatus, state: "disabled" },
    embeddingModel: knowledgeEmbeddingModel(),
    memories: matches.slice(offset, offset + 50).map(serializeHomeMemory),
    sharedMemories: sharedAboutUserMemories(userId, agentId),
    total: matches.length,
    coreIds: core.map((n) => n.id),
    coreLines: coreSize.lines,
    coreBytes: coreSize.bytes,
    coreMaxLines: HOME_MEMORY_MAX_LINES,
    coreMaxBytes: HOME_MEMORY_MAX_BYTES,
    lastCaptureAt: settings.lastCaptureAt,
    lastCapture: settings.lastCapture ?? null,
    lastTidy: settings.lastCapture?.lastTidy ?? null,
    lastDream: settings.lastCapture?.lastDream ?? null,
    canUndoUpkeep: hasHomeMemoryUpkeepUndo(userId, agentId),
    error: settings.error,
  };
}

export function saveRevision(row: MemoryRow) {
  const snapshot: HomeMemoryRevision = {
    revision: row.revision,
    content: row.content,
    title: row.title,
    scope: row.scope,
    kind: row.kind,
    placement: row.placement,
    aliases: row.aliases,
    expiresAt: row.expiresAt,
    createdAt: row.updatedAt,
  };
  db.insert(homeMemoryRevisions)
    .values({ memoryId: row.id, revision: row.revision, snapshot })
    .run();
  db.delete(homeMemoryRevisions)
    .where(
      and(
        eq(homeMemoryRevisions.memoryId, row.id),
        sql`${homeMemoryRevisions.revision} <= ${row.revision - 20}`,
      ),
    )
    .run();
}

export function saveHomeMemory(
  userId: string,
  agentId: string,
  input: HomeMemoryInput,
  source?: {
    origin: "explicit" | "automatic";
    eventId: string;
    entryId: string | null;
    quote: string;
    slot?: string;
  },
) {
  const { aboutUser, ...value } = homeMemoryInputSchema.parse(input);
  const desiredPlacement = input.placement ?? (aboutUser ? "core" : value.placement);
  const slot = formatMemorySlot(
    source?.slot ?? (aboutUser ? factIdentity(value.scope || value.content).slice(0, 80) : ""),
    aboutUser,
  );
  readHomeMemorySettings(userId, agentId);
  rejectHomeMemorySecrets(agentId, `${noteSearchText(value)}\n${source?.quote ?? ""}`);
  const existing = activeHomeMemories(userId, agentId).find(
    (r) =>
      memoryIdentity(r.content) === memoryIdentity(value.content) &&
      memoryIdentity(r.scope) === memoryIdentity(value.scope),
  );
  if (existing) {
    if (
      source?.origin !== "automatic" &&
      (existing.origin === "automatic" ||
        (input.placement !== undefined && existing.placement !== desiredPlacement) ||
        (aboutUser !== undefined && isAboutUserSlot(existing.slot) !== aboutUser))
    )
      return editHomeMemory(userId, agentId, existing.id, {
        expectedRevision: existing.revision,
        content: value.content,
        title: input.title ?? existing.title,
        scope: value.scope,
        kind: value.kind,
        placement: input.placement ?? (aboutUser ? "core" : existing.placement),
        aliases: input.aliases ?? existing.aliases,
        expiresAt: value.expiresAt,
        ...(aboutUser !== undefined ? { aboutUser } : {}),
      });
    if (source?.origin !== "automatic") allowHomeMemoryAgain(userId, agentId, existing);
    return serializeHomeMemory(existing);
  }
  return db.transaction(() => {
    const stamp = now(),
      memoryId = id("memory"),
      automatic = source?.origin === "automatic";
    const placement = availablePlacement(
      userId,
      agentId,
      { ...value, placement: desiredPlacement, id: memoryId, revision: 1 },
      automatic,
    );
    const row = db
      .insert(homeMemories)
      .values({
        id: memoryId,
        userId,
        agentId,
        ...value,
        placement,
        origin: source?.origin ?? "manual",
        contributorId: userId,
        slot,
        sourceEventId: source?.eventId || null,
        sourceEntryId: source?.entryId || null,
        sourceQuote: source?.quote.slice(0, 2000) ?? null,
        createdAt: stamp,
        updatedAt: stamp,
      })
      .returning()
      .get();
    saveRevision(row);
    if (!automatic && placement === "core") reserveCoreContext(userId, agentId, memoryId);
    if (!automatic) allowHomeMemoryAgain(userId, agentId, row);
    return serializeHomeMemory(
      db.select().from(homeMemories).where(eq(homeMemories.id, memoryId)).get()!,
    );
  });
}

export function editHomeMemory(
  userId: string,
  agentId: string,
  memoryId: string,
  input: HomeMemoryPatch,
) {
  const { expectedRevision, aboutUser, ...patch } = homeMemoryPatchSchema.parse(input);
  const row = requireMemory(userId, agentId, memoryId);
  if (expectedRevision !== row.revision)
    throw new HttpError("This memory changed. Reload it before saving.", 409);
  const value = { ...row, ...patch };
  rejectHomeMemorySecrets(agentId, noteSearchText(value));
  if (value.pinned && (value.expiresAt === null || value.expiresAt > now())) {
    const pinned = activeHomeMemories(userId, agentId).filter((n) => n.pinned && n.id !== memoryId);
    if (!homeMemoryNotebookFits([...pinned, { ...value, revision: row.revision + 1 }]))
      throw new HttpError(
        "Pinned memory is limited to 200 lines / 24,000 bytes. Unpin or shorten a note first.",
        400,
      );
  }
  if (!value.pinned)
    availablePlacement(userId, agentId, { ...value, revision: row.revision + 1 }, false);
  return db.transaction(() => {
    const contentChanged =
      patch.content !== undefined ||
      patch.title !== undefined ||
      patch.scope !== undefined ||
      patch.kind !== undefined;
    const anyChanged =
      contentChanged ||
      patch.placement !== undefined ||
      patch.pinned !== undefined ||
      patch.aliases !== undefined ||
      patch.expiresAt !== undefined ||
      aboutUser !== undefined;
    const slot =
      aboutUser !== undefined
        ? formatMemorySlot(
            row.slot || factIdentity(value.scope || value.content).slice(0, 80),
            aboutUser,
          )
        : row.slot;
    const updated = commitMemoryUpdate(memoryId, row, {
      ...patch,
      slot,
      ...(anyChanged ? { origin: "manual" as const } : {}),
      ...(contentChanged ? { sourceEventId: null, sourceEntryId: null, sourceQuote: null } : {}),
    });
    if (patch.content !== undefined) allowHomeMemoryAgain(userId, agentId, updated);
    if (updated.pinned || updated.placement === "core")
      reserveCoreContext(userId, agentId, updated.id);
    invalidateHomeCapture(userId, agentId);
    return serializeHomeMemory(
      db.select().from(homeMemories).where(eq(homeMemories.id, memoryId)).get()!,
    );
  });
}

function appendForgettingRules(
  userId: string,
  targetAgentId: string,
  newRules: readonly HomeMemoryForgettingRule[],
) {
  if (!newRules.length) return;
  const rules = new Map(
    readHomeMemorySettings(userId, targetAgentId).forgotten.map((r) => [r.contentHash, r]),
  );
  for (const r of newRules) rules.set(r.contentHash, r);
  patchSettings(userId, targetAgentId, { forgotten: [...rules.values()] });
}

async function commitForgetNotes(opts: {
  userId: string;
  agentId: string;
  settings: ReturnType<typeof readHomeMemorySettings>;
  notes: readonly MemoryRow[];
  deleteAll?: boolean;
  extraRule?: HomeMemoryForgettingRule;
  preventLearning: boolean;
  purgeIndex: boolean;
}) {
  const { userId, agentId, settings, notes, deleteAll, extraRule, preventLearning, purgeIndex } =
    opts;
  db.transaction(() => {
    if (preventLearning) {
      const byAgent = new Map<string, HomeMemoryForgettingRule[]>([
        [agentId, notes.map(homeMemoryForgettingRule)],
      ]);
      for (const n of notes)
        if (n.agentId !== agentId)
          (byAgent.get(n.agentId) ?? (byAgent.set(n.agentId, []), byAgent.get(n.agentId)!)).push(
            homeMemoryForgettingRule(n),
          );
      for (const [aid, list] of byAgent) {
        if (extraRule) list.push(extraRule);
        appendForgettingRules(userId, aid, list);
      }
    }
    if (deleteAll) db.delete(homeMemories).where(owner(userId, agentId)).run();
    else if (notes.length)
      db.delete(homeMemories)
        .where(
          and(
            eq(homeMemories.userId, userId),
            inArray(
              homeMemories.id,
              notes.map((n) => n.id),
            ),
          ),
        )
        .run();
    invalidateHomeCapture(userId, agentId);
  });
  if (purgeIndex && (settings.retrieval.enabled || settings.indexStatus))
    await purgeHomeMemoryIndex(userId, agentId);
}

export async function forgetHomeMemory(
  userId: string,
  agentId: string,
  memoryId?: string,
  expectedRevision?: number,
  preventLearning = true,
) {
  const settings = readHomeMemorySettings(userId, agentId);
  let targetNote: MemoryRow | undefined;
  if (memoryId) {
    targetNote = db
      .select()
      .from(homeMemories)
      .where(and(eq(homeMemories.userId, userId), eq(homeMemories.id, memoryId)))
      .get();
    if (!targetNote || (targetNote.agentId !== agentId && !isAboutUserSlot(targetNote.slot)))
      throw new HttpError("Memory not found.", 404);
    if (expectedRevision !== undefined && targetNote.revision !== expectedRevision)
      throw new HttpError("This memory changed. Review it before forgetting.", 409);
  }
  const notes = targetNote
    ? [targetNote]
    : db.select().from(homeMemories).where(owner(userId, agentId)).all();
  const sharedIds = new Set(
    notes
      .filter((n) => isAboutUserSlot(n.slot))
      .map((n) => factIdentity(n.content))
      .filter(Boolean),
  );
  if (sharedIds.size)
    for (const r of db
      .select()
      .from(homeMemories)
      .where(and(eq(homeMemories.userId, userId), sql`${homeMemories.slot} LIKE 'about-user:%'`))
      .all())
      if (sharedIds.has(factIdentity(r.content)) && !notes.some((i) => i.id === r.id))
        notes.push(r);
  await commitForgetNotes({
    userId,
    agentId,
    settings,
    notes,
    deleteAll: !memoryId,
    preventLearning,
    purgeIndex: true,
  });
}

export async function forgetHomeMemoryByQuery(
  userId: string,
  agentId: string,
  query: string,
  preventLearning = true,
) {
  const settings = readHomeMemorySettings(userId, agentId),
    trimmed = query.trim();
  if (!trimmed) throw new HttpError("Provide a phrase or keywords to forget.", 400);
  const active = activeHomeMemories(userId, agentId);
  const phraseMatches = active.filter((n) => passageMatches(noteSearchText(n), trimmed));
  const matchedIds = new Set(
    (phraseMatches.length ? phraseMatches : searchHomeMemories(userId, agentId, trimmed, 50)).map(
      (n) => n.id,
    ),
  );
  const matched = active.filter((n) => matchedIds.has(n.id));
  const allMatched = [
    ...matched,
    ...queryOtherSharedAboutUser(userId, agentId).filter((n) =>
      passageMatches(noteSearchText(n), trimmed),
    ),
  ];
  const queryRule = homeMemoryForgettingRule({ content: trimmed, scope: "" });
  await commitForgetNotes({
    userId,
    agentId,
    settings,
    notes: allMatched,
    extraRule: queryRule.terms.length ? queryRule : undefined,
    preventLearning,
    purgeIndex: matched.length > 0,
  });
  return allMatched.length;
}

export function homeMemoryHistory(userId: string, agentId: string, memoryId: string) {
  requireMemory(userId, agentId, memoryId);
  return db
    .select()
    .from(homeMemoryRevisions)
    .where(eq(homeMemoryRevisions.memoryId, memoryId))
    .orderBy(desc(homeMemoryRevisions.revision))
    .limit(20)
    .all()
    .map((r) => r.snapshot);
}

export function restoreHomeMemory(
  userId: string,
  agentId: string,
  memoryId: string,
  revision: number,
  expectedRevision: number,
) {
  const prev = homeMemoryHistory(userId, agentId, memoryId).find((r) => r.revision === revision);
  if (!prev) throw new HttpError("Revision not found.", 404);
  return editHomeMemory(userId, agentId, memoryId, {
    expectedRevision,
    content: prev.content,
    title: prev.title ?? "",
    scope: prev.scope,
    kind: prev.kind,
    placement: prev.placement ?? "topic",
    aliases: prev.aliases ?? [],
    expiresAt: prev.expiresAt,
  });
}

export function invalidateHomeMemorySources(sessionId: string, entryIds: string[]) {
  const rows = sqlite
    .prepare("SELECT user_id AS userId, agent_id AS agentId FROM agent_homes WHERE session_id = ?")
    .get(sessionId) as { userId: string; agentId: string } | undefined;
  if (!rows || !entryIds.length) return;
  db.transaction(() => {
    db.delete(homeMemories)
      .where(
        and(
          owner(rows.userId, rows.agentId),
          eq(homeMemories.origin, "automatic"),
          inArray(homeMemories.sourceEntryId, entryIds),
        ),
      )
      .run();
    db.update(homeMemoryCaptures)
      .set({ status: "skipped" })
      .where(inArray(homeMemoryCaptures.entryId, entryIds))
      .run();
  });
}

function updateAutomaticRow(
  userId: string,
  agentId: string,
  memoryId: string,
  expectedRevision: number,
  requireAutomaticOrigin: boolean,
  buildPatch: (row: MemoryRow) => Partial<typeof homeMemories.$inferInsert> | undefined,
) {
  const row = requireMemory(userId, agentId, memoryId);
  if (
    (requireAutomaticOrigin ? row.origin !== "automatic" : row.origin === "manual") ||
    row.pinned ||
    row.revision !== expectedRevision
  )
    return undefined;
  const patch = buildPatch(row);
  return patch ? serializeHomeMemory(commitMemoryUpdate(memoryId, row, patch)) : undefined;
}

export const updateAutomaticHomeMemory = (
  userId: string,
  agentId: string,
  memoryId: string,
  expectedRevision: number,
  input: HomeMemoryInput,
  source: { eventId: string | null; entryId: string | null; quote: string; slot: string },
) =>
  updateAutomaticRow(userId, agentId, memoryId, expectedRevision, false, (row) => {
    const { aboutUser, ...value } = homeMemoryInputSchema.parse(input);
    const placement = availablePlacement(
      userId,
      agentId,
      { ...value, id: memoryId, revision: row.revision + 1 },
      true,
    );
    rejectHomeMemorySecrets(
      agentId,
      `${value.content}\n${value.scope}\n${value.aliases.join(" ")}\n${source.quote}`,
    );
    return {
      ...value,
      placement,
      origin: "automatic" as const,
      sourceEventId: source.eventId || null,
      sourceEntryId: source.entryId || null,
      sourceQuote: source.quote,
      slot: formatMemorySlot(
        source.slot,
        aboutUser ?? (isAboutUserSlot(row.slot) ? true : undefined),
      ),
    };
  });

export const placeAutomaticHomeMemory = (
  userId: string,
  agentId: string,
  memoryId: string,
  expectedRevision: number,
  placement: HomeMemory["placement"],
  metadata: { scope?: string; aliases?: string[] } = {},
) =>
  updateAutomaticRow(userId, agentId, memoryId, expectedRevision, true, (row) => {
    const next = availablePlacement(
      userId,
      agentId,
      { ...row, scope: metadata.scope ?? row.scope, revision: row.revision + 1, placement },
      true,
    );
    if (
      next === row.placement &&
      (metadata.scope === undefined || metadata.scope === row.scope) &&
      (metadata.aliases === undefined ||
        JSON.stringify(metadata.aliases) === JSON.stringify(row.aliases))
    )
      return undefined;
    rejectHomeMemorySecrets(
      agentId,
      `${metadata.scope ?? row.scope}\n${(metadata.aliases ?? row.aliases).join(" ")}`,
    );
    return { ...metadata, placement: next };
  });
