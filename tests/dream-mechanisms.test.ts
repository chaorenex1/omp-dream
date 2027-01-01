import { expect, test } from "bun:test";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";
import type { BatchInput, Entry, Evidence, Inference, Snapshot, Turn } from "../extensions/dream/contracts.ts";
import { operateMemory, validateMemory, workerMemorySnapshot } from "../extensions/dream/phases.ts";

const now = 1_820_000_000_000;
const conditions = "IPv4-only local service";
const success = "Request reaches the service using the IPv4 address.";
const failure = "Request does not reach the service using the IPv4 address.";
const title = "IPv4 address reachability";
const quote = (id: string, extra: Partial<Evidence> = {}): Evidence => ({
  id, taskId: `task-${id}`, eventId: `event-${id}`, source: "tool", time: now - 100, text: success, ...extra,
});
const turn = (id: string, ...evidence: Evidence[]): Turn => ({
  id, sessionId: "synthetic", userId: `u-${id}`, assistantId: `a-${id}`, time: now - 99, learn: false, evidence,
});
const snapshot = (...entries: Entry[]): Snapshot => ({
  version: null, previous: null, runId: null, stage: null, entries, consumed: {}, suppressed: [], revisions: {}, meta: {},
});
const batch = (s: Snapshot, turns: Turn[] = [], evidence: Evidence[] = []): BatchInput => ({
  runId: "memory-test", projectId: "synthetic-project", baseVersion: s.version, stages: ["light", "deep"],
  seed: 1, now, turns, snapshot: s, data: { evidence },
});
const proposal = (evidenceIds: string[], extra = {}) => ({
  title, body: success, conditions, tags: ["reachability", "local-diagnostics"], evidenceIds, specialCase: false, ...extra,
});
const candidate = (id: string, ids: string[], extra: Partial<Entry> = {}): Entry => ({
  id, kind: "candidate", status: "candidate", title, body: success, conditions, tags: ["reachability"], evidence: ids,
  meta: { targetKind: "fact", outcome: "observed", specialCase: false }, ...extra,
});
const fact = (id: string, ids: string[], extra: Partial<Entry> = {}): Entry => ({
  id, kind: "fact", status: "active", title, body: success, conditions, tags: ["reachability"], evidence: ids, ...extra,
});
const add = (candidateKey: string) => ({ candidateKey, action: "added", priorIds: [] });
const deep = (operations: unknown[], reviews: unknown[] = [], changes: unknown[] = []) => ({
  reflection: { reviews, changes }, consolidation: operations.length ? { operations } : null,
});
const noInference = () => Promise.reject(new Error("Model must not run"));

test("deep receives only relevant material but can merge an identical claim under an unrelated title", async () => {
  const previous = fact("prior", ["old"], { title: "Unrelated historical heading", tags: [] });
  const s = snapshot(previous, candidate("c", ["new"]));
  const b = batch(s, [], [quote("old", { text: "Unrelated historical evidence" }), quote("new")]);
  const view = workerMemorySnapshot(b, s, true);
  expect(JSON.stringify(view)).not.toContain("Unrelated historical");
  expect(view.entries.map(item => item.id)).toEqual(["c"]);
  const proposal = await operateMemory("deep", { ...b, snapshot: view, data: {} }, view, async request => {
    const content = request.input as { prior?: unknown[]; candidates: { duplicateIds: string[] }[] };
    if (content.prior) return { value: { changes: [], reviews: [] } };
    expect(content.candidates[0]!.duplicateIds).toEqual(["prior"]);
    return { value: { operations: [{ action: "merged", candidateKey: "c", priorIds: ["prior"] }] } };
  });
  const next = validateMemory("deep", b, s, proposal);
  expect(next.entries).toMatchObject([{ id: "prior", evidence: ["old", "new"] }]);
});

test("light exposes 20 task records, defers the remainder and does not expose profile-only or duplicate executions", async () => {
  const roots = Array.from({ length: 21 }, (_, i) => quote(`e-${i}`));
  const duplicate = quote("copy", { executionId: "exec-1", taskId: roots[0]!.taskId });
  roots[0]!.executionId = "exec-1";
  const privatePreference = quote("private", { source: "user", profileOnly: true, text: "my private preferences" });
  const turns = roots.map((root, i) => turn(`t-${i.toString().padStart(2, "0")}`, root, ...(i === 0 ? [duplicate, privatePreference] : [])));
  const s = snapshot();
  const b = batch(s, turns);
  const first = await operateMemory("light", b, s, (request) => {
    const input = request.input as { tasks: { evidence: { id: string }[] }[] };
    expect(input.tasks).toHaveLength(20);
    expect(input.tasks[0]?.evidence).toHaveLength(1);
    return Promise.resolve({ value: { entries: [proposal([input.tasks[0]!.evidence[0]!.id], { kind: "fact", outcome: "observed" })] } });
  });
  const saved = validateMemory("light", b, s, first);
  expect(saved.entries).toMatchObject([{ kind: "candidate", evidence: ["copy"] }]);
  expect(saved.consumed.light).toEqual(turns.slice(0, 20).map((item) => item.id));
  const resumed = await operateMemory("light", b, saved, (request) => {
    expect(request.input).toMatchObject({ tasks: [{ turnId: "t-20" }] });
    return Promise.resolve({ value: { entries: [] } });
  });
  expect(validateMemory("light", b, saved, resumed).consumed.light).toHaveLength(21);
  expect(() => validateMemory("light", b, s, {
    extraction: { entries: [proposal(["private"], { kind: "fact", outcome: "observed" })] },
  })).toThrow(/out-of-scope/);
  expect(s.entries).toEqual([]);
});

test("a long tool loop retains the last verification and both ends of its output in model input", async () => {
  const s = snapshot();
  const tools = Array.from({ length: 25 }, (_, i) => quote(`tool-${i}`, { time: now - 50 + i, text: `check ${i}` }));
  tools[24]!.text = "local revision " + ".".repeat(600) + "OMITTED" + ".".repeat(400) + "remote revision";
  const b = batch(s, [turn("long", ...tools)]);
  const result = await operateMemory("light", b, s, async request => {
    const { tasks } = request.input as { tasks: { evidence: { id: string; text: string }[] }[] };
    const shown = tasks[0]!.evidence;
    expect(shown).toHaveLength(20);
    expect(shown[0]?.text).toBe("check 0");
    const last = shown.at(-1)!;
    expect(last.text).toBe("local revision " + ".".repeat(51) + "\n\n...[truncated]...\n\n" + ".".repeat(29) + "remote revision");
    return { value: { entries: [proposal([last.id], { kind: "fact", outcome: "observed" })] } };
  });
  expect(validateMemory("light", b, s, result).entries[0]?.evidence).toEqual(["tool-24"]);
});

test("OMP rejects mixed-task citations before yield but accepts a follow-up in the same task", async () => {
  const s = snapshot();
  const b = batch(s, [turn("a", quote("first")), turn("b", quote("other")), turn("c", quote("follow", { taskId: "task-first" }))]);
  const result = await operateMemory("light", b, s, async request => {
    const validator = buildOutputValidator(request.schema).validator!;
    const { tasks } = request.input as { tasks: { evidence: { id: string }[] }[] };
    const ids = tasks.map(task => task.evidence[0]!.id);
    const cite = (id: string) => ({ entries: [proposal([ids[0]!, id], { kind: "fact", outcome: "observed" })] });
    expect(validator.validate(cite(ids[1]!)).success).toBe(false);
    expect(validator.validate(cite("foreign")).success).toBe(false);
    const value = cite(ids[2]!);
    expect(validator.validate(value).success).toBe(true);
    return { value };
  });
  expect(validateMemory("light", b, s, result).entries[0]?.evidence).toEqual(["first", "follow"]);
  expect(() => validateMemory("light", b, s, { extraction: { entries: [
    proposal(["first", "other"], { kind: "fact", outcome: "observed" }),
  ] } })).toThrow(/single task/);
});

test("reflection yield requires a selected, observed candidate and direct evidence for a lesson", async () => {
  const s = snapshot(candidate("verified", ["test", "guess"]), candidate("open", ["ask"], { meta: { outcome: "unresolved" } }));
  const b = batch(s, [], [quote("test"), quote("guess", { source: "assistant" }), quote("ask", { source: "user", text: "Why?" })]);
  const result = await operateMemory("deep", b, s, async request => {
    const input = request.input as { prior?: unknown[]; candidates: { id: string; evidenceIds: string[]; candidateKey: string }[] };
    if (!input.prior) return { value: { operations: input.candidates.map(c => add(c.candidateKey)) } };
    const validator = buildOutputValidator(request.schema).validator!;
    const [observed, guess] = input.candidates.find(c => c.id === "verified")!.evidenceIds;
    const lesson = (candidateKey: string, source: string, extra = {}) => ({
      reviews: [], changes: [proposal([source], { candidateKey, kind: "lesson", body: "Compare listener addresses.", ...extra })],
    });
    expect(validator.validate(lesson("foreign", observed!)).success).toBe(false);
    expect(validator.validate(lesson("open", observed!)).success).toBe(false);
    expect(validator.validate(lesson("verified", guess!)).success).toBe(false);
    expect(validator.validate(lesson("verified", observed!, { check: "Check again" })).success).toBe(false);
    expect(validator.validate(lesson("verified", observed!, { conditions: "" })).success).toBe(false);
    const value = lesson("verified", observed!);
    expect(validator.validate(value).success).toBe(true);
    return { value };
  });
  const saved = validateMemory("deep", b, s, result);
  expect(saved.entries.find(e => e.kind === "lesson")?.evidence).toEqual(["test"]);
  expect(saved.entries.find(e => e.id === "open")?.status).toBe("candidate");
});

test("deep reads the committed light draft and keeps an unconfirmed cause out of fact memory", async () => {
  const s = snapshot();
  const query = quote("question", { source: "user", text: "Why is localhost failing?" });
  const guess = quote("guess", { source: "assistant", taskId: query.taskId, text: "Possibly IPv6" });
  const root = quote("tested");
  const b = batch(s, [turn("t1", query, guess), turn("t2", root)]);
  const light = validateMemory("light", b, s, { extraction: { entries: [
    proposal(["question", "guess"], { kind: "fact", outcome: "observed", title: "Speculative IPv6 cause" }),
    proposal(["tested"], { kind: "fact", outcome: "observed" }),
  ] } });
  const calls: Inference[] = [];
  const workerResult = await operateMemory("deep", b, light, (request) => {
    calls.push(request);
    const input = request.input as { candidates: { id: string; outcome?: string; candidateKey: string; evidenceIds: string[] }[] };
    if (calls.length === 1) {
      expect(input.candidates.map((entry) => entry.id)).toEqual(expect.arrayContaining(light.entries.map((entry) => entry.id)));
      const uncertain = input.candidates.find((item) => item.outcome === "unresolved")!;
      return Promise.resolve({ value: { reviews: [], changes: [
        proposal(uncertain.evidenceIds, { kind: "meta", candidateKey: uncertain.id, boundary: "unknown", check: "Check address resolution first." }),
      ] } });
    }
    expect(input.candidates).toHaveLength(1);
    return Promise.resolve({ value: { operations: [add(input.candidates[0]!.candidateKey)] } });
  });
  const saved = validateMemory("deep", b, light, structuredClone(workerResult));
  expect(calls).toHaveLength(2);
  expect(saved.entries.filter((entry) => entry.kind === "fact").map((entry) => entry.evidence)).toEqual([["tested"]]);
  expect(saved.entries.find((entry) => entry.kind === "meta")?.meta?.boundary).toBe("unknown");
  expect(saved.entries.find((entry) => entry.kind === "candidate")?.title).toBe("Speculative IPv6 cause");
  expect(await operateMemory("deep", b, saved, noInference)).toEqual({ reflection: null, consolidation: null });
});

test("new observation updates a known task candidate without losing earlier evidence", () => {
  const first = quote("first", { source: "user", text: "Why is it failing?", taskId: "same-task" });
  const late = quote("late", { taskId: first.taskId });
  const s = snapshot();
  const start = batch(s, [turn("t-first", first)]);
  const saved = validateMemory("light", start, s, { extraction: { entries: [proposal([first.id], { kind: "fact", outcome: "unresolved" })] } });
  const old = saved.entries[0]!;
  saved.consumed.deep = [old.id];
  const retry = batch(saved, [turn("t-late", late)], [first]);
  const updated = validateMemory("light", retry, saved, { extraction: { entries: [proposal([late.id], { kind: "fact", outcome: "observed" })] } });
  expect(updated.entries).toMatchObject([{ id: old.id, evidence: [first.id, late.id], meta: { outcome: "observed" } }]);
  expect(updated.consumed.deep).toEqual([]);
});

test("consolidation keeps an old stable ID, unifies references, and cannot mint a foreign or duplicate prior", () => {
  const one = quote("one", { executionId: "same" });
  const copy = quote("copy", { executionId: "same" });
  const two = quote("two");
  const s = snapshot(fact("p", [one.id]), candidate("c1", [copy.id]), candidate("c2", [two.id]));
  const b = batch(s, [], [one, copy, two]);
  const original = structuredClone(s);
  const merged = { candidateKey: "c1", action: "merged", priorIds: ["p"] };
  for (const bad of [
    { ...deep([]), consolidation: { operations: [] } },
    deep([merged, { ...merged, candidateKey: "c2" }]),
    deep([{ ...merged, priorIds: ["another-project-id"] }]),
    deep([{ ...merged, resultEntry: "overwrite with new body" }]),
    deep([add("c1")]),
  ]) expect(() => validateMemory("deep", b, s, bad)).toThrow(/Invalid Dream memory proposal/);
  expect(s).toEqual(original);
  const out = validateMemory("deep", b, s, deep([merged]));
  expect(out.entries).toMatchObject([{ id: "p", status: "active", evidence: ["one", "two"] }]);
  expect(out.revisions).toMatchObject({ c1: "p", c2: "p" });
});

test("conflicting independent measurements stop old conclusions without silently replacing them", () => {
  const a = quote("old", { time: now - 1000 });
  const b = quote("new", { text: failure });
  const before = snapshot(fact("prior", [a.id]), candidate("next", [b.id], { body: failure }));
  const input = batch(before, [], [a, b]);
  const review = { candidateKey: "next", priorId: "prior", action: "dispute", check: "Repeat the reachability test with the recorded listener settings." };
  const disputed = validateMemory("deep", input, before, deep([], [review]));
  expect(disputed.entries.find((entry) => entry.id === "prior")).toMatchObject({ status: "disputed", links: [{ rel: "contradicts", to: "next" }] });
  expect(disputed.entries.find((entry) => entry.kind === "meta")).toMatchObject({ status: "review", meta: { boundary: "review" } });
  expect(disputed.entries.find((entry) => entry.id === "next")?.status).toBe("candidate");
  expect(() => validateMemory("deep", input, before, deep([{ candidateKey: "next", action: "superseded", priorIds: ["prior"] }], [
    { ...review, action: "replace" },
  ]))).toThrow(/clear same-condition correction/);
  const correction = quote(b.id, { source: "user", correction: true, text: "I verified the previous reachability result was wrong." });
  const replacement = validateMemory("deep", batch(before, [], [a, correction]), before, deep([
    { candidateKey: "next", action: "superseded", priorIds: ["prior"] },
  ], [{ ...review, action: "replace" }]));
  expect(replacement.entries.find((entry) => entry.id === "prior")?.status).toBe("superseded");
  const fresh = replacement.entries.find((entry) => entry.status === "active")!;
  expect(fresh.links).toContainEqual({ to: "prior", rel: "supersedes", verified: true, evidence: ["new"] });
  expect(replacement.revisions.prior).toBe(fresh.id);
});

test("two independent opposite results in the first batch remain disputed instead of publishing both", () => {
  const roots = [quote("positive"), quote("negative", { text: failure })];
  const s = snapshot();
  const b = batch(s, [turn("t1", roots[0]!), turn("t2", roots[1]!)]);
  const light = validateMemory("light", b, s, { extraction: { entries: [
    proposal(["positive"], { kind: "fact", outcome: "observed" }),
    proposal(["negative"], { kind: "fact", outcome: "observed", body: failure }),
  ] } });
  const result = validateMemory("deep", b, light, deep([]));
  expect(result.entries.map((entry) => [entry.kind, entry.status])).toEqual([
    ["candidate", "disputed"], ["candidate", "disputed"],
  ]);
  expect(result.entries[0]?.links?.[0]).toMatchObject({ to: result.entries[1]?.id, rel: "contradicts", verified: false });
  const extra = quote("third-observation", { time: now - 30 });
  const followup = { ...result, entries: [...result.entries, candidate("repeat", [extra.id])] };
  const sources = [...roots, extra];
  const stillDisputed = validateMemory("deep", batch(followup, [], sources), followup, deep([]));
  expect(stillDisputed.entries.find((entry) => entry.id === "repeat")?.status).toBe("disputed");
  const corrected = quote("correction", { source: "user", correction: true, time: now - 10 });
  const tested = quote("fresh-test", { time: now - 5 });
  const resolved = { ...stillDisputed, entries: [...stillDisputed.entries, candidate("resolved", [corrected.id, tested.id])] };
  const afterCorrection = validateMemory("deep", batch(resolved, [], [...sources, corrected, tested]), resolved, deep([add("resolved")]));
  expect(afterCorrection.entries.filter((entry) => entry.status === "active").map((entry) => entry.evidence)).toEqual([
    [corrected.id, tested.id],
  ]);
});

test("a new environment marks the old method for review; new same-condition corroboration restores it", () => {
  const a = quote("first", { time: now - 1000 });
  const b = quote("changed", { text: "Environment upgraded to dual stack." });
  const old = fact("prior", [a.id]);
  const before = snapshot(old, candidate("change", [b.id], { conditions: "Dual stack local service", body: b.text }));
  const review = { candidateKey: "change", priorId: old.id, action: "review", check: "Check listener settings after the upgrade." };
  const draft = validateMemory("deep", batch(before, [], [a, b]), before, deep([add("change")], [review]));
  expect(draft.entries.find((entry) => entry.id === "prior")).toMatchObject({ status: "review", meta: { check: review.check } });
  const c = quote("new-proof");
  const resumed = { ...draft, entries: [...draft.entries, candidate("restored", [c.id])] };
  const restored = validateMemory("deep", batch(resumed, [], [a, b, c]), resumed, deep([
    { candidateKey: "restored", action: "merged", priorIds: ["prior"] },
  ], [{ ...review, candidateKey: "restored", action: "restore", check: "Repeated IPv4 test under the original listener conditions." }]));
  expect(restored.entries.find((entry) => entry.id === "prior")).toMatchObject({ status: "active", evidence: [a.id, c.id] });
  expect(restored.entries.find((entry) => entry.kind === "meta")).toMatchObject({ meta: { boundary: "verified", lastVerifiedAt: c.time } });
});

test("cycles cannot promote and a revoked source disables dependent knowledge without inference", async () => {
  const revoked = quote("old", { revoked: true });
  const valid = quote("valid");
  const x = quote("x", { source: "derived", derivedFrom: ["y"] });
  const y = quote("y", { source: "derived", derivedFrom: ["x"] });
  const s = snapshot(fact("lost", [revoked.id]), fact("dependent", [valid.id], {
    links: [{ rel: "depends_on", to: "lost", verified: true }],
  }), candidate("cycle", [x.id]), fact("independently-supported", [revoked.id, valid.id]));
  const b = batch(s, [], [revoked, valid, x, y]);
  const proposal = await operateMemory("deep", b, s, noInference);
  const updated = validateMemory("deep", b, s, proposal);
  expect(updated.entries.map((entry) => entry.status)).toEqual(["review", "review", "candidate", "active"]);
  expect(updated.entries[1]?.links?.[0]?.verified).toBe(false);
  expect(updated.entries[3]?.evidence).toEqual([valid.id]);
  expect(updated.meta.memoryStage).toMatchObject({ rejected: ["cycle"] });
});

test("deep caps both model requests and retains extra candidates and synthesized lessons for the next batch", async () => {
  const roots = Array.from({ length: 21 }, (_, i) => quote(`observation-${i}`));
  const s = snapshot(...roots.map((root, i) => candidate(`candidate-${i.toString().padStart(2, "0")}`, [root.id], {
    title: `Observable diagnostic case ${i}`, body: `The local service returned observable result ${i}.`,
  })));
  const b = batch(s, [], roots);
  let calls = 0;
  const output = await operateMemory("deep", b, s, (request) => {
    const input = request.input as {
      candidates: { id: string; evidenceIds: string[]; candidateKey: string }[];
      prior?: Entry[];
    };
    calls++;
    expect(input.candidates).toHaveLength(20);
    if (calls === 1) {
      expect(input.prior).toEqual([]);
      const first = input.candidates[0]!;
      return Promise.resolve({ value: { reviews: [], changes: [
        proposal(first.evidenceIds, { kind: "lesson", candidateKey: first.id, body: "Compare the result with the listening interface." }),
      ] } });
    }
    return Promise.resolve({ value: { operations: input.candidates.map((item) => add(item.candidateKey)) } });
  });
  const after = validateMemory("deep", b, s, output);
  expect(calls).toBe(2);
  expect(after.entries.filter((entry) => entry.kind === "fact")).toHaveLength(20);
  expect(after.entries.filter((entry) => entry.kind === "candidate").map((entry) => entry.body)).toEqual([
    "The local service returned observable result 20.", "Compare the result with the listening interface.",
  ]);
  expect(after.consumed.deep).toHaveLength(20);
});

test("a repeated execution cannot satisfy independent-task evidence for a pitfall", () => {
  const one = quote("one", { executionId: "single-run" });
  const copy = quote("copy", { executionId: "single-run" });
  const separate = quote("copy", { executionId: "new-run" });
  const s = snapshot(candidate("a", [one.id]), candidate("b", [copy.id]));
  const pitfall = proposal([one.id, copy.id], {
    candidateKey: "a", supportKeys: ["b"], kind: "meta", boundary: "pitfall", check: "Verify the address family before changing settings.",
  });
  const payload = deep([add("a")], [], [pitfall]);
  expect(() => validateMemory("deep", batch(s, [], [one, copy]), s, payload)).toThrow(/independent tasks/);
  const result = validateMemory("deep", batch(s, [], [one, separate]), s, payload);
  expect(result.entries.find((entry) => entry.kind === "meta")?.meta?.boundary).toBe("pitfall");
});

test("sharing opt-in is specific to the named safe lesson and cannot extend to other records", () => {
  const observation = quote("test");
  const permission = quote("permission", { source: "user", shareable: true, text: 'Share "Check service reachability" across projects.' });
  const lessonMeta = { targetKind: "lesson", outcome: "observed", specialCase: false };
  const s = snapshot(candidate("approved", [observation.id, permission.id], {
    meta: lessonMeta, title: "Check service reachability", body: "Compare the client address family with the listening interface.", conditions: "A service uses one family.",
  }), candidate("unrelated", [observation.id, permission.id], {
    meta: lessonMeta, title: "Always restart services", body: "Restart the service before diagnostics.", conditions: "During diagnostics.",
  }));
  const out = validateMemory("deep", batch(s, [], [permission, observation]), s, deep([add("approved"), add("unrelated")]));
  expect(out.entries.find((entry) => entry.title === "Check service reachability")?.meta?.shareable).toBe(true);
  expect(out.entries.find((entry) => entry.title === "Always restart services")?.meta?.shareable).toBeUndefined();
});
