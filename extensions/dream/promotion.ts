// Ranking and dedupe adapted from OpenClaw v2026.12.20 (MIT): short-term-promotion.ts,
// short-term-promotion-utils.ts, dreaming-consolidation-candidates.ts and dreaming-snippet-dedupe.ts.
import type { BatchInput, Entry, Evidence } from "./contracts.ts";

const DAY = 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 14;
const WEIGHTS = { frequency: .24, relevance: .30, diversity: .15, recency: .15, consolidation: .10, conceptual: .06 };
const clamp = (value: number) => Math.max(0, Math.min(1, value));
export const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const normalize = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();
export const terms = (value: string) => new Set(normalize(value).match(/\p{Script=Han}|[\p{L}\p{N}_]+/gu) ?? []);
export const sameConditions = (a: Entry, b: Entry) => normalize(a.conditions ?? "") === normalize(b.conditions ?? "");
export const claimKey = (entry: Entry) => JSON.stringify([
  entry.kind, normalize(entry.body), normalize(entry.conditions ?? ""), entry.meta?.specialCase === true,
]);

export function taskOverlap(a: Entry, b: Entry): number {
  const other = terms(`${b.title} ${b.tags?.join(" ") ?? ""}`);
  let matches = 0;
  for (const token of terms(`${a.title} ${a.tags?.join(" ") ?? ""}`)) {
    if (other.has(token)) matches++;
  }
  return matches;
}

export const independentKey = (evidence: Evidence) => evidence.executionId ?? evidence.id;

export interface EvidenceResolution {
  roots: Map<string, Evidence>;
  invalid: boolean;
}

export interface EvidenceIndex {
  records: ReadonlyMap<string, Evidence>;
  resolve(ids: readonly string[]): EvidenceResolution;
}

export function evidenceIndex(batch: BatchInput): EvidenceIndex {
  const records = new Map<string, Evidence>();
  const revoked = new Set<string>();
  const add = (evidence: Evidence) => {
    const prior = records.get(evidence.id);
    if (evidence.revoked) revoked.add(independentKey(evidence));
    if (!prior || evidence.revoked || (!prior.revoked && evidence.time > prior.time)) {
      records.set(evidence.id, evidence);
    }
  };
  // Historical roots are prepared by the host, not supplied by a proposal.
  const historical = batch.data?.evidence as readonly Evidence[] | undefined;
  for (const evidence of historical ?? []) add(evidence);
  for (const turn of batch.turns) for (const evidence of turn.evidence) add(evidence);
  const resolutions = new WeakMap<readonly string[], EvidenceResolution>();
  function resolve(ids: readonly string[]) {
    const cached = resolutions.get(ids);
    if (cached) return cached;
    const roots = new Map<string, Evidence>();
    const visiting = new Set<string>();
    const checked = new Set<string>();
    let invalid = false;
    const visit = (id: string) => {
      if (checked.has(id)) return;
      const evidence = records.get(id);
      if (!evidence || visiting.has(id) || evidence.profileOnly || revoked.has(independentKey(evidence))) {
        invalid = true;
        return;
      }
      visiting.add(id);
      if (evidence.source === "derived" || evidence.derivedFrom?.length) {
        if (!evidence.derivedFrom?.length) invalid = true;
        for (const parent of evidence.derivedFrom ?? []) visit(parent);
      } else if (evidence.source === "user" || evidence.source === "tool" || evidence.source === "snapshot") {
        const key = independentKey(evidence);
        const previous = roots.get(key);
        if (!previous || evidence.time > previous.time ||
            (evidence.time === previous.time && compareId(evidence.id, previous.id) < 0)) roots.set(key, evidence);
      }
      visiting.delete(id);
      checked.add(id);
    };
    for (const id of ids) visit(id);
    const resolution = { roots, invalid };
    resolutions.set(ids, resolution);
    return resolution;
  }
  return { records, resolve };
}

export function hasObservation(roots: Iterable<Evidence>, specialCase: boolean): boolean {
  for (const root of roots) {
    if (root.source === "tool" || root.source === "snapshot") return true;
    if (root.source !== "user") continue;
    if (root.correction || /\b(?:I|we) (?:confirmed|observed|verified|measured|tested|reproduced|found|saw|got|got back|received)\b|(?:确认|验证|实测|测得|复现|发现|结果是)/iu.test(root.text)) return true;
    if (specialCase && /\b(?:this time|for this (?:run|turn|task)|just this once)\b|(?:这次|这回|本次|这一轮|这轮|只在本轮)/iu.test(root.text)) return true;
  }
  return false;
}

// Same half-life function as short-term-promotion-utils.ts:471–479.
function calculateRecencyComponent(ageDays: number, halfLifeDays: number): number {
  if (!Number.isFinite(ageDays) || ageDays < 0) return 1;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 1;
  const lambda = Math.LN2 / halfLifeDays;
  return Math.exp(-lambda * ageDays);
}

function consolidationComponent(days: Set<number>, groundedCount: number): number {
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length < 2) return Math.max(sorted.length ? .2 : 0, clamp(groundedCount / 3));
  const spacing = clamp(Math.log1p(sorted.length - 1) / Math.log1p(4));
  const span = clamp((sorted.at(-1)! - sorted[0]!) / 7);
  const spacedEvidence = clamp(.55 * spacing + .45 * span);
  return Math.max(spacedEvidence, clamp(groundedCount / 3));
}

export function rankCandidates(entries: readonly Entry[], evidence: EvidenceIndex, now: number): Entry[] {
  const ranked = entries.map((entry) => {
    const { roots, invalid } = evidence.resolve(entry.evidence);
    let last = 0;
    let grounded = 0;
    let correction = false;
    const tasks = new Set<string>();
    const days = new Set<number>();
    for (const root of roots.values()) {
      last = Math.max(last, root.time);
      days.add(Math.floor(root.time / DAY));
      tasks.add(root.taskId);
      if (root.source === "tool" || root.source === "snapshot") grounded++;
      if (root.source === "user" && root.correction) correction = true;
    }
    const frequency = clamp(Math.log1p(roots.size) / Math.log1p(10));
    const relevance = roots.size && !invalid ? .5 + .5 * (grounded / roots.size) : 0;
    const diversity = clamp(tasks.size / 5);
    const recency = calculateRecencyComponent(Math.max(0, (now - last) / DAY), HALF_LIFE_DAYS);
    const consolidation = consolidationComponent(days, grounded);
    const conceptual = clamp((entry.tags?.length ?? 0) / 6);
    const score = WEIGHTS.frequency * frequency + WEIGHTS.relevance * relevance + WEIGHTS.diversity * diversity +
      WEIGHTS.recency * recency + WEIGHTS.consolidation * consolidation + WEIGHTS.conceptual * conceptual;
    return { entry, score, correction, topic: normalize(entry.tags?.[0] ?? entry.title) };
  }).sort((a, b) => Number(b.correction) - Number(a.correction) || b.score - a.score || compareId(a.entry.id, b.entry.id));
  // First pass exposes each available topic before filling remaining slots with same-topic work.
  const topics = new Set<string>();
  const distinct: Entry[] = [];
  const repeated: Entry[] = [];
  for (const row of ranked) {
    (row.correction || !topics.has(row.topic) ? distinct : repeated).push(row.entry);
    topics.add(row.topic);
  }
  return distinct.concat(repeated);
}

export function uniqueEvidence(ids: readonly string[], evidence: EvidenceIndex): string[] {
  const seen = new Set<string>();
  return ids.filter((id) => {
    const record = evidence.records.get(id);
    const key = record ? independentKey(record) : id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
