import type { Entry, Scope, Snapshot } from "./contracts.ts";
import { currentGraphVersion, evidenceCodes, memoryInScope, readGraph } from "./graph.ts";
import type { IndexedGraph } from "./graph.ts";
import { redact } from "./ingest.ts";
import { readSnapshot } from "./memory.ts";

const STOPS = /^(?:a|an|and|are|can|check|could|debug|do|explain|for|from|how|i|if|in|investigate|is|me|of|on|or|please|should|that|the|this|to|we|what|when|where|whether|which|why|with|would|you|your|的|了|是|在|为|按|给|与|和|或|这|条|如何|怎么|怎样|可以|一下|这个|这次|一个|请问|帮我|什么|是否|现在|我们|需要)$/u;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const platformWords = /\b(?:windows|macos|darwin|linux|freebsd)\b|视窗|麒麟/giu;
const versions = /([a-z][a-z\d_.-]{1,35})\s+(?:version\s+|版本\s*)?v?(\d+\.\d+(?:\.\d+)*)/giu;
const CONTEXT_BYTES = 3800;
const ENTRY_BYTES = 1200;
const MAX_ROWS = 6;
const MAX_SEEDS = 8;
const MAX_VISITS = 96;
const DECAY = 0.7;
const visibleNegations = ["not ", "never ", "no need to ", "不要", "不应", "不能", "切勿"];

type Boundary = "verified" | "review" | "unknown" | "pitfall";
type Distance = 0 | 1 | 2;
type Hit = { scope: Scope; entry: Entry; score: number; special: boolean; hops: Distance; check?: string; boundary?: Boundary };
type Frontier = { id: string; score: number; depth: 0 | 1 };

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (isWordLike && (segment.length > 1 || /\p{Script=Han}/u.test(segment)) && !STOPS.test(segment)) result.add(segment);
  }
  return result;
}

function matchScore(goal: string, query: Set<string>, field: string, heading = false): number {
  if (!field || query.size === 0) return 0;
  const fieldTerms = terms(field);
  let matches = 0;
  let words = 0;
  for (const term of fieldTerms) {
    if (!query.has(term)) continue;
    matches++;
    if (term.length > 1) words++;
  }
  const coverage = matches / query.size;
  if (field.length >= 4 && (goal === field || (fieldTerms.size > 1 && ` ${goal} `.includes(` ${field} `)))) {
    return 1 + coverage;
  }
  if (query.size === 1 || (matches >= 2 && coverage >= 0.38)) return coverage;
  // A full bug report can cover most of a heading without the reverse being true.
  if (heading && words >= 3 && matches / fieldTerms.size >= 0.6) return 0.5 * matches / fieldTerms.size;
  return 0;
}

function relevance(goal: string, query: Set<string>, entry: Entry): number {
  const title = normalize(entry.title);
  const tags = entry.tags ?? [];
  let score = matchScore(goal, query, title, true);
  for (const tag of tags) score = Math.max(score, 1.2 * matchScore(goal, query, normalize(tag), true));
  if (tags.length) score = Math.max(score, matchScore(goal, query, normalize([title, ...tags].join(" ")), true));
  if (score > 0) return score;
  const prose = matchScore(goal, query, normalize(`${entry.body.slice(0, 1000)} ${entry.conditions ?? ""}`));
  return query.size === 1 ? prose * 0.35 : prose >= 0.55 ? prose * 0.45 : 0;
}

function conditionConflict(query: string, condition: string): boolean {
  const canonicalPlatform = (platform: string) => platform === "darwin" ? "macos" : platform === "视窗" ? "windows" : platform;
  const wantedPlatforms = new Set(Array.from(query.matchAll(platformWords), m => canonicalPlatform(m[0].toLowerCase())));
  const recordedPlatforms = Array.from(condition.matchAll(platformWords), m => canonicalPlatform(m[0].toLowerCase()));
  if (wantedPlatforms.size && recordedPlatforms.length && !recordedPlatforms.some(platform => wantedPlatforms.has(platform))) return true;
  const recordedVersions = new Map(Array.from(condition.toLowerCase().matchAll(versions), m => [m[1], m[2]]));
  for (const [, name, version] of query.toLowerCase().matchAll(versions)) {
    if (!name || !version) continue;
    const from = recordedVersions.get(name);
    if (from && from !== version && !from.startsWith(`${version}.`) && !version.startsWith(`${from}.`)) return true;
  }
  return false;
}

function matchesException(query: Set<string>, condition: string): boolean {
  const required = terms(normalize(condition));
  let overlap = 0;
  for (const term of required) if (query.has(term)) overlap++;
  return required.size > 0 && overlap >= Math.min(2, required.size) && overlap / required.size >= 0.7;
}

function boundaryOf(entry: Entry): Boundary | undefined {
  const value = entry.meta?.boundary;
  if (entry.kind === "meta" && (value === "verified" || value === "review" || value === "unknown" || value === "pitfall")) return value;
  return undefined;
}

function checkOf(entry: Entry): string | undefined {
  const value = entry.meta?.check;
  return typeof value === "string" && value.trim() ? value : undefined;
}

async function scopeHits(directory: string, scope: Scope, input: string, goal: string, query: Set<string>, hops: 1 | 2): Promise<Hit[]> {
  const snapshot = await readSnapshot(directory);
  if (snapshot.version === null) return [];
  const cached = await readGraph(directory, scope, snapshot);
  const hits = findHits(snapshot, scope, input, goal, query, cached, hops);
  return await currentGraphVersion(directory) === snapshot.version ? hits : [];
}

function findHits(snapshot: Snapshot, scope: Scope, input: string, goal: string, query: Set<string>, graph: IndexedGraph | null, hops: 1 | 2): Hit[] {
  const entries = new Map<string, Entry>();
  const review = new Map<string, string>();
  for (const entry of snapshot.entries) {
    if (!memoryInScope(entry, scope) || entry.kind === "candidate" || !entry.evidence.length ||
        (entry.status !== "active" && entry.status !== "review")) continue;
    entries.set(entry.id, entry);
    const boundary = boundaryOf(entry);
    const check = checkOf(entry);
    if ((boundary === "review" || boundary === "unknown") && check) {
      for (const link of entry.links ?? []) {
        if (link.rel === "related_to" && link.verified) review.set(link.to, check);
      }
    }
  }

  const matches = new Map<string, Hit>();
  function admit(entry: Entry, score: number, distance: Distance): Hit | undefined {
    const tight = entry.conditions ?? "";
    const special = entry.meta?.specialCase === true;
    const incompatible = tight !== "" && conditionConflict(input, tight);
    if (special && (incompatible || !matchesException(query, tight))) return undefined;
    const boundary = boundaryOf(entry);
    const check = checkOf(entry);
    const outdated = review.get(entry.id);
    const hit: Hit = { scope, entry, score, special, hops: distance };
    if (entry.kind === "meta") {
      if (!boundary || !check) return undefined;
      hit.boundary = boundary;
      hit.check = check;
    } else if (entry.status === "review" || incompatible || outdated) {
      hit.boundary = "review";
      hit.check = check ?? outdated ?? "Verify the current environment and the recorded conditions before applying this experience.";
    }
    return hit;
  }

  for (const entry of entries.values()) {
    const score = relevance(goal, query, entry);
    if (score === 0) continue;
    const hit = admit(entry, score, 0);
    if (hit) matches.set(entry.id, hit);
  }
  if (!graph || !matches.size) return [...matches.values()];
  const seeds = [...matches.values()].filter(hit => hit.entry.status === "active" && !hit.check && !hit.special)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id)).slice(0, MAX_SEEDS);
  const queue: Frontier[] = seeds.map(hit => ({ id: hit.entry.id, score: hit.score, depth: 0 }));
  const expansionScores = new Map(queue.map(item => [item.id, item.score]));
  let visits = 0;
  for (let i = 0; i < queue.length && visits < MAX_VISITS; i++) {
    const next = queue[i];
    if (!next || (next.depth === 1 && next.score < (expansionScores.get(next.id) ?? 0))) continue;
    for (const inbound of [false, true]) {
      const edges = inbound ? graph.inboundEdgeEntries(next.id) : graph.outboundEdgeEntries(next.id);
      let examined = 0;
      for (const { attributes, source, target } of edges) {
        if (++examined > 12 || ++visits > MAX_VISITS) break;
        const rel = attributes.relation;
        if (!attributes.verified || (rel !== "related_to" && rel !== (inbound ? "solves" : "depends_on"))) continue;
        const origin = entries.get(source);
        const candidate = entries.get(inbound ? source : target);
        if (!origin || !candidate || origin.status !== "active" || candidate.status !== "active" || review.has(candidate.id)) continue;
        const original = origin.links?.find(link => link.to === target && link.rel === rel && link.verified &&
          (link.evidence ?? origin.evidence).length > 0);
        if (!original) continue;
        const weight = typeof original.weight === "number" && Number.isFinite(original.weight) ? Math.min(1, original.weight) : 1;
        const score = next.score * Math.min(weight, attributes.weight) * DECAY;
        if (score < 0.18) continue;
        const hit = admit(candidate, score, next.depth === 0 ? 1 : 2);
        if (!hit) continue;
        if (score > (matches.get(candidate.id)?.score ?? 0)) matches.set(candidate.id, hit);
        if (hops === 2 && next.depth === 0 && !hit.check && !hit.special && score > (expansionScores.get(candidate.id) ?? 0)) {
          expansionScores.set(candidate.id, score);
          queue.push({ id: candidate.id, score, depth: 1 });
        }
      }
    }
  }
  return [...matches.values()];
}

const esc: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" };

function dataText(value: string, max: number): string {
  return redact(value.slice(0, 1600)).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

export async function recallMemory(projectDirectory: string, globalDirectory: string, query: string, visible = "", hops: 1 | 2 = 2): Promise<string[]> {
  const input = query.slice(0, 1200);
  const goal = normalize(input);
  const queryTerms = terms(goal);
  if (!queryTerms.size) return [];
  const results = await Promise.all([
    scopeHits(projectDirectory, "project", input, goal, queryTerms, hops).catch((): Hit[] => []),
    scopeHits(globalDirectory, "global", input, goal, queryTerms, hops).catch((): Hit[] => []),
  ]);
  const hits = results.flat().sort((a, b) => Number(a.special) - Number(b.special) || b.score - a.score ||
    Number(a.scope === "global") - Number(b.scope === "global") || a.entry.id.localeCompare(b.entry.id));
  const visibleText = visible.slice(0, 24000);
  const known = ` ${normalize(visibleText)} `;
  const rows: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const { scope, entry, special, check: savedCheck, boundary: savedBoundary, hops: distance } of hits) {
    const reference = `${scope}:${entry.id}`;
    const historical = normalize(entry.body);
    const recorded = normalize(entry.conditions ?? "");
    const conditionKnown = !recorded || known.includes(` ${recorded} `);
    const evidence = evidenceCodes(entry.evidence, 3);
    if (!evidence.length) continue;
    const mentioned = visibleText.includes(`[${reference}]`) || evidence.some(id => visibleText.includes(`[${id}]`));
    const duplicate = mentioned || !!historical && known.includes(` ${historical} `);
    const visibleConflict = !savedCheck && historical.length >= 8 && visibleNegations.some(prefix => known.includes(` ${prefix}${historical} `));
    const check = visibleConflict ? "Visible host context negates the historical statement. Check the difference before applying it." : savedCheck;
    const boundary = visibleConflict ? "review" : savedBoundary;
    if (duplicate && conditionKnown && !check) continue;
    if (check && known.includes(` ${normalize(check)} `)) continue;
    const signature = `${scope}\0${check ? normalize(check) : historical}\0${recorded}`;
    if (seen.has(signature)) continue;
    const payload = {
      kind: entry.kind,
      status: boundary === "review" || boundary === "unknown" ? "review" : entry.status,
      hops: distance,
      ...(!duplicate || check ? { title: boundary === "review" && entry.kind !== "meta" ? "Verify applicability" : dataText(entry.title, 100) } : {}),
      evidence,
      ...(recorded && (!duplicate || !conditionKnown) ? { conditions: dataText(entry.conditions ?? "", 130) } : {}),
      ...(check ? { boundary, check: dataText(check, 220) } : duplicate ? { supplement: "Applicability only" } : { history: dataText(entry.body, 270) }),
      ...(special ? { specialCase: "Past exception, not a standing preference" } : {}),
    };
    const encoded = JSON.stringify(payload).replace(/[<>&]/g, char => esc[char] ?? "");
    const row = `<dream-memory>[${reference}] ${encoded}</dream-memory>`;
    const size = Buffer.byteLength(row) + (rows.length ? 1 : 0);
    if (size > ENTRY_BYTES || bytes + size > CONTEXT_BYTES) continue;
    rows.push(row);
    seen.add(signature);
    bytes += size;
    if (rows.length === MAX_ROWS) break;
  }
  return rows;
}
