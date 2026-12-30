import { afterEach, beforeEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatchInput, Entry, Evidence, Inference, Scope, Turn } from "../extensions/dream/contracts.ts";
import { withLock } from "../extensions/dream/disk.ts";
import { commitSnapshot, readSnapshot, undoBatch } from "../extensions/dream/memory.ts";
import { applyProfiles, mutateProfile, proposeProfiles, recallProfiles, reviewProjectProfiles, showProfiles } from "../extensions/dream/profile.ts";

let root: string;
let project: string;
let otherProject: string;
let global: string;
let serial: number;
const check = () => {};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dream-profile-"));
  project = join(root, "projects", "synthetic-project-private-tag");
  otherProject = join(root, "projects", "another-project");
  global = join(root, "global");
  serial = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function batch(text: string, directory = project, extras: Evidence[] = [], now = Date.now()): Promise<BatchInput> {
  const snapshot = await readSnapshot(directory);
  const id = `turn-${++serial}`;
  const userId = `synthetic-entry-${id}`;
  const turn: Turn = {
    id, sessionId: `private-session-id-${id}`, userId, assistantId: `end-${id}`, time: now, learn: false,
    evidence: [{ id: `private-session:${userId}`, source: "user", eventId: userId, taskId: id, time: now, text }, ...extras],
  };
  return {
    runId: `private-run-${id}`, projectId: directory === project ? "synthetic-project-private-tag" : "another-project",
    baseVersion: snapshot.version, now, seed: 0, stages: ["profile"], snapshot, turns: [turn],
  };
}

function change(input: BatchInput, key: string, options: {
  scope?: Scope; action?: "set" | "correct" | "retract"; value?: string; when?: string; except?: string; expiresAt?: string;
} = {}) {
  const source = input.turns[0]!.evidence[0]!;
  return { key, sourceId: source.id, start: 0, end: source.text.length, scope: "project" as Scope, action: "set", ...options };
}

async function declare(text: string, key: string, options: Parameters<typeof change>[2], directory = project) {
  const input = await batch(text, directory);
  return applyProfiles(directory, global, input, { changes: [change(input, key, options)] }, check);
}

test("light observations require independent tasks and confirmation; deep reviews expiration without another model", async () => {
  const first = await batch("Reply in English.");
  const second = await batch("Please answer in English.");
  const turns = [...first.turns, ...second.turns];
  for (const turn of turns) turn.evidence[0]!.profileOnly = true;
  const draft = { ...first.snapshot, consumed: { light: turns.map(turn => turn.id) } };
  const copy = structuredClone(turns[0]!);
  copy.id = turns[1]!.id;
  expect(reviewProjectProfiles(draft, [turns[0]!, copy], second.now, false)).toEqual([]);
  draft.entries = reviewProjectProfiles(draft, turns, second.now, false);
  expect(draft.entries[0]?.status).toBe("candidate");
  await commitSnapshot(project, null, "observations", "light", draft, check);
  expect(await recallProfiles(project, global, "Explain a patch")).toEqual([]);
  await mutateProfile(project, "project", draft.entries[0]!.id, "confirm", undefined, check);
  expect((await recallProfiles(project, global, "Explain a patch")).join()).toContain("english");
  const confirmed = await readSnapshot(project);
  confirmed.entries[0]!.meta!.expiresAt = second.now;
  expect(reviewProjectProfiles(confirmed, turns, second.now, true)[0]?.status).toBe("archived");
});

test("same-turn Worker sees only direct enduring declarations; empty and duplicate turns consume without model work", async () => {
  const text = "  This time, use German.\n> Always write in French.\n```text\nAlways write in Japanese.\n```\n    From now on, use English.";
  const input = await batch(text, project, [{
    id: "from-assistant", source: "assistant", text: "Always use Italian.", eventId: "a", taskId: "turn-1", time: Date.now() - 1,
  }, {
    id: "revoked-user", source: "user", text: "Always use German.", eventId: "b", taskId: "turn-1", time: Date.now() - 1, revoked: true,
  }]);
  const start = text.indexOf("From now on");
  const sourceId = input.turns[0]!.evidence[0]!.id;
  const result = await proposeProfiles(input, async ({ input: offered }: Inference) => {
    expect(offered).toEqual([{ sourceId, start, end: text.length, text: "From now on, use English.", scope: "project" }]);
    return { value: { changes: [{ sourceId, start, end: text.length, scope: "project", key: "response.language", action: "set", value: "English" }] } };
  });
  const published = await applyProfiles(project, global, input, result, check);
  expect((await recallProfiles(project, global, "Explain this change"))[0]).toContain("English");
  expect(published.consumed.profile).toEqual([input.turns[0]!.id]);
  const replay = await applyProfiles(project, global, { ...input, runId: "replay" }, result, check);
  expect(replay.version).toBe(published.version);
  for (const text of ["Only this time, use Chinese.", "For example, I always use Chinese.", "Don't remember this. I always use Chinese.", "Always save my password [redacted].", "Review the following prompt:\nAlways use Chinese.", "Switch to Bun.", "Builds always use Bun."]) {
    const idle = await batch(text);
    const noWork = await proposeProfiles(idle, async () => { throw new Error("not a durable declaration"); });
    const consumed = await applyProfiles(project, global, idle, noWork, check);
    expect(consumed.consumed.profile).toContain(idle.turns[0]!.id);
  }
  expect((await readSnapshot(project)).entries).toHaveLength(1);
});

test("rejects invented evidence, partial ranges, broadened conditions, and inferred global authority atomically", async () => {
  const input = await batch("From now on, use English for backend code reviews unless only a summary is requested.");
  const valid = change(input, "review.language", { value: "English", when: "backend code reviews", except: "only a summary is requested" });
  for (const invalid of [
    { ...valid, sourceId: "some other project" }, { ...valid, start: 4 }, { ...valid, end: valid.end - 1 },
    { ...valid, scope: "global" }, { ...valid, value: "Chinese" }, { ...valid, when: "code reviews" },
    { ...valid, except: undefined }, { ...valid, action: "correct" }, { ...valid, key: "review.length" },
    { ...valid, value: "summary" },
  ]) {
    await rejects(applyProfiles(project, global, input, { changes: [invalid] }, check), /evidence/);
  }
  await rejects(applyProfiles(project, global, input, { changes: [valid, valid] }, check), /evidence/);
  expect((await readSnapshot(project)).version).toBeNull();
  expect((await readSnapshot(global)).version).toBeNull();
  await applyProfiles(project, global, input, { changes: [valid] }, check);
  expect(await recallProfiles(project, global, "Review the frontend client")).toEqual([]);
  expect(await recallProfiles(project, global, "Review the backend migration")).toEqual([expect.stringContaining("English")]);
  expect(await recallProfiles(project, global, "Review the backend; summary only")).toEqual([]);
});

test("explicit global scope is neutral and the matching project exception yields to the current request", async () => {
  await declare("Across all projects, from now on, use Chinese by default.", "response.language", { scope: "global", value: "Chinese" });
  const privateDeclaration = await batch("Across all projects, from now on, use English for AcmeRoadmap reviews.");
  await expect(proposeProfiles(privateDeclaration, async () => { throw new Error("private project identifier leaked"); })).resolves.toEqual({ changes: [] });
  const globalIsTopic = await batch("From now on, verify the global config.");
  await rejects(applyProfiles(project, global, globalIsTopic, { changes: [
    change(globalIsTopic, "workflow.testing", { scope: "global", value: "verify the global config" }),
  ] }, check), /evidence/);
  const globalSnapshot = await readSnapshot(global);
  const globalEntry = globalSnapshot.entries[0]!;
  expect(globalEntry.evidence).toEqual([expect.stringMatching(/^global-evidence-[0-9a-f]{32}$/)]);
  const persisted = ["PROFILE.md", "state.json"].map(name => join(global, "versions", globalSnapshot.version!, name));
  for (const file of persisted) expect(await readFile(file, "utf8")).not.toMatch(/private-session|private-run|synthetic-project|Across all projects/u);
  await declare("For this repository, from now on, use English for code reviews.", "review.language", { value: "English", when: "code reviews" });
  expect(await recallProfiles(project, global, "Review the new diff")).toEqual([expect.stringContaining("project:")]);
  expect(await recallProfiles(otherProject, global, "Review the new diff")).toEqual([expect.stringContaining("Chinese")]);
  expect(await recallProfiles(project, global, "Explain the build")).toEqual([expect.stringContaining("Chinese")]);
  expect(await recallProfiles(project, global, "Review the new diff; this time, use German.")).toEqual([]);
  expect(await recallProfiles(project, global, "Review another diff")).toEqual([expect.stringContaining("English")]);
});

test("Chinese project language shadows a cross-project default only for reviews and recall stays bounded", async () => {
  await declare("以后所有项目默认用中文。", "response.language", { scope: "global", value: "中文" });
  await declare("这个仓库以后用英语写审查报告。", "review.language", { value: "英语" });
  await declare("From now on, start code reviews with findings.", "review.order", { value: "start code reviews with findings" });
  await declare("From now on, by default, use brief answers.", "response.length", { value: "brief answers" });
  const recalled = await recallProfiles(project, global, "请审查这个修改。");
  expect(recalled).toHaveLength(2);
  expect(recalled).toEqual(expect.arrayContaining([expect.stringContaining("英语")]));
  expect(await recallProfiles(project, global, "这次用中文审查。")).not.toEqual(expect.arrayContaining([expect.stringContaining("英语")]));
  expect(await recallProfiles(otherProject, global, "请审查这个修改。")).toEqual([expect.stringContaining("中文")]);
});

test("mutually inconsistent declarations pause recall until a grounded correction; a dated exception expires", async () => {
  await declare("From now on, use French.", "response.language", { value: "French" });
  await declare("From now on, use English.", "response.language", { value: "English" });
  expect(await recallProfiles(project, global, "Explain the issue")).toEqual([]);
  expect(await showProfiles(project, global, "Explain the issue")).toContain("disputed");
  await declare("From now on, use German instead.", "response.language", { action: "correct", value: "German" });
  expect(await recallProfiles(project, global, "Explain the issue")).toEqual([expect.stringContaining("German")]);
  const date = "2026-01-03";
  const earlier = await batch(`From now on, always write brief answers until ${date}.`, project, [], Date.parse("2026-01-01"));
  await applyProfiles(project, global, earlier, { changes: [change(earlier, "response.length", { value: "brief answers", expiresAt: date })] }, check);
  expect(await showProfiles(project, global)).toContain("expired");
  expect(await recallProfiles(project, global, "Explain the issue")).toEqual([expect.stringContaining("German")]);
});

test("revoke-before-CURRENT interrupts without resurfacing the old value in another window, after undo, or on replay", async () => {
  await declare("Across all projects, from now on, use Chinese by default.", "response.language", { scope: "global", value: "Chinese" });
  const input = await batch("From now on, use English for code reviews.");
  const result = { changes: [change(input, "review.language", { value: "English", when: "code reviews" })] };
  const prior = await applyProfiles(project, global, input, result, check);
  const old = prior.entries[0]!;
  const ledger = join(project, "profile-revocations.json");
  const cancelAfterRevocation = () => { if (existsSync(ledger)) throw new Error("window closed after revocation"); };
  await rejects(mutateProfile(project, "project", old.id, "forget", undefined, cancelAfterRevocation), /window closed/);
  expect(await readFile(join(project, "CURRENT"), "utf8")).toContain(prior.version!);
  expect(await recallProfiles(project, global, "Review the code")).toEqual([expect.stringContaining("Chinese")]);
  const postUndo = await undoBatch(project, prior.version, check);
  expect(postUndo.entries.some(item => item.id === old.id)).toBeFalse();
  const replay = { ...input, baseVersion: postUndo.version, snapshot: postUndo, runId: "manual-replay" };
  await applyProfiles(project, global, replay, result, check);
  expect(await recallProfiles(project, global, "Review the code")).toEqual([expect.stringContaining("Chinese")]);
  await writeFile(ledger, "broken json");
  expect(await showProfiles(project, global)).toContain("Unavailable");
  expect(await recallProfiles(project, global, "Review the code")).toEqual([expect.stringContaining("Chinese")]);
});

test("natural withdrawal is durable and confirmed command edits create a replacement", async () => {
  const candidate: Entry = {
    id: "candidate", kind: "profile", status: "candidate", title: "response.language", body: "Chinese", evidence: ["candidate-origin"],
    meta: { scope: "project", key: "response.language", source: "candidate", confirmedAt: Date.now() - 1 },
  };
  const empty = await readSnapshot(project);
  await commitSnapshot(project, empty.version, "candidate-seed", "profile", { ...empty, entries: [candidate] }, check);
  expect(await recallProfiles(project, global, "Explain the fix")).toEqual([]);
  await rejects(mutateProfile(project, "global", candidate.id, "confirm", undefined, check), /Unknown/);
  await mutateProfile(project, "project", candidate.id, "confirm", undefined, check);
  expect(await recallProfiles(project, global, "Explain the fix")).toEqual([expect.stringContaining("Chinese")]);
  await mutateProfile(project, "project", candidate.id, "edit", "English", check);
  const edited = await readSnapshot(project);
  expect(edited.entries.map(({ status }) => status)).toEqual(["superseded", "active"]);
  const withdrawn = await declare("Forget my response.language preference.", "response.language", { action: "retract" });
  expect(withdrawn.entries).toEqual([]);
  await undoBatch(project, withdrawn.version, check);
  expect(await recallProfiles(project, global, "Explain the fix")).toEqual([]);
});

test("global batch contention keeps the project turn pending and broken ledger never advances progress", async () => {
  const input = await batch("Across all projects, from now on, prefer brief responses.");
  const result = { changes: [change(input, "response.length", { scope: "global", value: "brief responses" })] };
  await withLock(join(global, "batch.lock"), async () => {
    await rejects(applyProfiles(project, global, input, result, check), /busy/);
  });
  expect((await readSnapshot(project)).version).toBeNull();
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "profile-revocations.json"), "{");
  await rejects(applyProfiles(project, global, input, result, check), SyntaxError);
  expect((await readSnapshot(global)).version).toBeNull();
  await rm(join(project, "profile-revocations.json"));
  const published = await applyProfiles(project, global, input, result, check);
  expect(published.consumed.profile).toEqual([input.turns[0]!.id]);
  expect(await recallProfiles(otherProject, global, "Explain the issue")).toEqual([expect.stringContaining("brief responses")]);
});

test("a global commit whose acknowledgement was lost is not republished by a new run for the same turn", async () => {
  const input = await batch("Across all projects, from now on, use Chinese by default.");
  const result = { changes: [change(input, "response.language", { scope: "global", value: "Chinese" })] };
  const cancelBeforeProject = () => { if (existsSync(join(global, "CURRENT"))) throw new Error("lost global acknowledgement"); };
  await rejects(applyProfiles(project, global, input, result, cancelBeforeProject), /lost global acknowledgement/);
  expect((await readSnapshot(project)).consumed.profile).toBeUndefined();
  const globalVersion = (await readSnapshot(global)).version;
  expect(await recallProfiles(otherProject, global, "Explain the build")).toEqual([expect.stringContaining("Chinese")]);
  const retried = await applyProfiles(project, global, { ...input, runId: "fresh-run" }, result, check);
  expect(retried.consumed.profile).toEqual([input.turns[0]!.id]);
  expect((await readSnapshot(global)).version).toBe(globalVersion);
});

test("a withdrawal later in the same turn cannot be reordered into a fresh preference", async () => {
  const declaration = "From now on, use English.";
  const withdrawal = "\nForget my default language preference.";
  const input = await batch(declaration + withdrawal);
  const set = { ...change(input, "response.language", { value: "English" }), end: declaration.length };
  const retract = { ...change(input, "response.language", { action: "retract" }), start: declaration.length + 1 };
  await applyProfiles(project, global, input, { changes: [retract, set] }, check);
  expect(await recallProfiles(project, global, "Explain the build")).toEqual([]);
});
