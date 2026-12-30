import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { skillPathKey } from "../extensions/dream/ingest.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEEK, type BatchInput, type Evidence, type PythonStep, type Snapshot, type Turn } from "../extensions/dream/contracts.ts";
import { assertEvolutionPythonInput, Evolution } from "../extensions/dream/evolution.ts";
import { runWorker } from "../extensions/dream/worker-client.ts";
import { SkillPackages, skillPackageDigest } from "../extensions/dream/skill-packages.ts";

const time = 1_800_000_000_000;
const hour = 3_600_000;
const snapshot: Snapshot = { version: null, previous: null, runId: null, stage: null, entries: [], consumed: {}, suppressed: [], revisions: {}, meta: {} };
const skill = "---\nname: inspect-port\ndescription: Compare resolved addresses with active listeners.\n---\nCheck which address family is listening before changing the client.\n";
const docs = "# Listener reference\nSeparate absent listeners from address family mismatches.\n";
const check = () => {};
const words = [
  "Verify the address family before retrying the client.", "Diagnose an IPv6 connection refusal for a running preview.",
  "Report no active listener when the service has stopped.", "Private synthetic transfer answer: use the IPv4 watch socket.",
  "Use a separate socket probe to verify listener availability.", "Check the configuration decision about a wrong address.",
  "Assess the alternate client and choose the first check.",
];

function turn(i: number, overrides: Partial<Evidence> = {}, options: Partial<Turn> = {}): Turn {
  return { id: `turn-${i}`, sessionId: `session-${i}`, userId: `user-${i}`, assistantId: `assistant-${i}`, time: time + i * hour, learn: true,
    evidence: [{ id: `original-${i}`, source: "user", text: words[i] ?? `Synthetic independent task ${i}.`, taskId: `task-${i}`, eventId: `event-${i}`, time: time + i * hour, shareable: true, ...overrides }], ...options };
}

async function fixture<T>(fn: (root: string, evolution: Evolution, inventory: SkillPackages) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "dream-evolution-fixture-"));
  try {
    return await fn(root, new Evolution(root, join(root, "synthetic-project")), new SkillPackages(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type Group = { id: string; role: "search" | "selection" | "regression" | "holdout" | "validation"; turns: Turn[] };
type Row = { taskId: string; armId: string; model: string | null; tokens: number; items: Record<string, boolean> };
type Task = {
  id: string; groupId: string; role: Group["role"]; input: { request: string; context: string };
  checks: { id: string; criterion: string; evidenceIds: string[]; required: boolean; method: "text"; assertion: { field: string; op: "contains"; value: string } }[];
};
type Arms = { id: string; packages: { id: string; name: string; files: Record<string, string> }[] }[];
type PrepareInput = { groups: Group[] };

function task(group: Group): Task {
  return { id: group.id, groupId: group.id, role: group.role, input: { request: "Suggest the first diagnosis step.", context: "A synthetic fixture." },
    checks: [{ id: "behavior", criterion: "Identify the correct first check.", evidenceIds: [group.turns[0]!.evidence[0]!.id], required: true, method: "text" as const, assertion: { field: "answer", op: "contains", value: "listener" } }] };
}

function response<T extends object>(value: T) {
  return { ...value, calls: [], versions: { dspy: "3.5.1", gepa: "0.1.4" } };
}

function comparison(input: unknown, score: (task: Task, arm: Arms[number]) => { model: string | null; pass: boolean }) {
  const { tasks, arms } = input as { tasks: Task[]; arms: Arms };
  const outcomes: Row[] = tasks.flatMap(task => arms.map(arm => {
    const { model, pass } = score(task, arm);
    return { taskId: task.id, armId: arm.id, model, tokens: 5, items: { behavior: pass } };
  }));
  return response({ outcomes, tasks });
}

function batch(data: Record<string, unknown>, stage: "learn" | "review", now: number): BatchInput {
  return { runId: "run-test", projectId: "project-test", baseVersion: null, stages: [stage], seed: 1, now, turns: [], snapshot, data };
}

async function run(evolution: Evolution, input: BatchInput, compute: (step: PythonStep, data: unknown) => unknown, onAck?: (kind: string, ack: Snapshot) => unknown) {
  const results = new Map<PythonStep, unknown>();
  let current = snapshot;
  let sealed: unknown;
  await runWorker(input, {
    async model() { throw new Error("Model calls belong to the Python subprocess bridge."); },
    async python(step, value) {
      if (step === "holdout") {
        expect(sealed).toBeDefined();
        expect(value).toEqual(sealed);
        value = sealed;
      } else assertEvolutionPythonInput(input, step, value, results);
      const result = await compute(step, value);
      results.set(step, result);
      return result;
    },
    async propose(proposal) {
      current = await evolution.commit(proposal, input, current, check, results);
      sealed = current.meta.evolutionHoldout;
      const value = proposal.value;
      if (value && typeof value === "object" && "kind" in value && typeof value.kind === "string") await onAck?.(value.kind, current);
      return current;
    },
  }, new AbortController().signal);
}

async function initialDraft(evolution: Evolution, turns: Turn[]) {
  const now = time + 12 * hour;
  const prepared = await evolution.prepare("learn", turns, now);
  expect(prepared).not.toBeNull();
  await run(evolution, batch(prepared!, "learn", now), (step, data) => {
    expect(step).toBe("draft");
    expect(JSON.stringify(data)).not.toContain("EXCLUDED-PROFILE-MATERIAL");
    expect(JSON.stringify(data)).not.toContain("Private synthetic transfer answer");
    return response({ feedback: "Candidate requires independent comparison.", drafts: [{ name: "inspect-port", files: { "SKILL.md": skill, "references/listeners.md": docs }, parentIds: [], evidenceIds: ["original-0"], reason: "Retain the observed diagnostic sequence.", focus: "" }] });
  });
  // Completing the reserved turns records local feedback without invoking another model.
  if (turns.length <= 5) expect(await evolution.prepare("learn", turns, now)).toBeNull();
}

test("per-turn drafting captures feedback immediately, protects profile and holdout inputs, and honors the 168-hour boundary", async () => {
  await fixture(async (root, evolution, inventory) => {
    const turns = [0, 1, 2, 3].map(i => turn(i));
    turns[0]!.evidence.push({ ...turn(8).evidence[0]!, profileOnly: true, text: "EXCLUDED-PROFILE-MATERIAL" });
    const boundary = turn(4, { text: "Exactly at the decision boundary." }, { time: time + WEEK });
    await initialDraft(evolution, turns);
    expect(JSON.parse(await evolution.insights()).recent).toHaveLength(4);
    expect((await inventory.inspect()).entries).toEqual([]);
    expect(await evolution.prepare("review", [...turns, boundary], time + 167 * hour)).toBeNull();
    const due = await evolution.prepare("review", [...turns, boundary], time + WEEK);
    expect(due).not.toBeNull();
    expect(JSON.stringify(due)).not.toContain("Private synthetic transfer answer");
    expect(JSON.stringify(due)).not.toContain("Exactly at the decision boundary");
    const observed: string[] = [];
    await run(evolution, batch(due!, "review", time + WEEK), async (step, data) => {
      observed.push(step);
      if (step === "prepare") {
        const { groups } = data as { groups: Group[] };
        expect(groups.map(group => group.role)).toEqual(["selection", "regression"]);
        return response({ tasks: groups.map(task), unavailable: [] });
      }
      if (step === "evaluate") return comparison(data, (task, arm) => ({ model: "fixture/memory", pass: task.role === "regression" || arm.packages.length > 0 }));
      if (step === "holdout") {
        expect(await readFile(join(root, "managed-skills", "inspect-port", "references", "listeners.md"), "utf8")).toBe(docs);
        const { groups, arms } = data as { groups: Group[]; arms: Arms };
        expect(groups.map(group => group.role)).toEqual(["holdout"]);
        expect(JSON.stringify(groups)).toContain("Private synthetic transfer answer");
        return comparison({ tasks: groups.map(task), arms }, (_, arm) => ({ model: "fixture/memory", pass: arm.packages.length === 0 }));
      }
      throw new Error(`Unexpected ${step}`);
    });
    expect(observed).toEqual(["prepare", "evaluate", "holdout"]);
    const journal = JSON.parse(await evolution.insights()).review;
    expect(journal.decision.published).toBeString();
    expect(journal.holdoutAudit.outcomes.some((row: Row) => row.armId === journal.decision.arm && !row.items.behavior)).toBe(true);
    expect((await inventory.inspect()).entries.map(entry => entry.name)).toEqual(["inspect-port"]);
    expect(await evolution.prepare("review", turns, time + WEEK + hour)).toBeNull();
  });
});

test("a new skill occupying a manual name is renamed before its independent comparison", async () => {
  await fixture(async (root, _evolution, inventory) => {
    const evolution = new Evolution(root, join(root, "synthetic-project"), () => ["inspect-port"]);
    const turns = [0, 1, 2].map(i => turn(i));
    await initialDraft(evolution, turns);
    const due = await evolution.prepare("review", turns, time + WEEK);
    await run(evolution, batch(due!, "review", time + WEEK), (step, data) => {
      if (step === "prepare") return response({ tasks: (data as PrepareInput).groups.map(task), unavailable: [] });
      return comparison(data, (sample, arm) => ({ model: "fixture/memory",
        pass: sample.role === "regression" || arm.packages[0]?.files["SKILL.md"]?.includes("name: inspect-port-dream-1\n") === true }));
    });
    expect((await inventory.inspect()).entries.map(item => item.name)).toEqual(["inspect-port-dream-1"]);
  });
});

test("unknown or mismatched model blocks publication despite favorable raw scores", async () => {
  await fixture(async (_root, evolution, inventory) => {
    const turns = [0, 1, 2].map(i => turn(i));
    await initialDraft(evolution, turns);
    const due = await evolution.prepare("review", turns, time + WEEK);
    await run(evolution, batch(due!, "review", time + WEEK), (step, data) => {
      if (step === "prepare") {
        const input = data as PrepareInput;
        return response({ tasks: input.groups.map(task), unavailable: [] });
      }
      if (step === "evaluate") return comparison(data, (_, arm) => ({ model: arm.packages.length ? "fixture/other" : "fixture/memory", pass: arm.packages.length > 0 }));
      throw new Error(`Unexpected ${step}`);
    });
    expect((await inventory.inspect()).entries).toEqual([]);
    const decision = JSON.parse(await evolution.insights()).review.decision;
    expect(decision.comparison.results.outcomes.every((row: Row) => row.items.behavior === null)).toBe(true);
    expect(decision.reason).toContain("model mismatch");
  });
});

test("resuming after publication does not re-run selection or overwrite the chosen package", async () => {
  await fixture(async (root, evolution, inventory) => {
    const turns = [0, 1, 2, 3].map(i => turn(i));
    await initialDraft(evolution, turns);
    const now = time + WEEK;
    const due = await evolution.prepare("review", turns, now);
    await expect(run(evolution, batch(due!, "review", now), (step, data) => {
      if (step === "prepare") {
        const input = data as PrepareInput;
        return response({ tasks: input.groups.map(task), unavailable: [] });
      }
      if (step === "evaluate") return comparison(data, (task, arm) => ({ model: "fixture/memory", pass: task.role === "regression" || arm.packages.length > 0 }));
      throw new Error(`Unexpected ${step}`);
    }, (kind) => { if (kind === "decision") throw new Error("simulated lost decision acknowledgment"); })).rejects.toThrow("simulated lost decision acknowledgment");
    const first = (await inventory.inspect()).batches.map(item => item.batchId);
    expect(first).toHaveLength(1);
    const restarted = new Evolution(root, join(root, "synthetic-project"));
    const resume = await restarted.prepare("review", turns, now + 2 * WEEK);
    expect(JSON.stringify(resume)).not.toContain("Private synthetic transfer answer");
    await run(restarted, batch(resume!, "review", now + 2 * WEEK), (step, data) => {
      expect(step).toBe("holdout");
      const { groups, arms } = data as { groups: Group[]; arms: Arms };
      return comparison({ tasks: groups.map(task), arms }, () => ({ model: "fixture/memory", pass: true }));
    });
    expect((await inventory.inspect()).batches.map(item => item.batchId)).toEqual(first);
    expect((await restarted.status())).toContain(new Date(time + 2 * WEEK).toISOString());
  });
});

test("weekly selection rejects regression even when the candidate improves independent tasks", async () => {
  await fixture(async (root, evolution, inventory) => {
    const files = { "SKILL.md": skill, "references/listeners.md": docs };
    const original = await inventory.publish({
      batchId: "synthetic-old", action: "publish", reason: "Fixture prior version", evidenceIds: ["synthetic-fixture"],
      targets: [{ name: "inspect-port", family: "fixture-family", expected: null, after: { files, digest: skillPackageDigest(files), shareable: true } }],
    }, check);
    const turns = [0, 1, 2].map(i => turn(i));
    const before = await evolution.prepare("learn", turns, time + 2 * hour);
    await run(evolution, batch(before!, "learn", time + 2 * hour), (step, data) => {
      expect(step).toBe("draft");
      const input = data as { current: Arms[number]["packages"] };
      return response({ feedback: "Try a revision.", drafts: [{ name: "inspect-port", files: { ...files, "SKILL.md": skill.replace("before changing", "after changing") },
        parentIds: [input.current[0]!.id], evidenceIds: ["original-0"], reason: "Compare a different troubleshooting sequence.", focus: "" }] });
    });
    const due = await evolution.prepare("review", turns, time + WEEK);
    await run(evolution, batch(due!, "review", time + WEEK), (step, data) => {
      if (step === "prepare") {
        const input = data as PrepareInput;
        return response({ tasks: input.groups.map(task), unavailable: [] });
      }
      if (step === "evaluate") return comparison(data, (task, arm) => ({ model: "fixture/memory", pass: task.role === "regression" ? arm.id === "current" : arm.id.startsWith("candidate-") }));
      throw new Error(`Unexpected ${step}`);
    });
    expect((await inventory.inspect()).batches.map(item => item.batchId)).toEqual([original.batchId]);
    expect(await readFile(join(root, "managed-skills", "inspect-port", "SKILL.md"), "utf8")).toBe(skill);
    const decision = JSON.parse(await evolution.insights()).review.decision;
    expect(decision.arm).toBe("current");
    expect(decision.comparison.results.criteria).toMatchObject([{ gained: [expect.any(String)], lost: [expect.any(String)] }]);
  });
});

test("a branch copy does not become a selection source for the skill it taught", async () => {
  await fixture(async (_root, evolution, inventory) => {
    const first = turn(0);
    const copied = turn(1, { taskId: first.evidence[0]!.taskId, text: first.evidence[0]!.text });
    const others = [turn(2), turn(3)];
    const data = await evolution.prepare("learn", [first, copied, ...others], time + 4 * hour);
    await run(evolution, batch(data!, "learn", time + 4 * hour), (step) => {
      expect(step).toBe("draft");
      return response({ feedback: "Draft grounded in original task.", drafts: [{ name: "inspect-port", files: { "SKILL.md": skill },
        parentIds: [], evidenceIds: ["original-0"], reason: "Separate the diagnostic steps.", focus: "" }] });
    });
    const due = await evolution.prepare("review", [first, copied, ...others], time + WEEK);
    await run(evolution, batch(due!, "review", time + WEEK), (step, data) => {
      if (step === "prepare") {
        const input = data as PrepareInput;
        expect(input.groups.flatMap(group => group.turns.map(turn => turn.id))).toEqual(["turn-2", "turn-3"]);
        return response({ tasks: input.groups.map(task), unavailable: [] });
      }
      if (step === "evaluate") return comparison(data, () => ({ model: "fixture/memory", pass: true }));
      throw new Error(`Unexpected ${step}`);
    });
    expect((await inventory.inspect()).entries).toEqual([]);
  });
});

test("Chinese near-duplicate requests cannot become independent selection evidence", async () => {
  await fixture(async (_root, evolution) => {
    const text = "请先检查本机调试服务是否正在监听正确的网络地址然后再修改客户端配置";
    const turns = [turn(0, { text }), turn(1, { text: text.replace("调试", "测试") }), turn(2), turn(3)];
    const now = time + 4 * hour;
    const input = await evolution.prepare("learn", turns, now);
    await run(evolution, batch(input!, "learn", now), () => response({ feedback: "Compare listener symptoms.", drafts: [{
      name: "inspect-port", files: { "SKILL.md": skill }, parentIds: [], evidenceIds: ["original-0"], reason: "Identify the listener.", focus: "",
    }] }));
    const due = await evolution.prepare("review", turns, time + WEEK);
    expect(due?.evolution).toMatchObject({ groups: [
      { role: "selection", turns: [{ id: "turn-2" }] },
      { role: "regression", turns: [{ id: "turn-3" }] },
    ] });
  });
});

test("focused search receives only separate search and validation groups; an unfinished turn is not success", async () => {
  await fixture(async (_root, evolution, inventory) => {
    const turns = [0, 1, 2, 3, 4, 5].map(i => turn(i));
    turns.push(turn(6, {}, { incomplete: true }));
    const now = time + 7 * hour;
    const first = await evolution.prepare("learn", turns, now);
    await run(evolution, batch(first!, "learn", now), step => {
      expect(step).toBe("draft");
      return response({ feedback: "No skill change needed.", drafts: [] });
    });
    const next = await evolution.prepare("learn", turns, now);
    const steps: string[] = [];
    await run(evolution, batch(next!, "learn", now), (step, data) => {
      steps.push(step);
      if (step === "draft") {
        return response({ feedback: "One known action still fails.", drafts: [{ name: "inspect-port", files: { "SKILL.md": skill, "references/listeners.md": docs },
          parentIds: [], evidenceIds: ["original-5"], reason: "Improve the first decision.", focus: "Check for absence of a listener." }] });
      }
      if (step === "prepare") {
        const input = data as PrepareInput;
        expect(input.groups.map(group => group.role)).toEqual(["search", "validation"]);
        expect(input.groups.flatMap(group => group.turns.map(turn => turn.id))).toEqual(["turn-5", "turn-4"]);
        return response({ tasks: input.groups.map(task), unavailable: [] });
      }
      if (step === "search") {
        const input = data as { tasks: Task[]; focus: string };
        expect(input.tasks.map(task => task.role)).toEqual(["search", "validation"]);
        expect(input.focus).toBe("Check for absence of a listener.");
        return response({ baseline: [], initial: [], reason: "An independently scored search variant.", variants: [{ id: "gepa-fixture", parentIds: ["initial"], packages: [
          { name: "inspect-port", id: "gepa-fixture:inspect-port", files: { "SKILL.md": skill + "Check whether the service is running.\n", "references/listeners.md": docs } },
        ] }] });
      }
      throw new Error(`Unexpected ${step}`);
    });
    expect(steps).toEqual(["draft", "prepare", "search"]);
    expect(await evolution.prepare("learn", turns, now)).toBeNull();
    expect(JSON.parse(await evolution.insights()).candidates.map((candidate: { kind: string }) => candidate.kind)).toEqual(["draft", "variant"]);
    expect((await inventory.inspect()).entries).toEqual([]);
  });
});

test("citing a shared instruction cannot publish a package drafted with another private instruction", async () => {
  await fixture(async (_root, evolution, inventory) => {
    const mixed = turn(0);
    mixed.evidence.push({ ...turn(8).evidence[0]!, shareable: false, text: "Synthetic project-only method uses the fennel switch." });
    const turns = [mixed, turn(1), turn(2)];
    await initialDraft(evolution, turns);
    const candidate = JSON.parse(await evolution.insights()).candidates[0];
    expect(candidate.shareable).toBe(false);
    expect(await evolution.prepare("review", turns, time + WEEK)).toBeNull();
    expect((await inventory.inspect()).entries).toEqual([]);
  });
});

test("late read receipts bind to unique historical bytes, not the live path or a repeated description", async () => {
  await fixture(async (root, evolution, inventory) => {
    const name = "inspect-port";
    const later = skill.replace("Compare resolved addresses with active listeners.", "Inspect listener readiness.") + "Review the process log.\n";
    for (const [batchId, expected, body] of [["v1", null, skill], ["v2", "v1", later]] as const) {
      const files = { "SKILL.md": body, "references/listeners.md": docs };
      await inventory.publish({ batchId, action: "publish", reason: "Synthetic version", evidenceIds: ["test"],
        targets: [{ name, family: "fixture", expected, after: { files, digest: skillPackageDigest(files), shareable: true } }] }, check);
    }
    const reads = [skill, later, docs].map((body, i) => ({
      eventId: `file-${i}`, kind: "read", name, contentSha256: createHash("sha256").update(body).digest("hex"),
      pathKey: skillPathKey(join(root, "managed-skills", name, i === 2 ? "references/listeners.md" : "SKILL.md")),
    }));
    const listing = { name, pathKey: reads[0]!.pathKey, inPrompt: true,
      descriptionSha256: createHash("sha256").update("Compare resolved addresses with active listeners.").digest("hex") };
    const receipt = turn(0, {}, { evidence: [], meta: { skillReads: reads, skillList: [listing] } });
    expect(await evolution.prepare("learn", [receipt], time)).toBeNull();
    expect(JSON.parse(await evolution.insights()).recent[0][1].bindings).toEqual({ "file-0": "v1", "file-1": "v2", "file-2": "unknown", "visible:inspect-port": "v1" });
    expect(await evolution.weeklyUsage(time, time + WEEK)).toContain("v1：1 个任务");
    expect(await evolution.weeklyUsage(time + WEEK, time + 2 * WEEK)).toBe("");
  });
});

test("seven-day reviews merge packages, retain unrelated checks after a correction and restore the old combination on regression", async () => {
  await fixture(async (root, evolution, inventory) => {
    const turns = [0, 1, 2, 3, 4].map(i => turn(i));
    const names = ["inspect-port", "inspect-client"];
    const merge = "inspect-network";
    async function draft(now: number, next: string[]) {
      const prepared = await evolution.prepare("learn", turns, now);
      await run(evolution, batch(prepared!, "learn", now), (step, data) => {
        expect(step).toBe("draft");
        const { turn, current } = data as { turn: Turn; current: Arms[number]["packages"] };
        return response({ feedback: "Synthetic procedure.", drafts: next.map(name => ({
          name, files: { "SKILL.md": skill.replace("inspect-port", name) }, parentIds: current.map(pkg => pkg.id),
          evidenceIds: [turn.evidence[0]!.id], reason: "Cover both address checks.", focus: "",
        })) });
      });
    }
    async function review(week: number, wanted: string[]) {
      const now = time + week * WEEK;
      const prepared = await evolution.prepare("review", turns, now);
      await run(evolution, batch(prepared!, "review", now), (step, data) => {
        if (step === "prepare") {
          const tasks = (data as PrepareInput).groups.map(group => {
            const sample = task(group);
            if (group.turns[0]?.id === "turn-2") {
              const first = sample.checks[0]!;
              if (week === 1) sample.checks.push({ ...first, id: "still-required", criterion: "Preserve diagnostics." });
              else {
                first.criterion = "Check the corrected endpoint first.";
                first.evidenceIds = ["original-40"];
              }
            }
            return sample;
          });
          return response({ tasks, unavailable: [] });
        }
        if (step === "holdout") {
          const { groups, arms } = data as { groups: Group[]; arms: Arms };
          return comparison({ tasks: groups.map(task), arms }, () => ({ model: "fixture/memory", pass: true }));
        }
        expect(step).toBe("evaluate");
        expect(JSON.stringify(data)).not.toContain("Private synthetic transfer answer");
        expect(JSON.stringify(data)).not.toContain(words[5]!);
        const { tasks, arms } = data as { tasks: Task[]; arms: Arms };
        const results = comparison(data, (sample, arm) => ({ model: "fixture/memory", pass: sample.role === "regression" ||
          (arm.packages.length === wanted.length && wanted.every(name => arm.packages.some(pkg => pkg.name === name))) }));
        for (const row of results.outcomes) {
          const sample = tasks.find(item => item.id === row.taskId)!;
          if (sample.checks.some(item => item.id === "still-required")) row.items["still-required"] = true;
        }
        expect(arms.length).toBeGreaterThan(1);
        return results;
      });
    }
    await draft(time + 6 * hour, names);
    await review(1, names);
    expect((await inventory.inspect()).entries.map(item => item.name)).toEqual([...names].sort());
    turns.push(turn(40, { text: "Correction: check the corrected endpoint first.", correction: true, taskId: "task-2", time: time + WEEK + hour }, { time: time + WEEK + hour }));
    for (const i of [5, 6, 7, 8]) turns.push(turn(i, {}, { time: time + WEEK + i * hour }));
    await draft(time + WEEK + 10 * hour, [merge]);
    await review(2, [merge]);
    const merged = await inventory.inspect();
    expect(merged.entries.map(item => item.name)).toEqual([merge]);
    expect(merged.batches.at(-1)?.action).toBe("merge");
    const report = JSON.parse(await evolution.insights()).review;
    expect(report.taskCriteria.flatMap((item: Task) => item.checks)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "behavior", revision: 2, rule: expect.objectContaining({ revision: 2, replaces: 1 }) }),
      expect.objectContaining({ id: "still-required", revision: 1 }),
    ]));
    for (const i of [9, 10, 11, 12, 13]) turns.push(turn(i, {}, { time: time + 2 * WEEK + i * hour }));
    await review(3, names);
    const restored = await inventory.inspect();
    expect(restored.batches.at(-1)).toMatchObject({ action: "rollback", rollbackOf: merged.batches.at(-1)?.batchId });
    expect(restored.entries.map(item => item.name)).toEqual([...names].sort());
    expect(await readFile(join(root, "managed-skills", names[0]!, "SKILL.md"), "utf8")).toBe(skill);
  });
});

test("an authorized empty first turn still anchors catch-up; offline empty periods do not start Python", async () => {
  await fixture(async (_root, evolution) => {
    const history = [turn(0, {}, { learn: false, time: time - 3 * WEEK }), turn(1, {}, { time, evidence: [] })];
    expect(await evolution.prepare("learn", history, time)).toBeNull();
    expect(await evolution.prepare("review", history, time + 22 * 24 * hour)).toBeNull();
    expect(await evolution.status()).toContain(new Date(time + 4 * WEEK).toISOString());
    const before = await evolution.insights();
    expect(await evolution.prepare("review", history, time + 22 * 24 * hour)).toBeNull();
    expect(await evolution.insights()).toBe(before);
  });
});
