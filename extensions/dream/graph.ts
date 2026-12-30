import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { MultiDirectedGraph } from "graphology";
import type { Entry, Relation, Scope, Snapshot } from "./contracts.ts";
import { atomicWrite, readJson, withLock } from "./disk.ts";
import { redact } from "./ingest.ts";
import { renderGraphHtml } from "./graph-view-html.ts";

const FORMAT = 1;
const DISPLAY_LIMIT = 180;
const DISPLAY_EDGES = 600;
const relations: Record<Relation, true> = {
  related_to: true, depends_on: true, solves: true, contradicts: true, derived_from: true, supersedes: true,
};
const codePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;

export interface GraphNode {
  title: string;
  kind: Exclude<Entry["kind"], "profile">;
  status: Entry["status"];
  evidence: string[];
  lastVerified: number | null;
  weight: number;
}

export interface GraphEdge {
  relation: Relation;
  verified: boolean;
  weight: number;
  evidence: string[];
}

export type IndexedGraph = MultiDirectedGraph<GraphNode, GraphEdge>;
type EdgeRow = GraphEdge & { source: string; target: string };

interface GraphIndex {
  format: number;
  scope: Scope;
  version: string | null;
  nodes: [string, GraphNode][];
  edges: EdgeRow[];
}

export type GraphViewData = Omit<GraphIndex, "format"> & { totalNodes: number; totalEdges: number };

export function memoryInScope(entry: Entry, scope: Scope): entry is Entry & { kind: GraphNode["kind"] } {
  return entry.kind !== "profile" && entry.meta?.private !== true && entry.meta?.profileOnly !== true &&
    codePattern.test(entry.id) && (scope === "project" || entry.meta?.shareable === true);
}

export function evidenceCodes(values: readonly string[], limit: number): string[] {
  const codes = new Set<string>();
  for (const value of values) {
    if (codePattern.test(value)) codes.add(value);
    if (codes.size >= limit) break;
  }
  return [...codes];
}

function verifiedEndpoint(entry: Entry): boolean {
  return entry.kind !== "candidate" && entry.status !== "candidate" && entry.status !== "review" &&
    entry.status !== "disputed" && entry.evidence.length > 0;
}

function verifiedTime(entry: Entry): number | null {
  const time = entry.meta?.lastVerifiedAt;
  return typeof time === "number" && Number.isFinite(time) && time > 0 && time < 8.64e15 ? time : null;
}

function buildIndex(scope: Scope, snapshot: Snapshot): GraphIndex {
  const graph: IndexedGraph = new MultiDirectedGraph({ allowSelfLoops: false });
  const byId = new Map<string, Entry>();
  for (const entry of snapshot.entries) {
    if (!memoryInScope(entry, scope)) continue;
    byId.set(entry.id, entry);
    const evidence = evidenceCodes(entry.evidence, 5);
    graph.addNode(entry.id, {
      title: redact(entry.title).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 120) || "Untitled memory",
      kind: entry.kind,
      status: entry.status,
      evidence,
      lastVerified: verifiedTime(entry),
      weight: (entry.status === "active" ? 2 : 0) + Math.min(4, evidence.length),
    });
  }
  for (const [source, entry] of byId) {
    for (const link of entry.links ?? []) {
      const target = byId.get(link.to);
      if (!target || target.id === source || !Object.hasOwn(relations, link.rel)) continue;
      const evidence = evidenceCodes(link.evidence ?? entry.evidence, 5);
      const verified = link.verified === true && evidence.length > 0 && verifiedEndpoint(entry) && verifiedEndpoint(target);
      const weight = typeof link.weight === "number" && Number.isFinite(link.weight) ? Math.max(0, Math.min(1, link.weight)) : 1;
      const key = JSON.stringify([source, link.to, link.rel]);
      if (!graph.hasEdge(key)) {
        graph.addDirectedEdgeWithKey(key, source, link.to, { relation: link.rel, verified, weight, evidence });
      } else {
        const former = graph.getEdgeAttributes(key);
        const merged = former.verified === verified
          ? { ...former, weight: Math.max(former.weight, weight), evidence: evidenceCodes([...former.evidence, ...evidence], 5) }
          : verified ? { relation: link.rel, verified, weight, evidence } : former;
        graph.replaceEdgeAttributes(key, merged);
      }
    }
  }
  const nodes: GraphIndex["nodes"] = [];
  graph.forEachNode((id, attributes) => nodes.push([id, attributes]));
  const edges: EdgeRow[] = [];
  graph.forEachEdge((_id, attributes, source, target) => edges.push({ source, target, ...attributes }));
  edges.sort((a, b) => Number(b.verified) - Number(a.verified) || b.weight - a.weight);
  return { format: FORMAT, scope, version: snapshot.version, nodes, edges };
}

export async function currentGraphVersion(directory: string): Promise<string | null> {
  try { return (await readFile(join(directory, "CURRENT"), "utf8")).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function rebuildGraph(directory: string, scope: Scope, snapshot: Snapshot, check?: () => void): Promise<void> {
  check?.();
  const content = JSON.stringify(buildIndex(scope, snapshot));
  await mkdir(directory, { recursive: true });
  await withLock(join(directory, ".publish.lock"), async () => {
    if (await currentGraphVersion(directory) === snapshot.version) await atomicWrite(join(directory, "graph.json"), content, check);
  });
}

export async function readGraph(directory: string, scope: Scope, snapshot: Snapshot): Promise<IndexedGraph | null> {
  try {
    const index = await readJson<GraphIndex>(join(directory, "graph.json"));
    if (!index || index.format !== FORMAT || index.scope !== scope || index.version !== snapshot.version ||
        !Array.isArray(index.nodes) || !Array.isArray(index.edges)) return null;
    const allowed = new Set(snapshot.entries.filter(entry => memoryInScope(entry, scope)).map(entry => entry.id));
    if (allowed.size !== index.nodes.length) return null;
    const graph: IndexedGraph = new MultiDirectedGraph({ allowSelfLoops: false });
    for (const [id, attributes] of index.nodes) {
      if (!allowed.has(id)) return null;
      graph.addNode(id, attributes);
    }
    for (const edge of index.edges) {
      if (!Object.hasOwn(relations, edge.relation) || typeof edge.verified !== "boolean" || !Number.isFinite(edge.weight) ||
          edge.weight < 0 || edge.weight > 1 || !Array.isArray(edge.evidence)) return null;
      graph.addDirectedEdgeWithKey(JSON.stringify([edge.source, edge.target, edge.relation]), edge.source, edge.target, edge);
    }
    return graph;
  } catch { return null; }
}

export async function exportGraph(directory: string, scope: Scope, snapshot: Snapshot, check?: () => void): Promise<string> {
  check?.();
  const index = buildIndex(scope, snapshot);
  const byId = new Map(snapshot.entries.map(entry => [entry.id, entry.updatedAt ?? 0]));
  const degree = new Map<string, number>();
  for (const edge of index.edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  const visible = index.nodes.length > DISPLAY_LIMIT ? index.nodes.sort(([a, first], [b, second]) =>
    Number(second.status === "active") - Number(first.status === "active") || (byId.get(b) ?? 0) - (byId.get(a) ?? 0) ||
    (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || a.localeCompare(b)).slice(0, DISPLAY_LIMIT) : index.nodes;
  const selected = new Set(visible.map(([id]) => id));
  const edges = index.edges.filter(edge => selected.has(edge.source) && selected.has(edge.target)).slice(0, DISPLAY_EDGES);
  const html = await renderGraphHtml({ scope, version: index.version, nodes: visible, edges,
    totalNodes: index.nodes.length, totalEdges: index.edges.length });
  const path = join(directory, "graph.html");
  await mkdir(directory, { recursive: true });
  const published = await withLock(join(directory, ".publish.lock"), async () => {
    if (await currentGraphVersion(directory) !== snapshot.version) throw new Error("Dream graph version changed; export again.");
    await atomicWrite(path, html, check);
    return path;
  });
  if (!published) throw new Error("Dream memory is being published; export the graph again.");
  return published;
}
