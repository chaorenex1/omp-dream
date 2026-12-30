import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { WEEK, type Turn } from "../extensions/dream/contracts.ts";
import { ingestTurn } from "../extensions/dream/ingest.ts";
import { commitSnapshot, readSnapshot } from "../extensions/dream/memory.ts";
import {
  changeRecallStrategy, latestReport, recallStrategy, recordFeedback, recoverJournals, runWeekly, stageRecall, writeJournal,
} from "../extensions/dream/reports.ts";

let directory: string;
const allowed = () => {};
const start = Date.UTC(2026, 11, 1);

function turn(taskId: string, time: number, message: string, source: "user" | "assistant" = "user"): Turn {
  const id = `t-${taskId}-${time}`;
  return {
    id, time, sessionId: "session", userId: `u-${id}`, assistantId: `a-${id}`, learn: false,
    evidence: [{ id: `e-${id}`, taskId, source, eventId: `u-${id}`, time: time - 1, text: message }],
  };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "omp-dream-reports-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test("recovers a committed batch without accepting an unpublished snapshot or duplicating the journal", async () => {
  const initial = await readSnapshot(directory);
  const change = { id: "new-candidate", kind: "candidate", status: "candidate", evidence: ["e-verified"] };
  const light = await commitSnapshot(directory, initial.version, "ack-lost", "light", {
    ...initial,
    meta: { journalStage: { runId: "ack-lost", stage: "light", changes: [change], tokens: 20 } },
  }, allowed);
  const deep = await commitSnapshot(directory, light.version, "ack-lost", "deep", light, allowed);
  let checks = 0;
  await expect(commitSnapshot(directory, deep.version, "prepared-only", "light", deep, () => {
    if (++checks === 3) throw new Error("interrupted before CURRENT");
  })).rejects.toThrow("interrupted before CURRENT");
  await recoverJournals(directory, allowed);
  const recovered = await latestReport(directory, false);
  expect(recovered).toContain("ack-lost");
  expect(recovered).toContain("light → deep");
  expect(recovered).toContain(deep.version!);
  expect(recovered).not.toContain("prepared-only");
  expect(recovered).toContain("new-candidate [candidate/candidate] · 依据：e-verified");
  expect(recovered).toContain("用量未知");
  expect(await latestReport(directory, false)).toBe(recovered);
});

test("replayed journal writes do not replace the final report or mix with weekly reporting", async () => {
  await writeJournal(directory, "final", { time: 1, stages: ["deep"], completed: ["deep"], tokens: 24 });
  await writeJournal(directory, "final", { time: 2, stages: ["deep"], completed: [], errors: ["late retry"] });
  const report = await latestReport(directory, false);
  expect(report).toContain("24 Token");
  expect(report).not.toContain("late retry");
  expect(await latestReport(directory, true)).toBe("暂无梦境周评。");
});

test("weekly hit ratio distinguishes confirmed help and misdirection from delivery, assistant claims, and task success", async () => {
  const entry = "project:lesson";
  for (let i = 0; i < 4; i++) {
    const request = turn(`task${i}`, start + i, i === 3 ? `Dream recall ${entry} helped` : "Synthetic preview task");
    await recordFeedback(directory, request, [entry, entry]);
    const effect = i < 2 ? "helped" : i === 2 ? "misled: chose an obsolete setting" : "helped";
    await recordFeedback(directory, turn(`task${i}`, start + 20 + i, `Correction: Dream recall ${entry} ${effect}`, i === 3 ? "assistant" : "user"), []);
  }
  await recordFeedback(directory, turn("task0", start + 25, `Dream recall ${entry} adopted`), []);
  await recordFeedback(directory, turn("task0", start + 26, `Dream recall ${entry} helped`), []);
  await recordFeedback(directory, turn("task3", start + 27, `Dream recall ${entry} helped not at all`), []);
  await recordFeedback(directory, { ...turn("task3", start + 28, `Dream recall ${entry} helped`), sessionId: "copied-branch" }, []);
  await runWeekly(directory, start + WEEK - 1, allowed);
  expect(await latestReport(directory, true)).toBe("暂无梦境周评。");
  await runWeekly(directory, start + WEEK, allowed);
  const report = await latestReport(directory, true);
  expect(report).toContain("有效记忆命中 2/3 · 未判定 1 · 误导 1 · 已送达任务 4 · 确认采用 1 · 采用未知 3");
  expect(report).toContain("chose an obsolete setting");
  expect(report).toContain("净 Token 收益不可估算");
  expect(report).not.toContain("待确认建议");
});

test("weekly uses only comparable observed Token pairs and deduplicates repeated errors per task", async () => {
  const reportCost = { model: "test/model", taskClass: "preview", acceptance: "service healthy" };
  const baseline = turn("baseline", start, "Measure baseline");
  await recordFeedback(directory, { ...baseline, meta: { usage: { tokens: 300 }, recallCost: reportCost } }, []);
  const initial = await readSnapshot(directory);
  await commitSnapshot(directory, initial.version, "known-error", "deep", {
    ...initial,
    entries: [{ id: "bad-port", kind: "reflection", status: "active", title: "Wrong port", body: "Check the port", evidence: ["e-reflection"] }],
    meta: { journalStage: { runId: "known-error", stage: "deep", tokens: 12 } },
  }, allowed);
  await writeJournal(directory, "known-error", { time: start + 2, stages: ["deep"], completed: ["deep"], tokens: 12 });
  const candidate = { ...reportCost, baselineTurnId: baseline.id };
  await recordFeedback(directory, {
    ...turn("comparable", start + 2, "Check the published preview"),
    meta: { usage: { tokens: 150 }, recallCost: candidate },
  }, ["project:bad-port"]);
  await recordFeedback(directory, {
    ...turn("mismatch", start + 3, "Check the published preview"),
    meta: { usage: { tokens: 10 }, recallCost: { ...candidate, model: "wrong/model" } },
  }, ["project:bad-port"]);
  await recordFeedback(directory, {
    ...turn("incomplete", start + 4, "Check another preview"),
    incomplete: true, meta: { usage: { tokens: 30 }, recallCost: candidate },
  }, ["project:bad-port"]);
  await recordFeedback(directory, turn("comparable", start + 7, "Dream known error project:bad-port repeated"), []);
  await recordFeedback(directory, turn("comparable", start + 8, "Dream known error project:bad-port repeated"), []);
  await recordFeedback(directory, turn("mismatch", start + 9, "Dream known error project:bad-port avoided"), []);
  await recordFeedback(directory, turn("unresolved", start + 10, "Dream known error project:bad-port unknown"), []);
  await recordFeedback(directory, turn("absent", start + 11, "Dream known error project:missing repeated"), []);
  await runWeekly(directory, start + WEEK, allowed);
  const report = await latestReport(directory, true);
  expect(report).toContain("重复犯错 project:bad-port：1/2 · 未判定 1");
  expect(report).not.toContain("project:missing");
  expect(report).toContain("实测任务用量 490 Token");
  expect(report).toContain("净 Token 收益估算 138（1 对：基线 300 − 实际 150 − 梦境 12）");
});

test("a later write revocation does not publish a journal receipt", async () => {
  let checked = 0;
  await expect(writeJournal(directory, "blocked", { time: start }, () => {
    if (++checked === 3) throw new Error("disabled");
  })).rejects.toThrow("disabled");
  expect(await latestReport(directory, false)).toBe("暂无梦境日记。");
});

test("weekly retains the interrupted cutoff and puts events on its exact boundary in the next period", async () => {
  await recordFeedback(directory, turn("first", start, "First task"), ["project:first"]);
  await recordFeedback(directory, turn("boundary", start + WEEK, "Next task"), ["project:boundary"]);
  await runWeekly(directory, start, allowed);
  let checks = 0;
  await expect(runWeekly(directory, start + WEEK, () => {
    if (++checks === 4) throw new Error("interrupted before weekly publication");
  })).rejects.toThrow("interrupted before weekly publication");
  await Promise.all([
    runWeekly(directory, start + 2 * WEEK + 1, allowed),
    runWeekly(directory, start + 2 * WEEK + 1, allowed),
  ]);
  const first = await latestReport(directory, true);
  expect(first).toContain("未判定 1（暂无可评估样本） · 误导 0 · 已送达任务 1");
  await recordFeedback(directory, turn("boundary", start + WEEK + 10, "Dream recall project:boundary helped"), []);
  await runWeekly(directory, start + 2 * WEEK + 1, allowed);
  expect(await latestReport(directory, true)).toContain("有效记忆命中 1/1 · 未判定 0");
});

test("offline catch-up covers at most one report and stays aligned to its anchor", async () => {
  await recordFeedback(directory, turn("first", start, "First task"), []);
  await runWeekly(directory, start, allowed);
  await runWeekly(directory, start + 22 * 24 * 60 * 60 * 1000, allowed);
  const catchup = await latestReport(directory, true);
  expect(catchup).toContain("暂无可评估样本");
  await runWeekly(directory, start + 4 * WEEK - 1, allowed);
  expect(await latestReport(directory, true)).toBe(catchup);
  await runWeekly(directory, start + 4 * WEEK, allowed);
  expect(await latestReport(directory, true)).not.toBe(catchup);
});

test("an exact stashed delivery attaches to a persisted final turn even after missing its feedback callback", async () => {
  const time = start + 1_000;
  const entry = "project:lesson";
  const branch: SessionEntry[] = [
    { type: "message", id: "user-1", parentId: null, timestamp: new Date(time - 900).toISOString(),
      message: { role: "user", content: "Check the preview service.", timestamp: time - 900 } },
    { type: "message", id: "assistant-1", parentId: "user-1", timestamp: new Date(time).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Task completed." }], timestamp: time, stopReason: "stop", api: "openai-completions", provider: "openai", model: "synthetic",
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
  ];
  await stageRecall(directory, "session", "user-1", [entry], time - 800, allowed, { strategy: { hops: 2, version: "default" }, hops: { [entry]: 2 } });
  await stageRecall(directory, "other-session", "user-1", ["project:not-delivered"], time - 800, allowed);
  const saved = await ingestTurn(directory, branch, { sessionId: "session", learn: false, now: time, check: allowed });
  const feedback = turn(saved!.evidence[0]!.taskId, time + 200, "Correction: Dream recall project:lesson helped");
  await recordFeedback(directory, feedback, []);
  await runWeekly(directory, time + WEEK, allowed);
  const report = await latestReport(directory, true);
  expect(report).toContain("有效记忆命中 1/1 · 未判定 0");
  expect(report).not.toContain("not-delivered");
});

async function recommendTrial(): Promise<string> {
  const entry = "project:two-hop";
  for (let i = 0; i < 2; i++) {
    await recordFeedback(directory, turn(`trial-${i}`, start + i, "Diagnose"), [entry], allowed, { strategy: { hops: 2, version: "default" }, hops: { [entry]: 2 } });
    await recordFeedback(directory, turn(`trial-${i}`, start + 100 + i, `Dream recall ${entry} irrelevant`), []);
  }
  await runWeekly(directory, start + WEEK, allowed);
  const weekly = await latestReport(directory, true);
  const suggestion = weekly.match(/待确认建议 (recall-\d+)/);
  expect(suggestion).not.toBeNull();
  return suggestion![1]!;
}

test("strategy recommendation never changes recall without confirmation and an unretained trial expires", async () => {
  const suggestion = await recommendTrial();
  const now = start + WEEK;
  expect(recallStrategy(await readSnapshot(directory), now)).toEqual({ hops: 2, version: "default" });
  const denied = await changeRecallStrategy(directory, "trial", suggestion, now, async () => false, allowed);
  expect(denied).toBe(false);
  expect(recallStrategy(await readSnapshot(directory), now)).toEqual({ hops: 2, version: "default" });
  await changeRecallStrategy(directory, "trial", suggestion, now, async () => true, allowed);
  const active = await readSnapshot(directory);
  expect(recallStrategy(active, now).hops).toBe(1);
  expect(recallStrategy(active, now + WEEK - 1).hops).toBe(1);
  const expiredAt = now + WEEK + 1_000;
  expect(recallStrategy(active, expiredAt)).toEqual({ hops: 2, version: "default" });
  await expect(changeRecallStrategy(directory, "keep", suggestion, expiredAt, async () => true, allowed)).rejects.toThrow("已到期");
  await expect(changeRecallStrategy(directory, "trial", suggestion, expiredAt, async () => true, allowed)).rejects.toThrow("已失效");
});

test("keeping a trial requires separate confirmation and preserves only the chosen strategy", async () => {
  const suggestion = await recommendTrial();
  const now = start + WEEK;
  await changeRecallStrategy(directory, "trial", suggestion, now, async () => true, allowed);
  await changeRecallStrategy(directory, "keep", suggestion, now + 1, async () => true, allowed);
  expect(recallStrategy(await readSnapshot(directory), now + 2 * WEEK)).toEqual({ hops: 1, version: `kept-${suggestion}` });
  expect(recallStrategy(await readSnapshot(join(directory, "neighbor")), now + 2 * WEEK)).toEqual({ hops: 2, version: "default" });
});
