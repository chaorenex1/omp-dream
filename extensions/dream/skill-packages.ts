import { dlopen } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { atomicWrite, syncDirectory, withLock } from "./disk.ts";
import { scriptSource } from "./skill-scripts.ts";

type Files = Record<string, string>;
type Check = () => void;
type ForeignNames = () => Iterable<string>;
type Action = "publish" | "merge" | "split" | "archive" | "rollback";
type Revision = Omit<SkillPackageRevision, "files">;
type Target = { name: string; before: Revision | null; after: Revision | null };

export interface SkillPackageRevision {
  id: string;
  family: string;
  name: string;
  scope: "profile";
  version: string;
  digest: string;
  files: Files;
}

export interface SkillPackageChanges {
  batchId: string;
  action: Action;
  reason: string;
  evidenceIds: string[];
  targets: { name: string; family: string; expected: string | null; after: { files: Files; digest: string; shareable: true } | null }[];
  rollbackOf?: string;
  foreignNames?: ForeignNames;
}

export interface SkillPackageBatch {
  batchId: string;
  action: Action;
  reason: string;
  evidenceIds: string[];
  rollbackOf?: string;
  targets: Target[];
}

type Publication = { batch: SkillPackageBatch; request: string };
type Pending = Publication & { base: string; work: string; mode: "forward" | "restore" };
type State = "initial" | "between" | "switched";
type Layout = { profile: string; managed: string; root: string; snapshots: string; staging: string; ledger: string; pending: string; lock: string };
type Ledger = { records: Publication[]; digest: string; latest: Map<string, { head: Revision | null; known: Revision; batchId: string }> };

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const token = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const digestPattern = /^[a-f0-9]{64}$/;
const maxBytes = 512 * 1024;
const maxFiles = 128;

export function skillPackageDigest(files: Files): string {
  return sha(JSON.stringify(Object.entries(files).sort(([a], [b]) => compare(a, b))));
}

function assertName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || device.test(name)) throw new Error("Invalid Dream skill name");
}

function fileParts(path: string): string[] {
  const parts = path.split("/");
  if (path === "SKILL.md") return parts;
  if (/^scripts\/[a-z0-9][a-z0-9-]{0,47}\.mjs$/.test(path) && !device.test(parts[1]!)) return parts;
  if (parts.length < 2 || parts.length > 8 || !/^(?:references|assets)$/.test(parts[0]!) ||
    !/\.(?:md|txt|csv|tsv|json|yaml|yml)$/i.test(parts.at(-1)!) ||
    parts.some((part) => !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(part) || part.endsWith(".") || device.test(part))) {
    throw new Error("Unsafe or active skill package path");
  }
  return parts;
}

function validateFiles(name: string, files: Files): void {
  assertName(name);
  const entries = Object.entries(files);
  if (!entries.length || entries.length > maxFiles) throw new Error("Invalid skill package file count");
  const paths = new Map<string, { spelling: string; file: boolean }>();
  let bytes = 0;
  for (const [path, text] of entries) {
    const parts = fileParts(path);
    if (typeof text !== "string" || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ||
      (path.startsWith("scripts/") && !scriptSource(path, text)) ||
      /<(?:script|iframe|object|embed|svg)\b|\]\(\s*(?:javascript|data|vbscript):/i.test(text)) {
      throw new Error("Unsafe or active skill package content");
    }
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new Error("Skill package exceeds its byte limit");
    let prefix = "";
    for (let i = 0; i < parts.length; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!;
      const key = prefix.toLowerCase();
      const file = i === parts.length - 1;
      const existing = paths.get(key);
      if (existing && (existing.spelling !== prefix || existing.file || file)) throw new Error("Skill package path collision");
      paths.set(key, { spelling: prefix, file });
    }
  }
  const header = /^---\r?\n((?:[^\r\n]+\r?\n){2})---(?:\r?\n|$)/.exec(files["SKILL.md"] ?? "")?.[1];
  if (!header || !header.trimEnd().split(/\r?\n/).every((line) => /^(?:name|description):[ \t]+\S/.test(line))) {
    throw new Error("SKILL.md requires name and description without active frontmatter");
  }
  const metadata = Bun.YAML.parse(header) as { name?: unknown; description?: unknown };
  if (!metadata || metadata.name !== name || typeof metadata.description !== "string" || !metadata.description.trim()) {
    throw new Error("SKILL.md must have the package name and a nonempty description");
  }
}

async function info(path: string): Promise<Stats | null> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function directory(path: string, create?: Check): Promise<Stats | null> {
  let stat = await info(path);
  if (!stat && create) {
    create();
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    stat = await lstat(path);
    await syncDirectory(dirname(path));
  }
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path)) throw new Error(`Unsafe skill directory: ${basename(path)}`);
  return stat;
}

async function readFile(path: string, stat: Stats | null, limit = Infinity): Promise<string | null> {
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || await realpath(path) !== path) throw new Error(`Unsafe skill file: ${basename(path)}`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.nlink !== 1) throw new Error("Skill file changed during read");
    const bytes = await handle.readFile();
    if (bytes.length !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) throw new Error("Skill file changed during read");
    return decoder.decode(bytes);
  } finally {
    await handle.close();
  }
}

async function readTree(root: string, name: string): Promise<Files | null> {
  if (!await directory(root)) return null;
  const files: Files = {};
  let count = 0;
  let left = maxBytes;
  async function visit(path: string, prefix: string) {
    const children = await readdir(path);
    if (!children.length) throw new Error("Unexpected empty skill directory");
    for (const child of children) {
      const relative = `${prefix}${child}`;
      const next = join(path, child);
      const stat = await lstat(next);
      if (stat.isDirectory()) {
        if (relative !== "scripts") fileParts(`${relative}/entry.md`);
        await directory(next);
        await visit(next, `${relative}/`);
      } else {
        fileParts(relative);
        if (++count > maxFiles || (process.platform !== "win32" && (stat.mode & 0o7111))) throw new Error("Unsafe skill file mode or count");
        files[relative] = (await readFile(next, stat, left))!;
        left -= stat.size;
      }
    }
  }
  await visit(root, "");
  validateFiles(name, files);
  return files;
}

async function writeTree(root: string, files: Files, check: Check): Promise<void> {
  check();
  await mkdir(root, { mode: 0o700 });
  const directories = new Set([root]);
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      if (!directories.has(dir)) {
        await directory(dir, check);
        directories.add(dir);
      }
    }
    await atomicWrite(join(dir, parts.at(-1)!), text, check);
  }
  await syncDirectory(root);
  await syncDirectory(dirname(root));
}

// POSIX rename can replace an empty directory. Use the platform's exclusive move so
// a non-Dream program creating the destination after preflight never loses its directory.
let exclusiveMove: ((from: string, to: string) => boolean) | undefined;
function mover(): NonNullable<typeof exclusiveMove> {
  if (process.platform === "win32") {
    const { symbols } = dlopen("kernel32.dll", { MoveFileW: { args: ["ptr", "ptr"], returns: "i32" } });
    return (from, to) => symbols.MoveFileW(Buffer.from(`${toNamespacedPath(from)}\0`, "utf16le"), Buffer.from(`${toNamespacedPath(to)}\0`, "utf16le")) !== 0;
  }
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { renamex_np: { args: ["cstring", "cstring", "u32"], returns: "i32" } });
    return (from, to) => symbols.renamex_np(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`), 4) === 0; // RENAME_EXCL
  }
  if (process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", { renameat2: { args: ["i32", "cstring", "i32", "cstring", "u32"], returns: "i32" } });
    return (from, to) => symbols.renameat2(-100, Buffer.from(`${from}\0`), -100, Buffer.from(`${to}\0`), 1) === 0; // AT_FDCWD, RENAME_NOREPLACE
  }
  throw new Error("This platform does not support exclusive skill directory cutover");
}

async function move(from: string, to: string, check: Check): Promise<void> {
  check();
  const source = dirname(from);
  const destination = dirname(to);
  for (const path of [from, destination]) {
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw new Error(`Unsafe skill cutover path: ${basename(path)}`);
  }
  exclusiveMove ??= mover();
  if (!exclusiveMove(from, to)) throw new Error(`Skill directory cutover failed or conflicted: ${basename(to)}`);
  await syncDirectory(source);
  await syncDirectory(destination);
}

async function layout(agentDir: string, create?: Check): Promise<Layout> {
  const input = resolve(agentDir);
  const stat = await info(input);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("Unsafe skill profile directory");
  if (!stat && create) throw new Error("Skill profile directory does not exist");
  const profile = stat ? await realpath(input) : input;
  const dreams = join(profile, "dreams");
  const global = join(dreams, "global");
  const root = join(global, "evolution");
  const managed = join(profile, "managed-skills");
  const snapshots = join(root, "snapshots");
  const staging = join(root, "staging");
  for (const path of [dreams, global, root, managed, snapshots, staging]) await directory(path, create);
  return { profile, managed, root, snapshots, staging, ledger: join(root, "ownership.json"), pending: join(root, "pending.json"), lock: join(root, "publish.lock") };
}

function requireBatch(batch: SkillPackageBatch): void {
  if (!token.test(batch.batchId) || !["publish", "merge", "split", "archive", "rollback"].includes(batch.action) ||
    !batch.reason.trim() || batch.reason.length > 1024 || !batch.evidenceIds.length || batch.evidenceIds.some((id) => !id.trim() || id.length > 256) ||
    !batch.targets.length || new Set(batch.targets.map((target) => target.name)).size !== batch.targets.length ||
    (batch.action === "rollback") !== Boolean(batch.rollbackOf)) throw new Error("Invalid skill publication record");
  for (const { name, before, after } of batch.targets) {
    assertName(name);
    if (!before && !after) throw new Error("Empty skill target");
    for (const revision of [before, after]) {
      if (revision && (revision.name !== name || revision.scope !== "profile" || !revision.family.trim() || revision.family.length > 128 ||
        !token.test(revision.id) || !token.test(revision.version) || !digestPattern.test(revision.digest))) throw new Error("Invalid skill revision provenance");
    }
    if (after && after.version !== batch.batchId) throw new Error("Invalid skill revision batch");
  }
  const beforeCount = batch.targets.filter((target) => target.before).length;
  const afterCount = batch.targets.filter((target) => target.after).length;
  if ((batch.action === "publish" && afterCount !== batch.targets.length) || (batch.action === "archive" && afterCount !== 0) ||
    (batch.action === "merge" && (beforeCount < 2 || afterCount !== 1)) || (batch.action === "split" && (beforeCount !== 1 || afterCount < 2))) {
    throw new Error("Incomplete skill combination mapping");
  }
}

async function readLedger(paths: Layout): Promise<Ledger> {
  await directory(paths.root);
  const data = await readFile(paths.ledger, await info(paths.ledger));
  const records = data === null ? [] : JSON.parse(data) as Publication[];
  const latest: Ledger["latest"] = new Map();
  const ids = new Set<string>();
  for (const { batch, request } of records) {
    requireBatch(batch);
    if (!digestPattern.test(request) || ids.has(batch.batchId)) throw new Error("Invalid skill publication history");
    ids.add(batch.batchId);
    for (const { name, before, after } of batch.targets) {
      const current = latest.get(name);
      const head = current?.head ?? null;
      if (JSON.stringify(before) !== JSON.stringify(head) || (after && current && (after.id !== current.known.id || after.family !== current.known.family))) {
        throw new Error("Invalid skill ownership chain");
      }
      latest.set(name, { head: after, known: (after ?? before)!, batchId: batch.batchId });
    }
  }
  return { records, digest: sha(data ?? ""), latest };
}

async function readPending(paths: Layout): Promise<Pending | null> {
  await directory(paths.root);
  const data = await readFile(paths.pending, await info(paths.pending));
  if (data === null) return null;
  const pending = JSON.parse(data) as Pending;
  requireBatch(pending.batch);
  if (!digestPattern.test(pending.base) || !digestPattern.test(pending.request) || !token.test(pending.work) || !["forward", "restore"].includes(pending.mode)) throw new Error("Invalid skill recovery record");
  return pending;
}

async function snapshot(paths: Layout, revision: Revision): Promise<Files> {
  await directory(paths.snapshots);
  const files = await readTree(join(paths.snapshots, revision.digest), revision.name);
  if (!files || skillPackageDigest(files) !== revision.digest) throw new Error(`Skill history digest conflict: ${revision.name}`);
  return files;
}

async function ensureVacant(paths: Layout, targets: Target[], foreign?: ForeignNames): Promise<void> {
  const managed = await directory(paths.managed) ? await readdir(paths.managed) : [];
  const occupied = new Set([...(foreign?.() ?? [])].map((name) => name.toLowerCase()));
  // Explicit host discovery covers custom and project sources; reserve immediate names
  // in the profile's own skills directory even if filtered out by the current session.
  const skills = join(paths.profile, "skills");
  const profileSkills = await directory(skills) ? await readdir(skills) : [];
  for (const name of profileSkills) occupied.add(name.toLowerCase().replace(/\.md$/, ""));
  for (const { name, before, after } of targets) {
    if ((after && occupied.has(name)) || managed.some((entry) => entry.toLowerCase() === name && (entry !== name || !before))) {
      throw new Error(`Skill name occupied by another source: ${name}`);
    }
  }
}

function transactionPaths(paths: Layout, pending: Pending, name: string) {
  const work = join(paths.staging, pending.work);
  return { live: join(paths.managed, name), next: join(work, "next", name), old: join(work, "old", name) };
}

async function state(paths: Layout, pending: Pending, target: Target): Promise<State> {
  const { name, before, after } = target;
  const dirs = transactionPaths(paths, pending, name);
  try {
    if (!await directory(paths.managed) || !await directory(paths.staging) || !await directory(dirname(dirname(dirs.next))) ||
      !await directory(dirname(dirs.next)) || !await directory(dirname(dirs.old))) throw new Error("Missing cutover area");
    const live = await readTree(dirs.live, name);
    const next = await readTree(dirs.next, name);
    const old = await readTree(dirs.old, name);
    const l = live ? skillPackageDigest(live) : null;
    const n = next ? skillPackageDigest(next) : null;
    const o = old ? skillPackageDigest(old) : null;
    const b = before?.digest ?? null;
    const a = after?.digest ?? null;
    if (l === b && n === a && o === null) return "initial";
    if (l === a && n === null && o === b) return "switched";
    if (b && a && l === null && n === a && o === b) return "between";
  } catch (error) {
    throw new Error(`Skill cutover conflict: ${name}`, { cause: error });
  }
  throw new Error(`Skill cutover conflict: ${name}`);
}

async function finalize(paths: Layout, pending: Pending, check: Check): Promise<void> {
  const ledger = await readLedger(paths);
  if (ledger.digest !== pending.base) throw new Error("Skill ownership changed during cutover");
  for (const target of pending.batch.targets) {
    if (await state(paths, pending, target) !== "switched") throw new Error(`Incomplete skill cutover: ${target.name}`);
    if (target.after) await snapshot(paths, target.after);
  }
  const { batch, request } = pending;
  await atomicWrite(paths.ledger, JSON.stringify([...ledger.records, { batch, request }]), check);
}

async function clearPending(paths: Layout, pending: Pending, expected: State, check: Check): Promise<void> {
  for (const target of pending.batch.targets) {
    if (await state(paths, pending, target) !== expected) throw new Error(`Skill cleanup conflict: ${target.name}`);
  }
  check();
  await rm(paths.pending);
  await syncDirectory(paths.root);
  const work = join(paths.staging, pending.work);
  // Dropping the pointer first makes a crash here leave only an undiscoverable staging orphan.
  if (await directory(work)) await rm(work, { recursive: true });
}

async function recoverLocked(paths: Layout, check: Check, foreign?: ForeignNames): Promise<"clean" | "committed" | "restored"> {
  const pending = await readPending(paths);
  if (!pending) return "clean";
  const ledger = await readLedger(paths);
  const persisted = ledger.records.find(({ batch }) => batch.batchId === pending.batch.batchId);
  if (persisted ? persisted.request !== pending.request || JSON.stringify(persisted.batch) !== JSON.stringify(pending.batch) : ledger.digest !== pending.base) {
    throw new Error("Skill ownership conflict during recovery");
  }
  const { targets } = pending.batch;
  const states: State[] = [];
  for (const target of targets) states.push(await state(paths, pending, target));
  if (states.every((s) => s === "switched") && pending.mode === "forward") {
    if (!persisted) {
      // At this point the witnessed live destinations are this transaction's, including new names.
      await ensureVacant(paths, targets.map((target) => ({ ...target, before: target.after })), foreign);
      await finalize(paths, pending, check);
    }
    await clearPending(paths, pending, "switched", check);
    return "committed";
  }
  if (persisted) throw new Error("Skill cutover conflicts with the committed ownership record");
  if (pending.mode === "forward" && states.some((s) => s !== "initial")) {
    pending.mode = "restore";
    await atomicWrite(paths.pending, JSON.stringify(pending), check);
  }
  for (const target of targets.toReversed()) {
    const found = await state(paths, pending, target);
    if (found === "initial") continue;
    const { live, next, old } = transactionPaths(paths, pending, target.name);
    if (found === "switched" && target.after) await move(live, next, check);
    if (target.before) await move(old, live, check);
    if (await state(paths, pending, target) !== "initial") throw new Error(`Skill restoration conflict: ${target.name}`);
  }
  await clearPending(paths, pending, "initial", check);
  return "restored";
}

async function isCurrent(paths: Layout, revision: Revision): Promise<boolean> {
  try {
    const files = await readTree(join(paths.managed, revision.name), revision.name);
    return files !== null && skillPackageDigest(files) === revision.digest;
  } catch {
    return false;
  }
}

export class SkillPackages {
  constructor(private readonly agentDir: string) {}

  async inspect(): Promise<{ entries: SkillPackageRevision[]; batches: SkillPackageBatch[]; conflicts: string[]; pending: string | null }> {
    const paths = await layout(this.agentDir);
    const pending = await readPending(paths);
    const ledger = await readLedger(paths);
    const entries: SkillPackageRevision[] = [];
    const conflicts: string[] = [];
    const touched = new Set<string>();
    if (pending) {
      for (const target of pending.batch.targets) {
        touched.add(target.name);
        try {
          await state(paths, pending, target);
        } catch {
          conflicts.push(target.name);
        }
      }
    }
    for (const [name, { head }] of [...ledger.latest].sort(([a], [b]) => compare(a, b))) {
      if (!head) continue;
      if (!touched.has(name) && !await isCurrent(paths, head)) conflicts.push(name);
      entries.push({ ...head, files: await snapshot(paths, head) });
    }
    return { entries, batches: ledger.records.map(({ batch }) => batch), conflicts, pending: pending?.batch.batchId ?? null };
  }

  async historicalFiles(revision: Revision): Promise<Files> {
    if (!digestPattern.test(revision.digest)) throw new Error("Invalid skill snapshot digest");
    return snapshot(await layout(this.agentDir), revision);
  }

  async recover(check: Check, foreign?: ForeignNames): Promise<"clean" | "committed" | "restored"> {
    check();
    const paths = await layout(this.agentDir);
    if (!await readPending(paths)) return "clean";
    return this.withPublishLock(paths, check, () => recoverLocked(paths, check, foreign));
  }

  async publish(changes: SkillPackageChanges, check: Check): Promise<SkillPackageBatch> {
    check();
    if ((changes.action === "rollback") !== Boolean(changes.rollbackOf) || (changes.rollbackOf && changes.targets.length)) throw new Error("Invalid skill rollback request");
    const selected = new Map<string, Files>();
    const requested = changes.targets.map(({ name, family, expected, after }) => {
      assertName(name);
      if (after) {
        if (after.shareable !== true) throw new Error("Skill package is not authorized to share with the profile");
        const files = { ...after.files };
        validateFiles(name, files);
        if (skillPackageDigest(files) !== after.digest) throw new Error(`Evaluated skill package digest changed: ${name}`);
        selected.set(name, files);
      }
      return { name, family, expected, digest: after?.digest ?? null };
    }).sort((a, b) => compare(a.name, b.name));
    const metadata = { batchId: changes.batchId, action: changes.action, reason: changes.reason, evidenceIds: [...changes.evidenceIds], ...(changes.rollbackOf ? { rollbackOf: changes.rollbackOf } : {}) };
    const request = sha(JSON.stringify({ ...metadata, targets: requested }));
    const paths = await layout(this.agentDir, check);
    return this.withPublishLock(paths, check, async () => {
      await recoverLocked(paths, check, changes.foreignNames);
      const ledger = await readLedger(paths);
      const existing = ledger.records.find(({ batch }) => batch.batchId === metadata.batchId);
      if (existing) {
        if (existing.request !== request) throw new Error("Skill batch ID was reused with a different publication");
        return existing.batch;
      }
      let targets: Target[];
      if (metadata.rollbackOf) {
        const original = ledger.records.find(({ batch }) => batch.batchId === metadata.rollbackOf)?.batch;
        if (!original) throw new Error("Unknown skill batch to roll back");
        targets = original.targets.map(({ name, before, after }) => {
          if (ledger.latest.get(name)?.batchId !== original.batchId) throw new Error(`Skill rollback baseline conflict: ${name}`);
          return { name, before: after, after: before && { ...before, version: metadata.batchId } };
        });
      } else {
        targets = requested.map(({ name, family, expected, digest }) => {
          const current = ledger.latest.get(name);
          const before = current?.head ?? null;
          if ((before?.version ?? null) !== expected || (current && current.known.family !== family)) throw new Error(`Skill ownership or baseline conflict: ${name}`);
          const after: Revision | null = digest ? { id: current?.known.id ?? randomUUID(), family, name, scope: "profile", version: metadata.batchId, digest } : null;
          return { name, before, after };
        });
      }
      const batch = { ...metadata, targets };
      requireBatch(batch);
      await ensureVacant(paths, targets, changes.foreignNames);
      const pending: Pending = { batch, request, base: ledger.digest, work: randomUUID(), mode: "forward" };
      const work = join(paths.staging, pending.work);
      const managed = await directory(paths.managed);
      const staging = await directory(paths.staging);
      const snapshots = await directory(paths.snapshots);
      if (!managed || !staging || !snapshots || managed.dev !== staging.dev || snapshots.dev !== staging.dev) throw new Error("Skill staging and discovery must share a filesystem");
      for (const { before, after } of targets) {
        if (before) {
          if (!await isCurrent(paths, before)) throw new Error(`Skill baseline content conflict: ${before.name}`);
          await snapshot(paths, before);
        }
        if (after && !selected.has(after.name)) selected.set(after.name, await snapshot(paths, after));
      }
      for (const path of [work, join(work, "next"), join(work, "old"), join(work, "snapshots")]) await directory(path, check);
      for (const { after } of targets) {
        if (!after) continue;
        const files = selected.get(after.name)!;
        const stored = join(paths.snapshots, after.digest);
        if (await info(stored)) {
          await snapshot(paths, after);
        } else {
          const prepared = join(work, "snapshots", after.digest);
          await writeTree(prepared, files, check);
          await move(prepared, stored, check);
          await snapshot(paths, after);
        }
        await writeTree(transactionPaths(paths, pending, after.name).next, files, check);
      }
      if (selected.size) {
        check();
        // Workers share the package digest code, but must not initialize host discovery.
        const { scanSkillsFromDir } = await import("@oh-my-pi/pi-coding-agent/discovery/helpers");
        const dir = join(work, "next");
        const scan = await scanSkillsFromDir({ cwd: work, home: work, repoRoot: null }, {
          dir, level: "user", providerId: "omp-managed", requireDescription: true,
        });
        if (scan.warnings?.length || scan.items.length !== selected.size || scan.items.some(item =>
          !selected.has(item.name) || item.path !== join(dir, item.name, "SKILL.md") || !item.content.trim() ||
          typeof item.frontmatter?.description !== "string" || !item.frontmatter.description.trim())) {
          throw new Error("OMP could not discover the exact staged skill set");
        }
      }
      await ensureVacant(paths, targets, changes.foreignNames);
      for (const target of targets) {
        if (await state(paths, pending, target) !== "initial") throw new Error(`Skill cutover baseline conflict: ${target.name}`);
      }
      await atomicWrite(paths.pending, JSON.stringify(pending), check);
      for (const target of targets) {
        if (await state(paths, pending, target) !== "initial") throw new Error(`Skill cutover baseline conflict: ${target.name}`);
        const { live, next, old } = transactionPaths(paths, pending, target.name);
        if (target.before) {
          await move(live, old, check);
          // Preserve and return an externally changed original rather than installing over it.
          if (!await isCurrent({ ...paths, managed: dirname(old) }, target.before)) {
            await move(old, live, check);
            throw new Error(`Skill cutover conflict: ${target.name}`);
          }
        }
        if (target.after) await move(next, live, check);
      }
      await ensureVacant(paths, targets.map((target) => ({ ...target, before: target.after })), changes.foreignNames);
      await finalize(paths, pending, check);
      await clearPending(paths, pending, "switched", check);
      return batch;
    });
  }

  private async withPublishLock<T>(paths: Layout, check: Check, work: () => Promise<T>): Promise<T> {
    const file = await info(paths.lock);
    if (file && (!file.isFile() || file.nlink !== 1 || await realpath(paths.lock) !== paths.lock)) throw new Error("Unsafe skill publication lock");
    const result = await withLock(paths.lock, async () => {
      check();
      return work();
    });
    if (result === undefined) throw new Error("Skill publication already in progress for this profile");
    return result;
  }
}
