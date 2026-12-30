// Decision checks and interpretation adapted from OpenClaw v2026.12.20,
// dreaming-consolidation.ts:157–171,198–319 (MIT), using scoped IDs instead of prior-entry text.
import type { Entry, Link, Snapshot } from "./contracts.ts";
import { redact } from "./ingest.ts";
import { claimKey, uniqueEvidence, type EvidenceIndex } from "./promotion.ts";
import { LIMIT, TEXT_LIMIT } from "./prompts/memory.ts";

export function invalid(reason: string): never {
  throw new Error(`Invalid Dream memory proposal: ${reason}`);
}

export function object(value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("expected object");
  const record = value as Record<string, unknown>;
  if (keys.some((key) => !Object.hasOwn(record, key)) ||
      Object.keys(record).some((key) => !keys.includes(key) && !optional.includes(key))) {
    invalid(`unexpected fields (expected ${keys.join(", ")})`);
  }
  return record;
}

export function array(value: unknown, max = LIMIT, min = 0): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max || value.length < min) invalid("array outside bounds");
  return value;
}

export function string(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max ||
      /[\p{Cc}\p{Cs}]/u.test(value) || /<\/?[a-z!]|\[.*\]\(/iu.test(value) || redact(value) !== value) invalid("invalid plain text");
  return value.trim();
}

export function strings(value: unknown, size: number, max: number, min = 0): string[] {
  const values = array(value, size, min).map((item) => string(item, max));
  if (new Set(values).size !== values.length) invalid("duplicate array member");
  return values;
}

export interface PreparedCandidate {
  key: string;
  entry: Entry;
  sourceIds: string[];
  priorIds: string[];
  replace: boolean;
}

export function mergeLinks(links: readonly Link[]): Link[] {
  const merged = new Map<string, Link>();
  for (const link of links) {
    const key = JSON.stringify([link.to, link.rel]);
    const prior = merged.get(key);
    if (!prior) { merged.set(key, link); continue; }
    merged.set(key, {
      ...prior, verified: prior.verified || link.verified,
      ...(link.weight !== undefined ? { weight: Math.max(prior.weight ?? 0, link.weight) } : {}),
      ...(link.evidence ? { evidence: [...new Set([...(prior.evidence ?? []), ...link.evidence])] } : {}),
    });
  }
  return [...merged.values()];
}

export function consolidate(
  snapshot: Snapshot,
  candidates: readonly PreparedCandidate[],
  evidence: EvidenceIndex,
  value: unknown,
): Snapshot {
  const { operations } = object(value, ["operations"]);
  const list = array(operations);
  if (list.length !== candidates.length) invalid("operation count does not match candidate count");
  const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate]));
  const scoped = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
  const claimed = new Set<string>();
  const decided = new Set<string>();
  for (const raw of list) {
    const { candidateKey, action, priorIds } = object(raw, ["candidateKey", "action", "priorIds"]);
    const key = string(candidateKey, TEXT_LIMIT.id);
    const candidate = byKey.get(key);
    if (!candidate || decided.has(key)) invalid(`operation does not identify a unique candidate: ${key}`);
    decided.add(key);
    const ids = strings(priorIds, LIMIT, TEXT_LIMIT.id);
    const expected = candidate.replace ? "superseded" : candidate.priorIds.length ? "merged" : "added";
    if (action !== expected || ids.length !== candidate.priorIds.length ||
        ids.some((id) => !candidate.priorIds.includes(id))) invalid(`invalid prior-entry evidence for ${key}`);
    for (const id of ids) {
      const prior = scoped.get(id);
      if (!prior || claimed.has(id)) invalid(`prior entry is missing or claimed twice: ${id}`);
      claimed.add(id);
      if (action === "merged" && claimKey(prior) !== claimKey(candidate.entry)) {
        invalid(`unrelated or differently scoped merge for ${key}`);
      }
    }
  }

  const revisions = { ...snapshot.revisions };
  const updated = new Map(scoped);
  for (const candidate of candidates) {
    const priors = candidate.priorIds.map((id) => scoped.get(id)!);
    const primary = candidate.replace ? undefined : priors[0];
    const id = primary?.id ?? candidate.entry.id;
    if (!primary && updated.has(id)) invalid(`new record already exists: ${id}`);
    const history = primary ? priors : [];
    const evidenceIds = uniqueEvidence([...history.flatMap((entry) => entry.evidence), ...candidate.entry.evidence], evidence);
    const status = history.some((entry) => entry.status === "disputed") ? "disputed" :
      history.some((entry) => entry.status === "review") ? "review" : candidate.entry.status;
    const links = mergeLinks([
      ...history.flatMap((entry) => entry.links ?? []), ...(candidate.entry.links ?? []),
      ...(candidate.replace ? priors.map((entry): Link => ({
        to: entry.id, rel: "supersedes", verified: true, evidence: candidate.entry.evidence,
      })) : []),
    ]);
    updated.set(id, {
      ...candidate.entry, ...primary, id, status, evidence: evidenceIds, links,
      ...(candidate.entry.updatedAt === undefined ? {} : { updatedAt: candidate.entry.updatedAt }),
      tags: [...new Set([...history.flatMap((entry) => entry.tags ?? []), ...(candidate.entry.tags ?? [])])],
      meta: { ...primary?.meta, ...candidate.entry.meta },
    });
    for (const sourceId of candidate.sourceIds) {
      revisions[sourceId] = id;
      updated.delete(sourceId);
    }
    for (const prior of priors) {
      if (prior.id === id) continue;
      revisions[prior.id] = id;
      if (candidate.replace) {
        updated.set(prior.id, { ...prior, status: "superseded", meta: { ...prior.meta, supersededBy: id } });
      } else {
        updated.delete(prior.id);
      }
    }
  }

  const currentId = (id: string) => updated.has(id) ? id : revisions[id];
  const entries = [...updated.values()].map((entry) => {
    if (!entry.links?.some((link) => !updated.has(link.to))) return entry;
    const links = entry.links.flatMap((link) => {
      const to = currentId(link.to);
      return to && updated.has(to) && to !== entry.id ? [{ ...link, to }] : [];
    });
    return { ...entry, links: mergeLinks(links) };
  });
  return { ...snapshot, entries, revisions };
}
