// Staging order and source dedupe adapted from OpenClaw v2026.12.20 (MIT),
// dreaming-phases.ts:1036–1073 and session-ingestion.ts:445–563. No REM dispatch.
import { createHash } from "node:crypto";
import { array, consolidate, invalid, mergeLinks, object, string, strings, type PreparedCandidate } from "./consolidation.ts";
import type { BatchInput, Entry, Evidence, Snapshot, WorkerCapabilities } from "./contracts.ts";
import { truncateToolText } from "./ingest.ts";
import {
  claimKey, compareId, evidenceIndex, hasObservation, independentKey, normalize, rankCandidates,
  sameConditions, taskOverlap, uniqueEvidence, type EvidenceIndex,
} from "./promotion.ts";
import { consolidationRequest, EVIDENCE_LIMIT, lightRequest, LIMIT, reflectionRequest, TAG_LIMIT, TEXT_LIMIT } from "./prompts/memory.ts";

type MemoryStage = "light" | "deep";
const EXPERIENCE_KEYS = ["title", "body", "conditions", "tags", "evidenceIds", "specialCase"];
const OBSERVATION_TEXT_LIMIT = 640;
const TASK_TEXT_LIMIT = 2200;

function stableId(prefix: string, project: string, ...fields: string[]): string {
  return `${prefix}-${createHash("sha256").update(JSON.stringify([project, ...fields])).digest("hex").slice(0, 32)}`;
}

// Short, task-scoped citations exist only for one model request. The host always validates original IDs.
class Citations {
  private readonly tasks = new Map<string, string>();
  private readonly labels = new Map<string, string>();
  private readonly originals = new Map<string, string>();

  describe(records: Evidence[]) {
    const limit = Math.min(OBSERVATION_TEXT_LIMIT, Math.floor(TASK_TEXT_LIMIT / records.length));
    return records.map(record => {
      const taskId = this.tasks.get(record.taskId) ?? `t${this.tasks.size + 1}`;
      this.tasks.set(record.taskId, taskId);
      let id = this.labels.get(record.id);
      if (!id) {
        id = `${taskId}-e${this.labels.size + 1}`;
        this.labels.set(record.id, id);
        this.originals.set(id, record.id);
      }
      const text = record.source === "tool" || record.source === "snapshot"
        ? truncateToolText(record.text, limit) : record.text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
      return { id, source: record.source, taskId, correction: record.correction === true, text,
        observed: hasObservation([record], false), exception: hasObservation([record], true) };
    });
  }

  restore(value: unknown, field: "entries" | "changes") {
    const result = object(value, field === "entries" ? ["entries"] : ["changes", "reviews"]);
    const rows = array(result[field]).map(row => {
      if (!row || typeof row !== "object" || Array.isArray(row) || !("evidenceIds" in row)) invalid("missing evidence IDs");
      const evidenceIds = strings(row.evidenceIds, EVIDENCE_LIMIT, TEXT_LIMIT.id, 1).map(id =>
        this.originals.get(id) ?? invalid("out-of-scope evidence label"));
      return { ...row, evidenceIds };
    });
    return { ...result, [field]: rows };
  }
}

function describe(entry: Entry) {
  return {
    id: entry.id, kind: entry.kind, status: entry.status, title: entry.title, body: entry.body,
    conditions: entry.conditions, tags: entry.tags, specialCase: entry.meta?.specialCase === true,
    outcome: entry.meta?.outcome,
  };
}

function finish(snapshot: Snapshot, stage: MemoryStage, selected: string[], deferred: string[], skipped: string[], rejected: string[] = []): Snapshot {
  return {
    ...snapshot,
    consumed: { ...snapshot.consumed, [stage]: [...new Set([...(snapshot.consumed[stage] ?? []), ...selected])] },
    meta: { ...snapshot.meta, memoryStage: { stage, selected, deferred, skipped, rejected } },
  };
}

interface Experience {
  title: string;
  body: string;
  conditions: string;
  tags: string[];
  evidence: string[];
  specialCase: boolean;
}

function readExperience(row: Record<string, unknown>, allowed: ReadonlySet<string>, evidence: EvidenceIndex): Experience {
  const ids = strings(row.evidenceIds, EVIDENCE_LIMIT, TEXT_LIMIT.id, 1);
  if (ids.some((id) => !allowed.has(id)) || evidence.resolve(ids).invalid) invalid("out-of-scope or invalid evidence");
  if (typeof row.specialCase !== "boolean") invalid("invalid special case");
  const conditions = string(row.conditions, TEXT_LIMIT.conditions, true);
  if (row.specialCase && (!conditions || ![...evidence.resolve(ids).roots.values()].some((root) => root.source === "user"))) {
    invalid("a one-off choice needs its user declaration and conditions");
  }
  return {
    title: string(row.title, TEXT_LIMIT.title), body: string(row.body, TEXT_LIMIT.body), conditions,
    tags: strings(row.tags, TAG_LIMIT, TEXT_LIMIT.tag), evidence: uniqueEvidence(ids, evidence), specialCase: row.specialCase,
  };
}

function prepareLight(batch: BatchInput, snapshot: Snapshot, evidence: EvidenceIndex) {
  const excluded = new Set(snapshot.consumed.light ?? []);
  if (batch.data?.manualRetry !== true) for (const id of snapshot.suppressed) excluded.add(id);
  const pending = batch.turns.filter((turn) => !excluded.has(turn.id) && turn.time <= batch.now)
    .sort((a, b) => a.time - b.time || compareId(a.id, b.id));
  const rows = [];
  const selected: string[] = [];
  const skipped: string[] = [];
  const deferred: string[] = [];
  const seen = new Set<string>();
  const offered = new Map<string, Evidence>();
  for (const turn of pending) {
    if (selected.length >= LIMIT) { deferred.push(turn.id); continue; }
    selected.push(turn.id);
    const records = turn.evidence.filter((item) => item.source !== "derived" && !item.derivedFrom?.length &&
      item.text.trim() && !seen.has(independentKey(item)) && !evidence.resolve([item.id]).invalid)
      .toSorted((a, b) => Number(b.correction === true) - Number(a.correction === true) ||
        Number(a.source === "assistant") - Number(b.source === "assistant") || a.time - b.time || compareId(a.id, b.id));
    const material = [];
    for (const item of records) {
      const key = independentKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      material.push(item);
    }
    if (material.length > EVIDENCE_LIMIT) {
      material.splice(Math.floor(EVIDENCE_LIMIT * 0.6), material.length - EVIDENCE_LIMIT);
    }
    if (material.some(item => item.source !== "assistant")) {
      for (const item of material) offered.set(item.id, item);
      rows.push({ turnId: turn.id, incomplete: turn.incomplete === true, evidence: material });
    } else {
      skipped.push(turn.id);
    }
  }
  return { selected, skipped, deferred, rows, offered, allowed: new Set(offered.keys()) };
}

function applyLight(batch: BatchInput, snapshot: Snapshot, evidence: EvidenceIndex, value: unknown, work = prepareLight(batch, snapshot, evidence)): Snapshot {
  if (!work.rows.length) {
    if (value !== null) invalid("unexpected light result without input");
    return work.selected.length ? finish(snapshot, "light", work.selected, work.deferred, work.skipped) : snapshot;
  }
  const { entries } = object(value, ["entries"]);
  const entriesById = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const updated = new Set<string>();
  const seen = new Set<string>();
  const represented = new Set<string>();
  for (const raw of array(entries)) {
    const row = object(raw, [...EXPERIENCE_KEYS, "kind", "outcome"]);
    const item = readExperience(row, work.allowed, evidence);
    if ((row.kind !== "fact" && row.kind !== "lesson") ||
        (row.outcome !== "observed" && row.outcome !== "unresolved") || (item.specialCase && row.kind !== "lesson")) {
      invalid("invalid light candidate kind or outcome");
    }
    const taskIds = new Set(item.evidence.map((id) => work.offered.get(id)!.taskId));
    if (taskIds.size !== 1) invalid("a light candidate must belong to a single task");
    const [taskId] = taskIds;
    if (taskId === undefined) invalid("missing task identity");
    represented.add(taskId);
    const roots = evidence.resolve(item.evidence).roots;
    const outcome = row.outcome === "observed" && hasObservation(roots.values(), item.specialCase) ? "observed" : "unresolved";
    const priorPending = outcome === "observed" ? snapshot.entries.find((entry) =>
      entry.kind === "candidate" && !seen.has(entry.id) && entry.meta?.outcome === "unresolved" && entry.meta.taskId === taskId &&
      entry.meta.targetKind === row.kind && entry.meta.specialCase === item.specialCase &&
      normalize(entry.title) === normalize(item.title) && normalize(entry.conditions ?? "") === normalize(item.conditions)) : undefined;
    const id = priorPending?.id ?? stableId("c", batch.projectId, taskId, row.kind,
      normalize(item.title), normalize(item.conditions), String(item.specialCase), normalize(item.body));
    if (seen.has(id)) invalid("duplicate light candidate");
    seen.add(id);
    const prior = entriesById.get(id);
    const previousId = snapshot.revisions[id];
    const previous = prior ?? (previousId ? entriesById.get(previousId) : undefined);
    if (previous) {
      const oldRoots = evidence.resolve(previous.evidence).roots;
      if (!item.evidence.some((ref) => !previous.evidence.includes(ref)) ||
          (!evidence.resolve(previous.evidence).invalid && ![...roots.keys()].some((key) => !oldRoots.has(key)))) continue;
    }
    const { specialCase, ...content } = item;
    entriesById.set(id, {
      ...prior, ...content, id, kind: "candidate", status: "candidate", updatedAt: batch.now,
      evidence: uniqueEvidence([...(prior?.evidence ?? []), ...item.evidence], evidence),
      meta: { ...prior?.meta, targetKind: row.kind, taskId, specialCase, outcome },
    });
    updated.add(id);
  }
  const skipped = work.skipped.concat(work.rows.filter((row) =>
    !row.evidence.some((item) => represented.has(item.taskId))).map((row) => row.turnId));
  return finish({
    ...snapshot, entries: [...entriesById.values()],
    consumed: updated.size ? { ...snapshot.consumed, deep: snapshot.consumed.deep?.filter((id) => !updated.has(id)) ?? [] } : snapshot.consumed,
  }, "light", work.selected, work.deferred, skipped);
}

function invalidateEntries(snapshot: Snapshot, evidence: EvidenceIndex): Snapshot {
  const unavailable = new Set<string>();
  let changed = false;
  const entries = snapshot.entries.map((entry) => {
    if (entry.status !== "active" || entry.kind === "profile" || entry.kind === "reflection") return entry;
    const resolved = evidence.resolve(entry.evidence);
    if (!resolved.invalid && resolved.roots.size) return entry;
    const validRefs = entry.evidence.filter((id) => !evidence.resolve([id]).invalid);
    const valid = evidence.resolve(validRefs);
    const boundary = entry.kind === "meta" ? entry.meta?.boundary : "verified";
    const enough = boundary === "pitfall" ? new Set([...valid.roots.values()].map((root) => root.taskId)).size >= 2 :
      boundary === "verified" ? hasObservation(valid.roots.values(), entry.meta?.specialCase === true) : validRefs.length > 0;
    if (!enough) {
      unavailable.add(entry.id);
      return entry;
    }
    if (!resolved.invalid) return entry;
    changed = true;
    return { ...entry, evidence: validRefs };
  });
  return deactivate(changed ? { ...snapshot, entries } : snapshot, unavailable,
    "Original evidence is missing or no longer valid; obtain a fresh observation.", evidence);
}

function deactivate(snapshot: Snapshot, ids: Set<string>, check: string, evidence: EvidenceIndex): Snapshot {
  const reverse = new Map<string, string[]>();
  for (const entry of ids.size ? snapshot.entries : []) {
    if (entry.status !== "active" || entry.kind === "profile") continue;
    for (const link of entry.links ?? []) {
      if (link.verified && (link.rel === "derived_from" || link.rel === "depends_on" || entry.kind === "meta")) {
        const children = reverse.get(link.to) ?? [];
        children.push(entry.id);
        reverse.set(link.to, children);
      }
    }
  }
  // Set traversal visits dependencies added during this traversal, including transitive ones.
  for (const id of ids) for (const child of reverse.get(id) ?? []) ids.add(child);
  let changed = false;
  const entries = snapshot.entries.map((entry) => {
    if (entry.kind === "profile") return entry;
    const review = ids.has(entry.id) && entry.status === "active";
    const links = entry.links;
    const affectedLinks = links?.some((link) => link.verified &&
      (review || ids.has(link.to) || (link.evidence && evidence.resolve(link.evidence).invalid)));
    if (!review && !affectedLinks) return entry;
    changed = true;
    return {
      ...entry,
      ...(review ? { status: "review" as const, meta: { ...entry.meta, check, ...(entry.kind === "meta" ? { boundary: "review" } : {}) } } : {}),
      ...(affectedLinks && links ? { links: links.map((link) => link.verified &&
        (review || ids.has(link.to) || (link.evidence && evidence.resolve(link.evidence).invalid)) ? { ...link, verified: false } : link) } : {}),
    };
  });
  return changed ? { ...snapshot, entries } : snapshot;
}

function targetKind(entry: Entry): "fact" | "lesson" {
  return entry.meta?.targetKind === "lesson" ? "lesson" : "fact";
}

function lineageKey(entry: Entry): string {
  return JSON.stringify([entry.kind === "candidate" ? targetKind(entry) : entry.kind, normalize(entry.title),
    normalize(entry.conditions ?? ""), entry.meta?.specialCase === true]);
}

function prepareDeep(batch: BatchInput, input: Snapshot, evidence: EvidenceIndex) {
  const snapshot = invalidateEntries(input, evidence);
  const excluded = new Set(snapshot.consumed.deep ?? []);
  if (batch.data?.manualRetry !== true) for (const id of snapshot.suppressed) excluded.add(id);
  const candidates = rankCandidates(snapshot.entries.filter((entry) => entry.kind === "candidate" &&
    entry.status === "candidate" && !excluded.has(entry.id)), evidence, batch.now);
  const priors = snapshot.entries.filter((entry) => (entry.kind === "fact" || entry.kind === "lesson") &&
    (entry.status === "active" || entry.status === "review" || entry.status === "disputed"));
  const selected: Entry[] = [];
  const prior = new Map<string, Entry>();
  const remainingPriors = new Map<string, Entry>();
  const deferred: string[] = [];
  const rejected: string[] = [];
  for (const candidate of candidates) {
    if (selected.length + prior.size >= LIMIT) { deferred.push(candidate.id); continue; }
    const resolution = evidence.resolve(candidate.evidence);
    if (resolution.invalid || !candidate.evidence.length) { rejected.push(candidate.id); continue; }
    const nearby = priors.map((entry) => ({ entry, score: taskOverlap(candidate, entry) }))
      .filter(({ entry, score }) => score > 0 && (entry.kind === targetKind(candidate) || sameConditions(entry, candidate)))
      .sort((a, b) => Number(sameConditions(candidate, b.entry)) - Number(sameConditions(candidate, a.entry)) ||
        b.score - a.score || compareId(a.entry.id, b.entry.id));
    const incumbent = nearby.find(({ entry }) => !prior.has(entry.id));
    if (incumbent && selected.length + prior.size + 1 >= LIMIT && !nearby.some(({ entry }) => prior.has(entry.id))) {
      deferred.push(candidate.id);
      continue;
    }
    if (incumbent && selected.length + prior.size + 1 < LIMIT) prior.set(incumbent.entry.id, incumbent.entry);
    for (const { entry } of nearby) if (!prior.has(entry.id)) remainingPriors.set(entry.id, entry);
    selected.push(candidate);
  }
  for (const [id, entry] of remainingPriors) {
    if (selected.length + prior.size >= LIMIT) break;
    if (!prior.has(id)) prior.set(id, entry);
  }
  return { snapshot, selected, prior, deferred, rejected };
}

// Only the host retains the full revision. Exact duplicates of a newly synthesized
// lesson can have unrelated titles, so keep a digest lookup without sending their text.
export function workerMemorySnapshot(batch: BatchInput, snapshot: Snapshot, deep: boolean): Snapshot {
  const empty: Snapshot = { ...snapshot, entries: [], consumed: {}, revisions: {}, suppressed: [], meta: {} };
  if (!deep) return empty;
  const evidence = evidenceIndex(batch);
  const work = prepareDeep(batch, snapshot, evidence);
  const selected = new Set([...work.selected.map(item => item.id), ...work.prior.keys()]);
  const topics = new Set(work.selected.map(lineageKey));
  const claims: Record<string, string[]> = {};
  const refs = new Set<string>();
  for (const entry of work.snapshot.entries) {
    if (selected.has(entry.id) || (entry.kind === "candidate" && entry.status === "disputed" && topics.has(lineageKey(entry)))) {
      empty.entries.push(entry);
      for (const id of entry.evidence) refs.add(id);
      for (const link of entry.links ?? []) for (const id of link.evidence ?? []) refs.add(id);
    } else if (work.selected.length && (entry.kind === "fact" || entry.kind === "lesson") &&
        (entry.status === "active" || entry.status === "review" || entry.status === "disputed")) {
      const key = stableId("claim", batch.projectId, claimKey(entry));
      (claims[key] ??= []).push(entry.id);
    }
  }
  const records: Evidence[] = [];
  for (const id of refs) {
    const item = evidence.records.get(id);
    if (!item) continue;
    records.push(item);
    for (const parent of item.derivedFrom ?? []) refs.add(parent);
  }
  empty.meta = { records, claims };
  return empty;
}

function shareableLesson(entry: Entry, evidence: EvidenceIndex): boolean {
  if (entry.kind !== "lesson" || entry.meta?.specialCase || !entry.conditions) return false;
  const text = `${entry.title} ${entry.body} ${entry.conditions} ${entry.tags?.join(" ") ?? ""}`;
  if (/https?:|(?:\b[A-Z]:[\\/]|[~/][\w.-]+[\\/])|\\|@|\b(?:project|repository|workspace|customer)\s+["'`]|\b(?:private|internal|credential|password|secret|token|localhost)\b|本(?:项目|仓库|机)|私有|密钥/iu.test(text)) return false;
  const name = normalize(entry.title);
  const roots = evidence.resolve(entry.evidence).roots;
  return [...roots.values()].some((root) => root.source === "user" && root.shareable === true &&
    normalize(root.text).includes(name) && name.length >= 4) && [...roots.values()].some((root) => root.source === "tool" || root.source === "snapshot");
}

interface DeepResult {
  snapshot: Snapshot;
  invalidated: boolean;
  decisions: PreparedCandidate[];
  selected: string[];
  deferred: string[];
  rejected: string[];
  kept: string[];
}

function applyReflection(batch: BatchInput, base: Snapshot, evidence: EvidenceIndex, value: unknown, work = prepareDeep(batch, base, evidence)): DeepResult {
  const selected = work.selected.map((entry) => entry.id).concat(work.rejected);
  const result: DeepResult = {
    snapshot: work.snapshot, invalidated: work.snapshot !== base, decisions: [], selected,
    deferred: work.deferred, rejected: work.rejected, kept: [],
  };
  if (!work.selected.length) {
    if (value !== null) invalid("unexpected reflection without input");
    return result;
  }
  const { changes, reviews } = object(value, ["changes", "reviews"]);
  let snapshot = work.snapshot;
  const sources = new Map(work.selected.map((entry) => [entry.id, entry]));
  const updates = new Map<string, Entry>();
  const reviewed = new Set<string>();
  const claimed = new Set<string>();
  const blocked = new Set<string>();
  const overrides = new Map<string, string[]>();
  const matching = (claim: string) => {
    const ids = snapshot.entries.filter(prior => (prior.status === "active" || prior.status === "review" || prior.status === "disputed") &&
      claimKey(updates.get(prior.id) ?? prior) === claim).map(prior => prior.id);
    const claims = snapshot.meta.claims as Record<string, string[]> | undefined;
    if (claims) ids.push(...(claims[stableId("claim", batch.projectId, claim)] ?? []));
    return ids.sort(compareId);
  };
  const pushDecision = (entry: Entry, key: string, sourceIds: string[], replaces: string[] = []) => {
    const comparable = claimKey(entry);
    const duplicate = result.decisions.find((item) => claimKey(item.entry) === comparable);
    if (duplicate) {
      if (replaces.length || duplicate.replace) invalid("multiple replacements of a conclusion");
      duplicate.entry = {
        ...duplicate.entry, evidence: uniqueEvidence([...duplicate.entry.evidence, ...entry.evidence], evidence),
        tags: [...new Set([...(duplicate.entry.tags ?? []), ...(entry.tags ?? [])])],
      };
      duplicate.sourceIds.push(...sourceIds);
      return;
    }
    if (result.decisions.length >= LIMIT) {
      if (updates.has(key)) invalid("duplicate deferred lesson");
      updates.set(key, {
        ...entry, kind: "candidate", status: "candidate",
        meta: { targetKind: entry.kind, outcome: "observed", specialCase: entry.meta?.specialCase === true },
      });
      result.deferred.push(key);
      return;
    }
    const priorIds = replaces.length ? replaces : matching(comparable);
    result.decisions.push({ key, entry, sourceIds, priorIds, replace: replaces.length > 0 });
  };
  for (const item of array(reviews)) {
    const row = object(item, ["candidateKey", "action", "priorId", "check"]);
    const key = string(row.candidateKey, TEXT_LIMIT.id);
    const priorId = string(row.priorId, TEXT_LIMIT.id, true);
    const check = string(row.check, TEXT_LIMIT.check);
    const candidate = sources.get(key);
    if (!candidate || reviewed.has(key)) invalid("review does not identify a unique candidate");
    reviewed.add(key);
    if (row.action === "retain") {
      if (priorId) invalid("retained candidate may not change a prior entry");
      blocked.add(key);
      result.kept.push(key);
      continue;
    }
    const prior = work.prior.get(priorId);
    if (!prior || claimed.has(priorId) || targetKind(candidate) !== prior.kind ||
        candidate.meta?.specialCase !== prior.meta?.specialCase && (candidate.meta?.specialCase === true || prior.meta?.specialCase === true)) {
      invalid("missing, incompatible or repeated review target");
    }
    claimed.add(priorId);
    const oldRoots = evidence.resolve(prior.evidence).roots;
    const verifiedAt = Math.max(0, ...[...oldRoots.values()].map((root) => root.time));
    const recent = [...evidence.resolve(candidate.evidence).roots].filter(([id, root]) =>
      !oldRoots.has(id) && root.time >= verifiedAt &&
      (root.source === "tool" || root.source === "snapshot" || (root.source === "user" && root.correction === true)));
    if (!recent.length) invalid("review requires new direct observations or correction");
    const same = sameConditions(prior, candidate);
    const comparable = claimKey(prior) === claimKey({ ...candidate, kind: targetKind(candidate) });
    const sameLineage = same && normalize(prior.title) === normalize(candidate.title);
    let boundary: "review" | "verified";
    if (row.action === "replace") {
      if (!sameLineage || comparable || !recent.some(([, root]) => root.source === "user" && root.correction === true) ||
          candidate.meta?.outcome !== "observed") invalid("replacement lacks a clear same-condition correction");
      const lineage = matching(claimKey(prior));
      overrides.set(key, lineage);
      snapshot = deactivate(snapshot, new Set(lineage), check, evidence);
      continue;
    } else if (row.action === "dispute") {
      if (!sameLineage || comparable || candidate.meta?.outcome !== "observed") invalid("dispute lacks an opposed same-condition observation");
      snapshot = deactivate(snapshot, new Set([priorId]), check, evidence);
      const current = snapshot.entries.find((entry) => entry.id === priorId)!;
      updates.set(priorId, {
        ...current, status: "disputed", meta: { ...current.meta, check },
        links: mergeLinks([...(current.links ?? []), { rel: "contradicts", to: key, verified: false, evidence: candidate.evidence }]),
      });
      blocked.add(key);
      result.kept.push(key);
      boundary = "review";
    } else if (row.action === "review") {
      if (sameLineage && !comparable && candidate.meta?.outcome === "observed") {
        invalid("opposed observations with the same conditions belong in dispute or replacement");
      }
      snapshot = deactivate(snapshot, new Set([priorId]), check, evidence);
      if (sameLineage && !comparable) { blocked.add(key); result.kept.push(key); }
      boundary = "review";
    } else if (row.action === "restore") {
      const resolvedDispute = prior.status === "disputed" &&
        recent.some(([, root]) => root.source === "user" && root.correction === true) &&
        recent.some(([, root]) => root.source === "tool" || root.source === "snapshot");
      if (!comparable || (prior.status !== "review" && !resolvedDispute)) {
        invalid("restoration must corroborate the reviewed conclusion");
      }
      updates.set(priorId, { ...prior, status: "active", updatedAt: batch.now, meta: { ...prior.meta, check } });
      boundary = "verified";
    } else {
      invalid("unknown review action");
    }
    const id = stableId("k", batch.projectId, priorId);
    updates.set(id, {
      id, kind: "meta", status: boundary === "verified" ? "active" : "review", title: prior.title,
      body: check, evidence: candidate.evidence, updatedAt: batch.now,
      ...(prior.conditions === undefined ? {} : { conditions: prior.conditions }),
      ...(prior.tags === undefined ? {} : { tags: prior.tags }),
      links: [{ rel: "related_to", to: priorId, verified: boundary === "verified" }],
      meta: { boundary, check, ...(boundary === "verified" ? { lastVerifiedAt: Math.max(...recent.map(([, root]) => root.time)) } : {}) },
    });
  }
  const disagreements = new Set<string>();
  const byLineage = new Map<string, Entry[]>();
  for (const candidate of work.selected) {
    if (candidate.meta?.outcome !== "observed") continue;
    const lineage = lineageKey(candidate);
    const entries = byLineage.get(lineage) ?? [];
    entries.push(candidate);
    byLineage.set(lineage, entries);
  }
  for (const [lineage, entries] of byLineage) {
    const older = snapshot.entries.filter((entry) => entry.kind === "candidate" && entry.status === "disputed" &&
      lineageKey(entry) === lineage && !entries.some((selected) => selected.id === entry.id));
    const observations = [...entries, ...older];
    if (new Set(observations.map((entry) => normalize(entry.body))).size < 2) continue;
    const roots = evidence.resolve(observations.flatMap((entry) => entry.evidence)).roots;
    if (roots.size < 2) continue;
    if (older.length && new Set(entries.map((entry) => normalize(entry.body))).size === 1) {
      const old = evidence.resolve(older.flatMap((entry) => entry.evidence)).roots;
      const last = Math.max(0, ...[...old.values()].map((root) => root.time));
      const eligible = entries.filter((entry) => !blocked.has(entry.id));
      const newer = [...evidence.resolve(eligible.flatMap((entry) => entry.evidence)).roots].filter(([id, root]) =>
        !old.has(id) && root.time > last).map(([, root]) => root);
      if (newer.some((root) => root.source === "user" && root.correction === true) &&
          newer.some((root) => root.source === "tool" || root.source === "snapshot")) {
        for (const entry of older) updates.set(entry.id, { ...entry, status: "archived" });
        continue;
      }
    }
    const check = "Different observations share the same scope; compare the original tests before choosing a conclusion.";
    const affected = new Set(snapshot.entries.filter((entry) => (entry.kind === "fact" || entry.kind === "lesson") &&
      lineageKey(entry) === lineage && entry.status === "active").map((entry) => entry.id));
    snapshot = deactivate(snapshot, affected, check, evidence);
    for (const entry of entries) {
      disagreements.add(entry.id);
      if (!blocked.has(entry.id)) result.kept.push(entry.id);
      updates.set(entry.id, {
        ...entry, status: "disputed", meta: { ...entry.meta, check },
        links: mergeLinks([...(entry.links ?? []), ...observations.filter((other) => other.id !== entry.id &&
          normalize(other.body) !== normalize(entry.body)).map((other) => ({
          rel: "contradicts" as const, to: other.id, verified: false,
        }))]),
      });
    }
  }
  for (const candidate of work.selected) {
    if (blocked.has(candidate.id) || disagreements.has(candidate.id)) continue;
    const records = evidence.resolve(candidate.evidence);
    if (candidate.meta?.outcome !== "observed" || !hasObservation(records.roots.values(), candidate.meta?.specialCase === true)) {
      result.kept.push(candidate.id);
      continue;
    }
    const kind = targetKind(candidate);
    const entry: Entry = {
      ...candidate, id: stableId(kind === "lesson" ? "l" : "m", batch.projectId, candidate.id, claimKey({ ...candidate, kind })),
      kind, status: "active", updatedAt: batch.now, meta: { specialCase: candidate.meta?.specialCase === true },
    };
    if (shareableLesson(entry, evidence)) entry.meta = { ...entry.meta, shareable: true };
    pushDecision(entry, candidate.id, [candidate.id], overrides.get(candidate.id));
  }
  for (const raw of array(changes)) {
    const row = object(raw, [...EXPERIENCE_KEYS, "candidateKey", "kind"], ["boundary", "check", "relatedId", "supportKeys"]);
    const key = string(row.candidateKey, TEXT_LIMIT.id);
    const candidate = sources.get(key);
    if (!candidate) invalid("reflection change references an unknown candidate");
    const support = row.supportKeys === undefined ? [] : strings(row.supportKeys, LIMIT, TEXT_LIMIT.id).map((id) => {
      const other = sources.get(id);
      if (!other || id === key || !sameConditions(candidate, other) || !taskOverlap(candidate, other)) {
        invalid("unrelated reflection evidence group");
      }
      return other;
    });
    const allowed = new Set<string>();
    for (const source of [candidate, ...support]) {
      for (const observation of observations(source, evidence)) allowed.add(observation.id);
    }
    const item = readExperience(row, allowed, evidence);
    const { specialCase, ...content } = item;
    const selectedRoots = evidence.resolve(item.evidence).roots;
    const relatedId = row.relatedId === undefined ? undefined : string(row.relatedId, TEXT_LIMIT.id);
    const check = row.check === undefined ? undefined : string(row.check, TEXT_LIMIT.check);
    const prior = relatedId ? work.prior.get(relatedId) : undefined;
    if (relatedId && (!prior || !taskOverlap(candidate, prior))) invalid("unrelated reflection target");
    const related = prior?.id ?? key;
    const kind = row.kind;
    if (disagreements.has(key) && (kind === "lesson" || row.boundary === "verified")) {
      if (!result.rejected.includes(key)) result.rejected.push(key);
      continue;
    }
    const verified = !blocked.has(key) && !disagreements.has(key) && hasObservation(selectedRoots.values(), specialCase) &&
      (!prior || (prior.status === "active" && prior.evidence.some((id) => item.evidence.includes(id))));
    const links = [{ rel: "related_to" as const, to: related, verified }];
    if (kind === "lesson") {
      if (row.boundary !== undefined || check || !content.conditions || !hasObservation(selectedRoots.values(), specialCase) || blocked.has(key) ||
          candidate.meta?.outcome !== "observed" || (candidate.meta?.specialCase === true && !specialCase)) {
        invalid("lesson lacks an observed result, applicability conditions or explicit exception");
      }
      const id = stableId("l", batch.projectId, key, claimKey({ ...content, id: "", kind, status: "active", meta: { specialCase } }));
      const entry: Entry = { ...content, id, kind, status: "active", updatedAt: batch.now, links, meta: { specialCase } };
      if (shareableLesson(entry, evidence)) entry.meta = { ...entry.meta, shareable: true };
      pushDecision(entry, id, []);
    } else if (kind === "reflection" || kind === "meta") {
      const boundary = row.boundary;
      if (specialCase || (kind === "meta" && (!check || (boundary !== "verified" && boundary !== "review" && boundary !== "unknown" && boundary !== "pitfall"))) ||
          (kind === "reflection" && boundary !== undefined)) invalid("invalid reflection or knowledge boundary");
      if (boundary === "verified" && (!hasObservation(selectedRoots.values(), false) || candidate.meta?.outcome !== "observed" || blocked.has(key))) {
        invalid("verified boundary has no direct observation");
      }
      if (boundary === "pitfall" && new Set([...selectedRoots.values()].map((root) => root.taskId)).size < 2) invalid("pitfall requires independent tasks");
      const id = stableId(kind === "meta" ? "k" : "r", batch.projectId, related, normalize(content.title), normalize(content.conditions));
      if (updates.has(id)) invalid("duplicate reflection record");
      const status = boundary === "review" ? "review" : "active";
      updates.set(id, {
        ...content, id, kind, status, updatedAt: batch.now, links,
        meta: { ...(check ? { check } : {}), ...(boundary ? { boundary } : {}), ...(boundary === "verified" ? {
          lastVerifiedAt: Math.max(...[...selectedRoots.values()].map((root) => root.time)),
        } : {}) },
      });
    } else {
      invalid("unknown reflection kind");
    }
  }
  const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  for (const [id, entry] of updates) entries.set(id, entry);
  result.snapshot = { ...snapshot, entries: [...entries.values()] };
  return result;
}

function observations(entry: Entry, evidence: EvidenceIndex): Evidence[] {
  const ids = new Set(entry.evidence);
  for (const root of evidence.resolve(entry.evidence).roots.values()) ids.add(root.id);
  return [...ids].slice(0, EVIDENCE_LIMIT).map((id) => evidence.records.get(id)!);
}

export async function operateMemory(stage: MemoryStage, batch: BatchInput, snapshot: Snapshot, call: WorkerCapabilities["model"]): Promise<unknown> {
  const evidence = evidenceIndex(snapshot.meta.records ? { ...batch, data: { ...batch.data, evidence: snapshot.meta.records } } : batch);
  const citations = new Citations();
  if (stage === "light") {
    const work = prepareLight(batch, snapshot, evidence);
    const tasks = work.rows.map(row => ({ ...row, evidence: citations.describe(row.evidence) }));
    const extraction = tasks.length
      ? citations.restore((await call(lightRequest({ projectId: batch.projectId, tasks }))).value, "entries") : null;
    applyLight(batch, snapshot, evidence, extraction, work);
    return { extraction };
  }
  const work = prepareDeep(batch, snapshot, evidence);
  const candidates = work.selected.map(entry => {
    const items = citations.describe(observations(entry, evidence));
    return { ...describe(entry), kind: targetKind(entry), observations: items, evidenceIds: items.map(item => item.id) };
  });
  const reflection = candidates.length ? citations.restore((await call(reflectionRequest({
    projectId: batch.projectId, candidates, prior: [...work.prior.values()].map(describe),
  }))).value, "changes") : null;
  const reflected = applyReflection(batch, snapshot, evidence, reflection, work);
  const consolidation = reflected.decisions.length ? (await call(consolidationRequest({
    projectId: batch.projectId,
    candidates: reflected.decisions.map(({ key, entry, priorIds, replace }) => ({
      candidateKey: key, resultEntry: describe(entry),
      ...(replace ? { supersedesIds: priorIds } : { duplicateIds: priorIds }),
    })),
  }))).value : null;
  if (!snapshot.meta.claims) applyDeep(reflected, evidence, consolidation);
  return { reflection, consolidation };
}

function applyDeep(reflected: DeepResult, evidence: EvidenceIndex, value: unknown): Snapshot {
  const { snapshot, decisions, selected, deferred, rejected, kept } = reflected;
  if (!decisions.length && value !== null) invalid("unexpected consolidation without eligible candidates");
  const draft = decisions.length ? consolidate(snapshot, decisions, evidence, value) : snapshot;
  if (!selected.length && !deferred.length && !reflected.invalidated) return draft;
  return finish(draft, "deep", selected, deferred, kept, rejected);
}

export function validateMemory(stage: MemoryStage, batch: BatchInput, snapshot: Snapshot, result: unknown): Snapshot {
  const evidence = evidenceIndex(batch);
  if (stage === "light") {
    return applyLight(batch, snapshot, evidence, object(result, ["extraction"]).extraction);
  }
  const { reflection, consolidation } = object(result, ["reflection", "consolidation"]);
  return applyDeep(applyReflection(batch, snapshot, evidence, reflection), evidence, consolidation);
}
