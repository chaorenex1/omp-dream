import { afterEach, beforeEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry } from "../extensions/dream/contracts.ts";
import { atomicWrite, readJson, withLock } from "../extensions/dream/disk.ts";
import {
  commitSnapshot, forgetProfile, projectMemory, readProfileRevocations, readSnapshot, readStatus, undoBatch,
} from "../extensions/dream/memory.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omp-dream-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("查询未启用的项目不创建配置或记忆目录", async () => {
  const project = await projectMemory(root, join(root, "profile"));
  expect(await readStatus(project)).toEqual({ version: null, inboxFiles: 0 });
  expect(await readdir(root)).toEqual([]);
});

test("同名项目及不同配置档不会读到彼此的版本和收件箱", async () => {
  const first = join(root, "a", "demo");
  const second = join(root, "b", "demo");
  await mkdir(first, { recursive: true });
  await mkdir(second, { recursive: true });
  const profile = join(root, "profile");
  const project = await projectMemory(first, profile);
  const inbox = join(project.directory, "inbox");
  await mkdir(join(inbox, "nested"), { recursive: true });
  await writeFile(join(inbox, "s1.jsonl"), "");
  await writeFile(join(project.directory, "CURRENT"), "run-1\r\n");

  const alias = join(root, "alias");
  await symlink(first, alias, process.platform === "win32" ? "junction" : "dir");
  expect(await readStatus(await projectMemory(alias, profile))).toEqual({ version: "run-1", inboxFiles: 1 });
  const empty = { version: null, inboxFiles: 0 };
  expect(await readStatus(await projectMemory(second, profile))).toEqual(empty);
  expect(await readStatus(await projectMemory(first, join(root, "other")))).toEqual(empty);
});

test("损坏的指针或错误的目录类型不能伪装成空库", async () => {
  const project = await projectMemory(root, join(root, "profile"));
  await mkdir(project.directory, { recursive: true });
  const pointer = join(project.directory, "CURRENT");
  await writeFile(pointer, "../other");
  await rejects(readStatus(project), /CURRENT/);
  await writeFile(pointer, "run-2");
  await writeFile(join(project.directory, "inbox"), "");
  await rejects(readStatus(project), { code: "ENOTDIR" });
});

const permission = () => {};

test("Markdown owns entry bodies and round-trips arbitrary source formatting", async () => {
  const directory = join(root, "dreams", "projects", "a");
  const otherScope = join(root, "dreams", "global");
  const draft = await readSnapshot(directory);
  const fact: Entry = {
    id: "one", kind: "fact", status: "active", title: "IPv4\n& <IPv6>",
    body: "Use 127.0.0.1\n\n## Nested Markdown\n<!-- dream:entry -->\n\\<!-- dream:entry -->\n",
    evidence: ["s:a"], conditions: "Local-only --> text",
  };
  draft.entries.push(fact, {
    id: "two", title: "Isolation", kind: "lesson", status: "active", body: "only in project A",
    evidence: ["s:b"], links: [{ to: "one", rel: "depends_on", verified: true }],
  });
  const committed = await commitSnapshot(directory, null, "first", "deep", draft, permission);
  const empty = await readSnapshot(otherScope);
  const globalFact = { ...fact, body: "separate approved scope" };
  await commitSnapshot(otherScope, null, "first", "deep", { ...empty, entries: [globalFact] }, permission);
  expect(await readSnapshot(directory)).toEqual(committed);
  expect((await readSnapshot(otherScope)).entries).toEqual([globalFact]);
  const files = join(directory, "versions", committed.version!);
  const markdownPath = join(files, "MEMORY.md");
  const markdown = await readFile(markdownPath, "utf8");
  expect(await readFile(join(files, "state.json"), "utf8")).not.toContain("127.0.0.1");
  await writeFile(markdownPath, markdown.replace("Use 127.0.0.1", "Use the verified binding"));
  expect((await readSnapshot(directory)).entries.find(entry => entry.id === fact.id)?.body).toBe(
    fact.body.replace("Use 127.0.0.1", "Use the verified binding"),
  );
});

test("invalid link targets and conflicting bases leave the committed version unchanged", async () => {
  const draft = await readSnapshot(root);
  const first = await commitSnapshot(root, null, "first", "light", draft, permission);
  const entry: Entry = {
    id: "one", title: "Unavailable target", kind: "fact", status: "active", body: "body", evidence: ["s:a"],
    links: [{ to: "out-of-scope", rel: "depends_on", verified: true }],
  };
  await rejects(commitSnapshot(root, first.version, "second", "deep", { ...first, entries: [entry] }, permission), /scoped Dream link/);
  await rejects(commitSnapshot(root, null, "third", "deep", draft, permission), /base changed/);
  expect(await readSnapshot(root)).toEqual(first);
});

test("interruption immediately before the pointer switch leaves one resumable stage", async () => {
  const initial = await readSnapshot(root);
  const light = await commitSnapshot(root, null, "batch", "light", {
    ...initial, consumed: { light: ["turn-1"] },
  }, permission);
  const exportPath = join(root, "graph.html");
  await writeFile(exportPath, "obsolete viewing copy");
  const deepDraft = { ...light, consumed: { ...light.consumed, deep: ["candidate-1"] } };
  await rejects(commitSnapshot(root, light.version, "batch", "deep", deepDraft, () => {
    if (!existsSync(exportPath)) throw new Error("permission withdrawn before CURRENT");
  }), /permission withdrawn/);
  expect(await readSnapshot(root)).toEqual(light);

  const deep = await commitSnapshot(root, light.version, "batch", "deep", deepDraft, permission);
  expect((await readSnapshot(root)).consumed.deep).toEqual(["candidate-1"]);
  const receipt = await commitSnapshot(root, null, "batch", "light", initial, permission);
  expect(receipt).toEqual(light);
  expect(await readSnapshot(root)).toEqual(deep);
});

test("undo restores pre-batch data and cursor while preserving later inbox and suppression", async () => {
  const initial = await readSnapshot(root);
  const baseline = await commitSnapshot(root, null, "older", "light", {
    ...initial, consumed: { light: ["older-turn"] },
  }, permission);
  const candidate: Entry = { id: "candidate", title: "Preview checks", kind: "candidate", status: "candidate", body: "check", evidence: ["s:a"] };
  const light = await commitSnapshot(root, baseline.version, "batch", "light", {
    ...baseline, entries: [candidate], consumed: { light: ["older-turn", "turn-1"] },
  }, permission);
  const deep = await commitSnapshot(root, light.version, "batch", "deep", {
    ...light, entries: [], consumed: { ...light.consumed, deep: [candidate.id] }, revisions: { [candidate.id]: "fact" },
  }, permission);
  const inbox = join(root, "inbox", "later.jsonl");
  const exportPath = join(root, "graph.html");
  await atomicWrite(inbox, "new experience");
  await writeFile(exportPath, "stale graph");

  const restored = await undoBatch(root, deep.version, permission);
  expect(restored.previous).toBe(baseline.version);
  expect(restored.consumed).toEqual(baseline.consumed);
  expect(restored.entries).toEqual(baseline.entries);
  expect(restored.revisions).toEqual(baseline.revisions);
  expect(restored.suppressed).toEqual(["batch", "turn-1", candidate.id]);
  expect(await readSnapshot(root)).toEqual(restored);
  expect(await undoBatch(root, deep.version, permission)).toEqual(restored);
  expect(await readFile(inbox, "utf8")).toBe("new experience");
  expect(existsSync(exportPath)).toBe(false);
  await rejects(commitSnapshot(root, light.version, "batch", "deep", deep, permission), /run was undone/);
  const explicitRetry = await commitSnapshot(root, restored.version, "explicit-retry", "light", light, permission);
  expect(explicitRetry.suppressed).toEqual(restored.suppressed);
  const repeatUndo = await undoBatch(root, explicitRetry.version, permission);
  const earlierUndo = await undoBatch(root, repeatUndo.version, permission);
  expect(earlierUndo.consumed).toEqual({});
  expect(earlierUndo.suppressed).toContain("batch");
  expect(earlierUndo.suppressed).toContain("older-turn");
});

test("a profile revocation survives interruption, undo and replay by source", async () => {
  const initial = await readSnapshot(root);
  const profile: Entry = {
    id: "profile", title: "Use concise replies", body: "Keep replies concise", kind: "profile", status: "active",
    evidence: ["user:direct"],
  };
  const preferred = await commitSnapshot(root, null, "preference", "profile", { ...initial, entries: [profile] }, permission);
  const batch = await commitSnapshot(root, preferred.version, "nap", "light", preferred, permission);
  const ledger = join(root, "profile-revocations.json");
  await rejects(forgetProfile(root, batch.version, "forget", profile.id, () => {
    if (existsSync(ledger)) throw new Error("interrupted after durable revocation");
  }), /after durable revocation/);
  expect(await readProfileRevocations(root)).toEqual({ ids: [profile.id], evidence: ["user:direct"] });
  expect(await readSnapshot(root)).toEqual({ ...batch, entries: [] });

  const restored = await undoBatch(root, batch.version, permission);
  expect(restored.entries).toEqual([]);
  const replay = await commitSnapshot(root, restored.version, "replayed", "profile", {
    ...restored, entries: [{ ...profile, id: "renamed-replay" }],
  }, permission);
  expect(replay.entries).toEqual([]);
  expect(await readSnapshot(root)).toEqual(replay);
});

test("a damaged revocation ledger omits profiles without erasing unrelated memory or the hidden profiles", async () => {
  const initial = await readSnapshot(root);
  const profile: Entry = { id: "preference", title: "Preference", body: "body", kind: "profile", status: "active", evidence: ["s:p"] };
  const fact: Entry = { id: "fact", title: "Fact", body: "body", kind: "fact", status: "active", evidence: ["s:f"] };
  const first = await commitSnapshot(root, null, "first", "profile", { ...initial, entries: [fact, profile] }, permission);
  const ledger = join(root, "profile-revocations.json");
  await writeFile(ledger, "null");
  await rejects(readProfileRevocations(root), /Invalid Dream profile revocations/);
  const visible = await readSnapshot(root);
  expect(visible.entries).toEqual([fact]);
  const next = await commitSnapshot(root, first.version, "continue", "light", visible, permission);
  expect(next.entries).toEqual([fact]);
  await writeFile(ledger, '{"ids":[],"evidence":[]}');
  expect((await readSnapshot(root)).entries).toEqual([fact, profile]);
});

test("a live owner denies cross-window and nested contenders and a killed owner releases the lock", async () => {
  const lock = join(root, ".publish.lock");
  const marker = join(root, "after-owner.json");
  const initial = await readSnapshot(root);
  const disk = new URL("../extensions/dream/disk.ts", import.meta.url).href;
  const owner = Bun.spawn([
    process.execPath, "-e", `
      import { withLock } from ${JSON.stringify(disk)};
      await withLock(process.env.TEST_DREAM_LOCK, async () => {
        console.log("locked");
        await Bun.stdin.stream().getReader().read();
      });
    `,
  ], { env: { ...process.env, TEST_DREAM_LOCK: lock }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const chunk = await owner.stdout.getReader().read();
    expect(new TextDecoder().decode(chunk.value).trim()).toBe("locked");
    expect(await withLock(lock, async () => atomicWrite(marker, '{"owner":"parent"}'))).toBeUndefined();
    expect(await readJson(marker)).toBeNull();
    await rejects(commitSnapshot(root, null, "competing-window", "light", initial, permission), /publication is busy/);
    expect(await readSnapshot(root)).toEqual(initial);
  } finally {
    owner.kill("SIGKILL");
    await owner.exited;
  }

  const result = await withLock(lock, async () => {
    await atomicWrite(marker, '{"owner":"parent after child death"}');
    const nested = await withLock(lock, async () => "unexpected overlap");
    expect(nested).toBeUndefined();
    return readJson<{ owner: string }>(marker);
  });
  expect(result?.owner).toBe("parent after child death");
  const aborted = AbortSignal.abort(new Error("cancelled"));
  await rejects(withLock(lock, async () => atomicWrite(marker, "{}"), aborted), /cancelled/);
  expect(await readJson(marker)).toEqual({ owner: "parent after child death" });
  const committed = await commitSnapshot(root, null, "competing-window", "light", initial, permission);
  expect(await readSnapshot(root)).toEqual(committed);
});
