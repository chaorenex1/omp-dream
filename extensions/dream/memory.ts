import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Entry, Kind, Snapshot, Stage } from "./contracts.ts";
import { atomicWrite, syncDirectory, withLock } from "./disk.ts";

export interface ProjectMemory {
  readonly id: string;
  readonly directory: string;
}

export async function projectMemory(cwd: string, agentDir: string): Promise<ProjectMemory> {
  // Profile workers also load this file without the host's module resolver.
  const { sessionDirForCwd } = await import("@oh-my-pi/pi-coding-agent/session/session-paths");
  const root = await realpath(cwd);
  const id = createHash("sha256").update(root).digest("hex");
  const projects = join(agentDir, "dreams", "projects");
  const name = basename(sessionDirForCwd(root, projects));
  // Leave space for a collision suffix when a deeply nested cwd exceeds NAME_MAX.
  const bucket = Buffer.byteLength(name) <= 240 ? name : Buffer.from(name).subarray(0, 240).toString().replace(/\uFFFD$/, "");
  return { id, directory: join(projects, bucket) };
}

function projectOwner(directory: string): string | null {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error(`Dream 项目目录无效：${directory}`);
  const marker = join(directory, ".project-id");
  if (!lstatSync(marker, { throwIfNoEntry: false })) return "";
  const owner = readFileSync(marker, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error(`Dream 项目标识无效：${directory}`);
  return owner;
}

// Settings changes are synchronous. Claim the bucket before any capture or recall can run.
export function openProjectMemory({ id, directory: base }: ProjectMemory): ProjectMemory {
  const projects = dirname(base);
  const legacy = join(projects, id);
  mkdirSync(projects, { recursive: true });
  for (let index = 1; ; index++) {
    // OMP flattens both a/b and a-b to the same name. Never share their memory.
    const directory = index === 1 ? base : `${base}-${index}`;
    const owner = projectOwner(directory);
    if (owner !== null && owner !== id) {
      if (!owner) throw new Error(`Dream 项目目录归属不明：${directory}`);
      continue;
    }
    const old = projectOwner(legacy);
    if (owner === id) {
      if (old !== null) throw new Error(`Dream 新旧项目目录同时存在，未合并：${directory}`);
      return { id, directory };
    }
    if (old && old !== id) throw new Error(`Dream 旧项目目录归属不符：${legacy}`);
    const source = old === null ? mkdtempSync(join(projects, ".init-")) : legacy;
    try {
      if (!old) writeFileSync(join(source, ".project-id"), `${id}\n`, { flag: "wx", mode: 0o600 });
      renameSync(source, directory);
      return { id, directory };
    } catch (error) {
      if (old === null) rmSync(source, { recursive: true, force: true });
      if (projectOwner(directory) === null) throw error;
      // Another OMP process claimed this name first. Resolve its owner again.
      index--;
    }
  }
}

function absent(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return null;
}

const VERSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;

async function readCurrent(directory: string): Promise<string | null> {
  const pointer = await readFile(join(directory, "CURRENT"), "utf8").catch(absent);
  const version = pointer?.trim() ?? null;
  if (version !== null && !VERSION.test(version)) throw new Error("CURRENT 版本标识无效");
  return version;
}

export async function readStatus({ directory }: ProjectMemory) {
  const [version, files] = await Promise.all([
    readCurrent(directory),
    readdir(join(directory, "inbox"), { withFileTypes: true }).catch(absent),
  ]);
  let inboxFiles = 0;
  if (files) {
    for (const file of files) {
      if (file.isFile()) inboxFiles++;
    }
  }
  return { version, inboxFiles };
}

const FILES = {
  candidate: "CANDIDATES",
  fact: "MEMORY",
  profile: "PROFILE",
  lesson: "LESSONS",
  reflection: "REFLECTION",
  meta: "META",
} satisfies Record<Kind, string>;
const KINDS = Object.keys(FILES) as Kind[];
const STAGES: Stage[] = ["profile", "light", "deep", "learn", "review", "weekly"];
const STATUSES = { candidate: true, active: true, disputed: true, superseded: true, archived: true, review: true };
const RELATIONS = { related_to: true, depends_on: true, solves: true, contradicts: true, derived_from: true, supersedes: true };
const MARKER = "<!-- dream:entry -->";

type VersionedSnapshot = Snapshot & { version: string };

interface State extends Omit<VersionedSnapshot, "entries"> {
  writtenAt: number;
  rollbackFrom?: string;
}

export interface ProfileRevocations {
  ids: string[];
  evidence: string[];
}

function empty(): Snapshot {
  return { version: null, previous: null, runId: null, stage: null, entries: [], consumed: {}, suppressed: [], revisions: {}, meta: {} };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0);
}

function validateState(state: State, version: string): void {
  const versionId = (id: unknown) => typeof id === "string" && VERSION.test(id);
  if (!state || state.version !== version || (state.previous !== null && !versionId(state.previous)) ||
    (state.rollbackFrom !== undefined && !versionId(state.rollbackFrom)) || !Number.isFinite(state.writtenAt) ||
    (state.runId === null ? state.stage !== null : typeof state.runId !== "string" || !state.runId || !state.stage || !STAGES.includes(state.stage)) ||
    !object(state.consumed) || Object.entries(state.consumed).some(([stage, values]) => !STAGES.includes(stage as Stage) || !ids(values)) ||
    !ids(state.suppressed) || !object(state.revisions) || Object.values(state.revisions).some(value => typeof value !== "string") ||
    !object(state.meta)) {
    throw new Error(`Invalid Dream snapshot state: ${version}`);
  }
}

async function stateAt(directory: string, version: string): Promise<State | null> {
  const text = await readFile(join(directory, "versions", version, "state.json"), "utf8").catch(absent);
  if (text === null) return null;
  const state = JSON.parse(text) as State;
  validateState(state, version);
  return state;
}

async function requireState(directory: string, version: string): Promise<State> {
  const state = await stateAt(directory, version);
  if (!state) throw new Error(`Missing Dream snapshot state: ${version}`);
  return state;
}

const TITLE_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\r": "&#13;", "\n": "&#10;" };
const TITLE_TEXT = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#13;": "\r", "&#10;": "\n" };

function renderEntry({ title, body, ...metadata }: Entry): string {
  const heading = title.replace(/[&<>\r\n]/g, char => TITLE_ENTITIES[char as keyof typeof TITLE_ENTITIES]);
  const json = JSON.stringify(metadata).replace(/[<>]/g, char => char === "<" ? "\\u003c" : "\\u003e");
  const quoted = body.replace(/(^|\n)(\\*)(<!-- dream:entry -->)(?=\n|$)/g, "$1\\$2$3");
  return `${MARKER}\n## ${heading}\n<!-- ${json} -->\n${quoted}\n`;
}

function parseEntries(text: string, kind: Kind): Entry[] {
  const blocks = text.slice(0, -1).split(`\n${MARKER}\n`);
  const bad = () => new Error(`Invalid Dream Markdown: ${FILES[kind]}.md`);
  if (!text.endsWith("\n") || blocks.shift() !== `# ${FILES[kind]}`) throw bad();
  return blocks.map(block => {
    const endTitle = block.indexOf("\n");
    const endMeta = block.indexOf("\n", endTitle + 1);
    const comment = block.slice(endTitle + 1, endMeta);
    if (!block.startsWith("## ") || endTitle < 0 || endMeta < 0 || !comment.startsWith("<!-- ") || !comment.endsWith(" -->")) throw bad();
    const metadata = JSON.parse(comment.slice(5, -4)) as Omit<Entry, "title" | "body">;
    if (metadata?.kind !== kind) throw bad();
    return {
      ...metadata,
      title: block.slice(3, endTitle).replace(/&(?:amp|lt|gt|#13|#10);/g, entity => TITLE_TEXT[entity as keyof typeof TITLE_TEXT]),
      body: block.slice(endMeta + 1).replace(/(^|\n)\\(\\*<!-- dream:entry -->)(?=\n|$)/g, "$1$2"),
    };
  });
}

function validateEntries(entries: Entry[]): void {
  const targets = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !entry.id || targets.has(entry.id) ||
      !Object.hasOwn(FILES, entry.kind) || !Object.hasOwn(STATUSES, entry.status) ||
      typeof entry.title !== "string" || typeof entry.body !== "string" || !ids(entry.evidence) ||
      (entry.conditions !== undefined && typeof entry.conditions !== "string") ||
      (entry.tags !== undefined && !ids(entry.tags)) ||
      (entry.updatedAt !== undefined && !Number.isFinite(entry.updatedAt)) ||
      (entry.meta !== undefined && !object(entry.meta))) {
      throw new Error("Invalid or duplicate Dream entry");
    }
    targets.add(entry.id);
  }
  for (const entry of entries) {
    if (entry.links !== undefined && (!Array.isArray(entry.links) || entry.links.some(link =>
      !link || !targets.has(link.to) || !Object.hasOwn(RELATIONS, link.rel) || typeof link.verified !== "boolean" ||
      (link.weight !== undefined && (!Number.isFinite(link.weight) || link.weight < 0 || link.weight > 1)) ||
      (link.evidence !== undefined && !ids(link.evidence))))) {
      throw new Error(`Invalid scoped Dream link on ${entry.id}`);
    }
  }
}

async function snapshotAt(directory: string, version: string | null): Promise<Snapshot> {
  if (version === null) return empty();
  const [{ writtenAt: _, rollbackFrom: __, ...state }, sections] = await Promise.all([
    requireState(directory, version),
    Promise.all(KINDS.map(async kind => parseEntries(
      await readFile(join(directory, "versions", version, `${FILES[kind]}.md`), "utf8"), kind,
    ))),
  ]);
  const entries = sections.flat();
  validateEntries(entries);
  return { ...state, entries };
}

export async function readProfileRevocations(directory: string): Promise<ProfileRevocations> {
  const path = join(directory, "profile-revocations.json");
  const text = await readFile(path, "utf8").catch(absent);
  if (text === null) return { ids: [], evidence: [] };
  const value: unknown = JSON.parse(text);
  if (!object(value) || !ids(value.ids) || !ids(value.evidence)) throw new Error("Invalid Dream profile revocations");
  return { ids: value.ids, evidence: value.evidence };
}

function filterProfiles<T extends Snapshot>(snapshot: T, revocations: ProfileRevocations | null): T {
  const ignored = new Set(revocations?.ids);
  const evidence = new Set(revocations?.evidence);
  const hidden = new Set<string>();
  for (const entry of snapshot.entries) {
    if (entry.kind === "profile" && (!revocations || ignored.has(entry.id) || entry.evidence.some(id => evidence.has(id)))) hidden.add(entry.id);
  }
  if (hidden.size === 0) return snapshot;
  return {
    ...snapshot,
    entries: snapshot.entries.filter(entry => !hidden.has(entry.id)).map(entry =>
      entry.links?.some(link => hidden.has(link.to))
        ? { ...entry, links: entry.links.filter(link => !hidden.has(link.to)) }
        : entry),
  };
}

export async function readSnapshot(directory: string): Promise<Snapshot> {
  const snapshot = await snapshotAt(directory, await readCurrent(directory));
  if (!snapshot.entries.some(entry => entry.kind === "profile")) return snapshot;
  return filterProfiles(snapshot, await readProfileRevocations(directory).catch(() => null));
}

async function ancestry(directory: string, start: string | null, visit: (state: State) => boolean): Promise<State | null> {
  const seen = new Set<string>();
  for (let version = start; version !== null;) {
    if (seen.has(version)) throw new Error("Cyclic Dream version ancestry");
    seen.add(version);
    const state = await requireState(directory, version);
    if (visit(state)) return state;
    version = state.previous;
  }
  return null;
}

async function writeVersionFile(path: string, data: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

async function publish(directory: string, snapshot: VersionedSnapshot, check: () => void, rollbackFrom?: string): Promise<Snapshot> {
  validateEntries(snapshot.entries);
  const { entries, ...state } = snapshot;
  const persisted = { ...state, writtenAt: Date.now(), ...(rollbackFrom === undefined ? {} : { rollbackFrom }) };
  validateState(persisted, snapshot.version);
  const byKind = new Map<Kind, Entry[]>(KINDS.map(kind => [kind, []]));
  for (const entry of entries) byKind.get(entry.kind)!.push(entry);
  const versions = join(directory, "versions");
  await mkdir(versions, { recursive: true });
  const staging = await mkdtemp(join(versions, ".pending-"));
  try {
    for (const [kind, records] of byKind) {
      await writeVersionFile(join(staging, `${FILES[kind]}.md`), `# ${FILES[kind]}\n${records.map(renderEntry).join("")}`);
    }
    await writeVersionFile(join(staging, "state.json"), `${JSON.stringify(persisted)}\n`);
    await syncDirectory(staging);
    await rename(staging, join(versions, snapshot.version));
    await syncDirectory(versions);
    check();
    await unlink(join(directory, "graph.html")).catch(absent);
    await atomicWrite(join(directory, "CURRENT"), `${snapshot.version}\n`, check);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { ...state, entries: [...byKind.values()].flat() };
}

function stageVersion(runId: string, stage: Stage): string {
  return `v-${createHash("sha256").update(JSON.stringify([runId, stage])).digest("hex")}`;
}

async function withPublication(directory: string, check: () => void, fn: () => Promise<Snapshot>): Promise<Snapshot> {
  check();
  const result = await withLock(join(directory, ".publish.lock"), async () => {
    check();
    return fn();
  });
  if (result === undefined) throw new Error("Dream scope publication is busy");
  return result;
}

async function receipt(directory: string, current: string | null, prepared: State | null): Promise<Snapshot | null> {
  if (!prepared || !await ancestry(directory, current, state => state.version === prepared.version)) return null;
  const snapshot = await snapshotAt(directory, prepared.version);
  return filterProfiles(snapshot, await readProfileRevocations(directory).catch(() => null));
}

function checkBase(current: string | null, base: string | null): void {
  if (current !== base) throw new Error("Dream snapshot base changed");
}

async function publishStage(directory: string, snapshot: VersionedSnapshot, check: () => void, prepared: State | null): Promise<Snapshot> {
  if (prepared) {
    // Only discard a prepared version belonging to this stage, after checking that
    // it was never published or suppressed.
    if (prepared.runId !== snapshot.runId || prepared.stage !== snapshot.stage) throw new Error("Dream stage version identity mismatch");
    check();
    await rm(join(directory, "versions", snapshot.version), { recursive: true });
  }
  return publish(directory, snapshot, check);
}

export async function commitSnapshot(directory: string, base: string | null, runId: string, stage: Stage, draft: Snapshot, check: () => void): Promise<Snapshot> {
  return withPublication(directory, check, async () => {
    const current = await readCurrent(directory);
    const state = current === null ? empty() : await requireState(directory, current);
    if (state.suppressed.includes(runId)) throw new Error("Dream run was undone; replay requires a new run ID");
    const version = stageVersion(runId, stage);
    const prepared = await stateAt(directory, version);
    const committed = await receipt(directory, current, prepared);
    if (committed) return committed;
    checkBase(current, base);
    const revocations = await readProfileRevocations(directory).catch((error: unknown) => {
      if (stage === "profile") throw error;
      return null;
    });
    let snapshot = { ...draft, version, previous: current, runId, stage, suppressed: [...new Set([...state.suppressed, ...draft.suppressed])] };
    if (revocations) return publishStage(directory, filterProfiles(snapshot, revocations), check, prepared);
    // A damaged revocation ledger disables profile reads, not ordinary memory writes.
    // Keep the hidden profiles intact so repairing the ledger can restore visibility.
    const prior = await snapshotAt(directory, current);
    snapshot = { ...snapshot, entries: [...snapshot.entries.filter(entry => entry.kind !== "profile"), ...prior.entries.filter(entry => entry.kind === "profile")] };
    return filterProfiles(await publishStage(directory, snapshot, check, prepared), null);
  });
}

export async function forgetProfile(directory: string, base: string | null, runId: string, id: string, check: () => void): Promise<Snapshot> {
  return withPublication(directory, check, async () => {
    const current = await readCurrent(directory);
    const version = stageVersion(runId, "profile");
    const prepared = await stateAt(directory, version);
    const committed = await receipt(directory, current, prepared);
    if (committed) return committed;
    checkBase(current, base);
    const snapshot = await snapshotAt(directory, current);
    if (snapshot.suppressed.includes(runId)) throw new Error("Dream run was undone; replay requires a new run ID");
    const entry = snapshot.entries.find(record => record.kind === "profile" && record.id === id);
    const prior = await readProfileRevocations(directory);
    if (!entry) {
      if (prior.ids.includes(id)) return filterProfiles(snapshot, prior);
      throw new Error(`Unknown Dream profile entry: ${id}`);
    }
    const revocations = {
      ids: [...new Set([...prior.ids, id])],
      evidence: [...new Set([...prior.evidence, ...entry.evidence])],
    };
    await atomicWrite(join(directory, "profile-revocations.json"), `${JSON.stringify(revocations)}\n`, check);
    return publishStage(directory, filterProfiles({ ...snapshot, version, previous: current, runId, stage: "profile" }, revocations), check, prepared);
  });
}

export async function undoBatch(directory: string, base: string | null, check: () => void): Promise<Snapshot> {
  return withPublication(directory, check, async () => {
    const current = await readCurrent(directory);
    const head = current === null ? null : await requireState(directory, current);
    if (head?.rollbackFrom !== undefined && head.rollbackFrom === base) return readSnapshot(directory);
    checkBase(current, base);
    if (!head?.runId || current === null) return readSnapshot(directory);
    const runId = head.runId;
    const ancestor = await ancestry(directory, head.previous, state => state.runId !== runId);
    const restore = await snapshotAt(directory, ancestor?.version ?? null);
    const suppressed = new Set([...restore.suppressed, ...head.suppressed, runId]);
    for (const stage of STAGES) {
      const retained = new Set(restore.consumed[stage]);
      for (const id of head.consumed[stage] ?? []) if (!retained.has(id)) suppressed.add(id);
    }
    for (const [id, target] of Object.entries(head.revisions)) if (restore.revisions[id] !== target) suppressed.add(id);
    const revocations = await readProfileRevocations(directory).catch(() => null);
    const snapshot = {
      ...restore, version: `undo-${randomUUID()}`, previous: restore.version, suppressed: [...suppressed],
    };
    const published = await publish(directory, revocations ? filterProfiles(snapshot, revocations) : snapshot, check, current);
    return revocations ? published : filterProfiles(published, null);
  });
}
