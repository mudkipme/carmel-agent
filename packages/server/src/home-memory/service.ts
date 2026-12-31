import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  homeMemoryInputSchema,
  homeMemoryPatchSchema,
  homeMemorySettingsSchema,
  type HomeMemory,
  type HomeMemoryForgettingRule,
  type HomeMemoryInput,
  type HomeMemoryOverview,
  type HomeMemoryPatch,
} from "@carmel-agent/shared";
import { db, sqlite } from "../db/index.ts";
import {
  agentHomes,
  agents,
  environmentSecrets,
  homeEvents,
  homeMemories,
  homeMemoryCaptures,
  homeMemoryRevisions,
  homeMemorySettings,
} from "../db/schema.ts";
import { id, now } from "../db/seed.ts";
import { HttpError } from "../errors.ts";
import { embeddingModel } from "../knowledge/embeddings.ts";
import { revealSecret } from "../security.ts";
import { readVisibleAgent } from "../services/agent-access.ts";
import {
  byId,
  deleteRows,
  findAll,
  findOne,
  insertRow,
  updateRows,
} from "../services/db-helpers.ts";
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
import { resolveSources, sourcePreview, suppressSources, eraseSources } from "./sources.ts";
import { sha256 } from "./llm.ts";
import {
  HOME_MEMORY_MAX_BYTES,
  HOME_MEMORY_MAX_LINES,
  homeMemoryNotebookFits,
  homeMemoryNotebookSize,
  packCoreNotes,
} from "./notebook.ts";
import { emptyMemoryIndexStatus, pruneHomeMemoryIndex } from "./search.ts";
import { clearHomeMemoryUpkeepUndo, hasHomeMemoryUpkeepUndo } from "./upkeep.ts";

export { hasCjk, homeMemoryQueryTerms, memoryQueryEffectiveLength, sameMemoryWord };

type MemoryRow = typeof homeMemories.$inferSelect;
export const homeMemoryOwner = (userId: string, agentId: string) =>
  and(eq(homeMemories.userId, userId), eq(homeMemories.agentId, agentId));
const settingsOwner = (userId: string, agentId: string) =>
  and(eq(homeMemorySettings.userId, userId), eq(homeMemorySettings.agentId, agentId));
export const patchHomeMemorySettings = (
  userId: string,
  agentId: string,
  patch: Parameters<typeof updateRows<typeof homeMemorySettings>>[1],
) => updateRows(homeMemorySettings, patch, settingsOwner(userId, agentId));
export const noteSearchText = (n: Pick<HomeMemory, "title" | "scope" | "content" | "aliases">) =>
  `${n.title} ${n.scope} ${n.content} ${n.aliases.join(" ")}`;
export const mergeAliases = (...lists: (readonly string[])[]) =>
  [...new Set(lists.flat())].slice(0, 12);
export const deleteMemoriesById = (ids: string[]) => {
  if (ids.length) deleteRows(homeMemories, inArray(homeMemories.id, ids));
};
const notExpired = () =>
  sql`(${homeMemories.expiresAt} IS NULL OR ${homeMemories.expiresAt} > ${now()})`;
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

const hashNorm = (text: string) => sha256(memoryIdentity(text));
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
  const existing = findOne(homeMemorySettings, settingsOwner(userId, agentId));
  if (existing) return existing;
  insertRow(
    homeMemorySettings,
    { userId, agentId, mode: "automatic", retrieval: { enabled: false } },
    true,
  );
  return findOne(homeMemorySettings, settingsOwner(userId, agentId))!;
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
  if (forgotten.length !== settings.forgotten.length)
    patchHomeMemorySettings(userId, agentId, { forgotten });
}

export const invalidateHomeCapture = (userId: string, agentId: string) =>
  patchHomeMemorySettings(userId, agentId, {
    generation: sql`${homeMemorySettings.generation} + 1`,
  });

export function setHomeMemorySettings(userId: string, agentId: string, input: unknown) {
  const value = homeMemorySettingsSchema.parse(input);
  const previous = readHomeMemorySettings(userId, agentId);
  const mode = value.mode ?? previous.mode,
    retrieval = value.retrieval ?? previous.retrieval;
  const modeChanged = previous.mode !== mode,
    retrievalChanged = JSON.stringify(retrieval) !== JSON.stringify(previous.retrieval);
  const crossSessionChanged =
    value.crossSessionLearning !== undefined &&
    value.crossSessionLearning !== (previous.crossSessionLearnAfter !== null);
  if (!modeChanged && !retrievalChanged && !crossSessionChanged) return previous;
  patchHomeMemorySettings(userId, agentId, {
    mode,
    retrieval,
    ...(crossSessionChanged
      ? {
          crossSessionLearnAfter: value.crossSessionLearning ? now() : null,
          lastCapture: previous.lastCapture
            ? { ...previous.lastCapture, lastDream: null, dreamedTo: null }
            : null,
        }
      : {}),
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
  const { userId: _u, agentId: _a, slot: _s, aboutUser, sources, ...memory } = row;
  return {
    ...memory,
    ...(aboutUser ? { aboutUser } : {}),
    ...(sources.length || row.sourceEventId ? { hasSources: true } : {}),
  };
}

const queryOtherSharedAboutUser = (userId: string, agentId: string) =>
  db
    .select({ note: homeMemories })
    .from(homeMemories)
    .innerJoin(agents, eq(agents.id, homeMemories.agentId))
    .innerJoin(
      homeMemorySettings,
      and(
        eq(homeMemorySettings.agentId, homeMemories.agentId),
        eq(homeMemorySettings.userId, homeMemories.userId),
      ),
    )
    .where(
      and(
        eq(homeMemories.userId, userId),
        ne(homeMemories.agentId, agentId),
        eq(homeMemories.aboutUser, true),
        ne(homeMemorySettings.mode, "off"),
        or(eq(agents.ownerUserId, userId), eq(agents.shared, true)),
        notExpired(),
      ),
    )
    .orderBy(desc(homeMemories.updatedAt), homeMemories.id)
    .all()
    .map(({ note }) => note);

export function sharedAboutUserMemories(
  userId: string,
  agentId: string,
  own: MemoryRow[],
  forgotten: HomeMemoryForgettingRule[],
): HomeMemory[] {
  const seenFacts = new Set(own.map((n) => factIdentity(n.content)).filter(Boolean));
  const seenSlots = new Set(own.map((n) => n.slot).filter(Boolean));
  const shared: HomeMemory[] = [];
  for (const row of queryOtherSharedAboutUser(userId, agentId)) {
    if (forgotten.length) {
      const fingerprint = homeMemoryForgettingRule(row);
      if (forgotten.some((rule) => matchesForgottenMemory(rule, fingerprint))) continue;
    }
    const identity = factIdentity(row.content),
      slotKey = row.slot;
    if (!identity || seenFacts.has(identity) || (slotKey && seenSlots.has(slotKey))) continue;
    seenFacts.add(identity);
    if (slotKey) seenSlots.add(slotKey);
    shared.push(serializeHomeMemory(row));
  }
  return shared;
}

function requireMemory(userId: string, agentId: string, memoryId: string) {
  readHomeMemorySettings(userId, agentId);
  const row = findOne(
    homeMemories,
    and(homeMemoryOwner(userId, agentId), eq(homeMemories.id, memoryId)),
  );
  if (!row) throw new HttpError("Memory not found.", 404);
  return row;
}

export function readHomeMemory(userId: string, agentId: string, memoryId: string) {
  const note = requireMemory(userId, agentId, memoryId);
  if (note.expiresAt !== null && note.expiresAt <= now())
    throw new HttpError("Memory not found.", 404);
  return serializeHomeMemory(note);
}

export function activeHomeMemories(userId: string, agentId: string) {
  readHomeMemorySettings(userId, agentId);
  return findAll(
    homeMemories,
    and(homeMemoryOwner(userId, agentId), notExpired()),
    desc(homeMemories.pinned),
    desc(homeMemories.updatedAt),
    homeMemories.id,
  );
}

export const coreHomeMemories = (active: MemoryRow[]) =>
  active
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
  const existing = coreHomeMemories(activeHomeMemories(userId, agentId)).filter(
    (n) => n.id !== value.id,
  );
  if (homeMemoryNotebookFits([...existing, value])) return "core";
  if (automatic) return "topic";
  if (homeMemoryNotebookFits([...existing.filter((n) => n.pinned), value])) return "core";
  throw new HttpError(
    "Core memory is limited to 200 lines / 24,000 bytes. Shorten a note or move a core note to topics first.",
    400,
  );
}

export function commitMemoryUpdate(
  memoryId: string,
  patch: Partial<typeof homeMemories.$inferInsert>,
) {
  const updated = db
    .update(homeMemories)
    .set(patch)
    .where(eq(homeMemories.id, memoryId))
    .returning()
    .get()!;
  saveRevision(updated);
  return updated;
}

export const bumpMemory = (
  row: MemoryRow,
  patch: Partial<typeof homeMemories.$inferInsert>,
  at = now(),
) => commitMemoryUpdate(row.id, { ...patch, revision: row.revision + 1, updatedAt: at });

function reserveCoreContext(userId: string, agentId: string, preferredId?: string) {
  const rank = { preference: 0, fact: 1, decision: 2 };
  const notes = coreHomeMemories(activeHomeMemories(userId, agentId)).sort(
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
  for (const note of packCoreNotes(notes).overflow) bumpMemory(note, { placement: "topic" });
}

export function searchHomeMemories(
  userId: string,
  agentId: string,
  query: string,
  limit = 20,
  active = activeHomeMemories(userId, agentId),
): HomeMemory[] {
  const terms = homeMemoryQueryTerms(query);
  if (!terms.length) return [];
  const bound = Math.min(20, Math.max(1, limit)),
    minMatches = requiredTermMatches(terms);
  const nonCjkTerms = terms.filter((t) => !hasCjk(t));
  let ftsRank = new Map<string, number>();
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
      ftsRank = new Map(rows.map((r, i) => [r.id, i]));
    } catch {}
  }
  const anchors = extractLiteralAnchors(query);
  return active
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
  const rows = findAll(homeMemories, homeMemoryOwner(userId, agentId)).sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Number(b.placement === "core") - Number(a.placement === "core") ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
  const at = now();
  const active = rows.filter((n) => n.expiresAt === null || n.expiresAt > at);
  const core = coreHomeMemories(active),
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
    crossSessionLearning: settings.crossSessionLearnAfter !== null,
    retrieval: settings.retrieval,
    indexStatus: settings.retrieval.enabled
      ? (settings.indexStatus ?? emptyMemoryIndexStatus)
      : { ...emptyMemoryIndexStatus, state: "disabled" },
    embeddingModel: embeddingModel(),
    memories: matches.slice(offset, offset + 50).map(serializeHomeMemory),
    sharedMemories: sharedAboutUserMemories(userId, agentId, active, settings.forgotten),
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
    canUndoUpkeep: hasHomeMemoryUpkeepUndo(userId, agentId, rows),
    error: settings.error,
  };
}

export function saveRevision(row: MemoryRow) {
  insertRow(homeMemoryRevisions, {
    memoryId: row.id,
    revision: row.revision,
    snapshot: {
      revision: row.revision,
      content: row.content,
      title: row.title,
      scope: row.scope,
      kind: row.kind,
      placement: row.placement,
      aliases: row.aliases,
      expiresAt: row.expiresAt,
      createdAt: row.updatedAt,
    },
  });
  deleteRows(
    homeMemoryRevisions,
    and(
      eq(homeMemoryRevisions.memoryId, row.id),
      sql`${homeMemoryRevisions.revision} <= ${row.revision - 20}`,
    ),
  );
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
    sources?: MemoryRow["sources"];
  },
) {
  const { aboutUser: requestedSharing, ...value } = homeMemoryInputSchema.parse(input);
  const aboutUser = source ? undefined : requestedSharing;
  const automatic = source?.origin === "automatic";
  const desiredPlacement = input.placement ?? (aboutUser ? "core" : value.placement);
  const slot = source?.slot ?? "";
  rejectHomeMemorySecrets(agentId, `${noteSearchText(value)}\n${source?.quote ?? ""}`);
  const existing = activeHomeMemories(userId, agentId).find(
    (r) =>
      memoryIdentity(r.content) === memoryIdentity(value.content) &&
      memoryIdentity(r.scope) === memoryIdentity(value.scope),
  );
  if (existing) {
    if (source && existing.aboutUser) return serializeHomeMemory(existing);
    if (
      !automatic &&
      (existing.origin === "automatic" ||
        (input.placement !== undefined && existing.placement !== desiredPlacement) ||
        (aboutUser !== undefined && existing.aboutUser !== aboutUser))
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
    if (!automatic) allowHomeMemoryAgain(userId, agentId, existing);
    return serializeHomeMemory(existing);
  }
  return db.transaction(() => {
    const stamp = now(),
      memoryId = id("memory");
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
        aboutUser,
        sources: source?.sources ?? [],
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
    return serializeHomeMemory(byId(homeMemories, memoryId)!);
  });
}

export function editHomeMemory(
  userId: string,
  agentId: string,
  memoryId: string,
  input: HomeMemoryPatch,
) {
  const { expectedRevision, ...patch } = homeMemoryPatchSchema.parse(input);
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
    const contentChanged = (["content", "title", "scope", "kind"] as const).some(
      (k) => patch[k] !== undefined && patch[k] !== row[k],
    );
    const anyChanged =
      contentChanged ||
      patch.aboutUser !== undefined ||
      (["placement", "pinned", "aliases", "expiresAt"] as const).some(
        (k) => patch[k] !== undefined,
      );
    const updated = bumpMemory(row, {
      ...patch,
      ...(anyChanged ? { origin: "manual" as const } : {}),
      ...(contentChanged
        ? { sources: [], sourceEventId: null, sourceEntryId: null, sourceQuote: null }
        : {}),
    });
    if (patch.content !== undefined) allowHomeMemoryAgain(userId, agentId, updated);
    if (updated.pinned || updated.placement === "core")
      reserveCoreContext(userId, agentId, updated.id);
    invalidateHomeCapture(userId, agentId);
    return serializeHomeMemory(byId(homeMemories, memoryId)!);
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
  patchHomeMemorySettings(userId, targetAgentId, { forgotten: [...rules.values()] });
}

async function commitForgetNotes(opts: {
  userId: string;
  agentId: string;
  notes: readonly MemoryRow[];
  extraRule?: HomeMemoryForgettingRule;
  deleteVersion?: string;
  preventLearning: boolean;
}) {
  const { userId, agentId, notes, extraRule } = opts;
  const affected = new Set([agentId, ...notes.map((n) => n.agentId)]);
  const groups = opts.preventLearning ? await resolveSources(notes, !!opts.deleteVersion) : [];
  db.transaction(() => {
    for (const note of notes)
      if (byId(homeMemories, note.id)?.revision !== note.revision)
        throw new HttpError("This memory changed. Review it before forgetting.", 409);
    if (opts.deleteVersion) {
      if (sourcePreview(notes[0]!, groups).version !== opts.deleteVersion)
        throw new HttpError("The conversation changed. Review the messages again.", 409);
      eraseSources(notes[0]!, groups);
    }
    suppressSources(groups);
    if (opts.preventLearning) {
      const byAgent = new Map<string, HomeMemoryForgettingRule[]>([
        [agentId, notes.map(homeMemoryForgettingRule)],
      ]);
      for (const n of notes)
        if (n.agentId !== agentId)
          byAgent.set(n.agentId, [...(byAgent.get(n.agentId) ?? []), homeMemoryForgettingRule(n)]);
      for (const [aid, list] of byAgent)
        appendForgettingRules(userId, aid, extraRule ? [...list, extraRule] : list);
    }
    if (notes.length)
      deleteRows(
        homeMemories,
        and(
          eq(homeMemories.userId, userId),
          inArray(
            homeMemories.id,
            notes.map((n) => n.id),
          ),
        ),
      );
    for (const aid of affected) {
      const { lastCapture } = readHomeMemorySettings(userId, aid);
      if (lastCapture)
        patchHomeMemorySettings(userId, aid, {
          lastCapture: { ...lastCapture, lastDream: null, judgedCore: [], changes: [] },
        });
      invalidateHomeCapture(userId, aid);
      clearHomeMemoryUpkeepUndo(userId, aid);
    }
  });
  await Promise.all([...affected].map((aid) => pruneHomeMemoryIndex(userId, aid)));
}

export async function previewHomeMemorySources(userId: string, agentId: string, memoryId: string) {
  const note = requireMemory(userId, agentId, memoryId);
  return sourcePreview(note, await resolveSources([note], true));
}

export async function deleteHomeMemorySources(
  userId: string,
  agentId: string,
  memoryId: string,
  version: string,
) {
  const note = requireMemory(userId, agentId, memoryId);
  await commitForgetNotes({
    userId,
    agentId,
    notes: [note],
    preventLearning: true,
    deleteVersion: version,
  });
}

export async function forgetHomeMemory(
  userId: string,
  agentId: string,
  memoryId?: string,
  expectedRevision?: number,
  preventLearning = true,
) {
  readHomeMemorySettings(userId, agentId);
  let targetNote: MemoryRow | undefined;
  if (memoryId) {
    targetNote = findOne(
      homeMemories,
      and(eq(homeMemories.userId, userId), eq(homeMemories.id, memoryId)),
    );
    if (
      !targetNote ||
      (targetNote.agentId !== agentId &&
        (!targetNote.aboutUser || !readVisibleAgent(userId, targetNote.agentId)))
    )
      throw new HttpError("Memory not found.", 404);
    if (expectedRevision !== undefined && targetNote.revision !== expectedRevision)
      throw new HttpError("This memory changed. Review it before forgetting.", 409);
  }
  const notes = targetNote ? [targetNote] : findAll(homeMemories, homeMemoryOwner(userId, agentId));
  if (targetNote?.aboutUser && preventLearning) {
    const identity = factIdentity(targetNote.content);
    if (identity)
      for (const r of findAll(
        homeMemories,
        and(eq(homeMemories.userId, userId), eq(homeMemories.aboutUser, true)),
      ))
        if (
          r.id !== targetNote.id &&
          factIdentity(r.content) === identity &&
          readVisibleAgent(userId, r.agentId)
        )
          notes.push(r);
  }
  await commitForgetNotes({
    userId,
    agentId,
    notes,
    preventLearning,
  });
}

export async function forgetHomeMemoryByQuery(
  userId: string,
  agentId: string,
  query: string,
  preventLearning = true,
) {
  readHomeMemorySettings(userId, agentId);
  const trimmed = query.trim();
  if (!trimmed) throw new HttpError("Provide a phrase or keywords to forget.", 400);
  const active = activeHomeMemories(userId, agentId);
  const phraseMatches = active.filter((n) => passageMatches(noteSearchText(n), trimmed));
  const terms = trimmed.split(/\s+/u);
  const matched =
    phraseMatches.length || terms.length < 2
      ? phraseMatches
      : active.filter((n) => terms.every((term) => passageMatches(noteSearchText(n), term)));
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
    notes: allMatched,
    extraRule: queryRule.terms.length ? queryRule : undefined,
    preventLearning,
  });
  return allMatched.length;
}

export function homeMemoryHistory(userId: string, agentId: string, memoryId: string) {
  requireMemory(userId, agentId, memoryId);
  return findAll(
    homeMemoryRevisions,
    eq(homeMemoryRevisions.memoryId, memoryId),
    desc(homeMemoryRevisions.revision),
  )
    .slice(0, 20)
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
  const home = entryIds.length ? findOne(agentHomes, eq(agentHomes.sessionId, sessionId)) : null;
  if (!home) return;
  db.transaction(() => {
    deleteRows(
      homeMemories,
      and(
        homeMemoryOwner(home.userId, home.agentId),
        eq(homeMemories.origin, "automatic"),
        inArray(homeMemories.sourceEntryId, entryIds),
      ),
    );
    updateRows(
      homeMemoryCaptures,
      { status: "skipped" },
      and(
        inArray(homeMemoryCaptures.entryId, entryIds),
        inArray(
          homeMemoryCaptures.eventId,
          db
            .select({ id: homeEvents.id })
            .from(homeEvents)
            .where(eq(homeEvents.sessionId, sessionId)),
        ),
      ),
    );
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
    row.aboutUser ||
    row.revision !== expectedRevision
  )
    return undefined;
  const patch = buildPatch(row);
  return patch ? serializeHomeMemory(bumpMemory(row, patch)) : undefined;
}

export const updateAutomaticHomeMemory = (
  userId: string,
  agentId: string,
  memoryId: string,
  expectedRevision: number,
  input: HomeMemoryInput,
  source: {
    eventId: string | null;
    entryId: string | null;
    quote: string;
    slot: string;
    sources?: MemoryRow["sources"];
  },
) =>
  updateAutomaticRow(userId, agentId, memoryId, expectedRevision, false, (row) => {
    const { aboutUser: _sharing, ...value } = homeMemoryInputSchema.parse(input);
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
      sources: source.sources ?? [],
      sourceEventId: source.eventId || null,
      sourceEntryId: source.entryId || null,
      sourceQuote: source.quote,
      slot: source.slot,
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
