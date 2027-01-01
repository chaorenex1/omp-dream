import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BatchInput, Completion, Snapshot, WorkerCapabilities } from "../extensions/dream/contracts.ts";
import { validateMemory } from "../extensions/dream/phases.ts";
import { runWorker } from "../extensions/dream/worker-client.ts";

const now = 1_820_000_000_000;
const title = "Synthetic IPv4 reachability";
const body = "IPv4 comparison reached the local service.";
const evidenceId = "t1:result";
const extraction = { entries: [{ title, body, conditions: "IPv4-only service", tags: ["reachability"], evidenceIds: [evidenceId], kind: "fact", outcome: "observed", specialCase: false }] };

function fixture(): BatchInput {
  return {
    runId: "synthetic-memory-worker", projectId: "synthetic-project", seed: 1, now,
    baseVersion: null, stages: ["light", "deep"],
    snapshot: { version: null, previous: null, runId: null, stage: null, entries: [], consumed: {}, suppressed: [], revisions: {}, meta: {} },
    turns: [{
      id: "t1", sessionId: "fixture", userId: "u1", assistantId: "a1", time: now, learn: false, evidence: [
        { id: evidenceId, taskId: "task1", eventId: "result", time: now, source: "tool", text: body },
      ]
    }],
  };
}

const unavailablePython = () => Promise.reject(new Error("Memory worker must not call Python."));

function commit(batch: BatchInput, snapshot: Snapshot, proposal: Parameters<WorkerCapabilities["propose"]>[0]): Snapshot {
  if (proposal.stage !== "light" && proposal.stage !== "deep") throw new Error("Unexpected stage.");
  const draft = validateMemory(proposal.stage, batch, snapshot, proposal.value);
  return { ...draft, stage: proposal.stage, previous: snapshot.version, runId: batch.runId, version: `version-${proposal.stage}` };
}

// A packaged OMP can provide its modules to the extension but not to a new Bun Worker.
async function runWithoutHost(batch: BatchInput, caps: WorkerCapabilities) {
  const dir = await mkdtemp(join(tmpdir(), "dream-worker-"));
  try {
    await cp(join(import.meta.dir, "../extensions/dream"), dir, { recursive: true });
    await mkdir(join(dir, "node_modules"));
    const client: { runWorker: typeof runWorker } = await import(join(dir, "worker-client.ts"));
    await client.runWorker(batch, caps, AbortSignal.timeout(3000));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("without host modules the worker hands deep the acknowledged light candidates and publishes one proposal per stage", async () => {
  const batch = fixture();
  let current = batch.snapshot;
  const calls: string[] = [];
  await runWithoutHost(batch, {
    model: async ({ input }) => {
      const work = input as { tasks?: { evidence: { id: string }[] }[]; candidates?: { id: string; candidateKey: string }[] };
      if (work.tasks) {
        calls.push("extract");
        return { value: { entries: [{ ...extraction.entries[0], evidenceIds: [work.tasks[0]!.evidence[0]!.id] }] } };
      }
      expect(current.version).toBe("version-light");
      const candidate = work.candidates?.[0];
      expect(candidate).toBeDefined();
      if (calls.at(-1) === "light") {
        expect(candidate?.id).toBe(current.entries[0]?.id);
        calls.push("reflect");
        return { value: { changes: [], reviews: [] } };
      }
      calls.push("consolidate");
      return { value: { operations: [{ candidateKey: candidate?.candidateKey, action: "added", priorIds: [] }] } };
    },
    python: unavailablePython,
    propose: async proposal => {
      current = commit(batch, current, proposal);
      calls.push(proposal.stage);
      return current;
    },
  });
  expect(calls).toEqual(["extract", "light", "reflect", "consolidate", "deep"]);
  expect(current.entries).toMatchObject([{ kind: "fact", status: "active", evidence: [evidenceId] }]);
});

test("cancellation while awaiting inference discards a late valid response before publication", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Completion>();
  let publications = 0;
  let completed = false;
  const batch = fixture();
  const running = runWorker(batch, {
    model: () => { entered.resolve(); return response.promise; },
    python: unavailablePython,
    propose: async () => { publications += 1; return batch.snapshot; },
  }, controller.signal).finally(() => { completed = true; });
  await entered.promise;
  controller.abort(new Error("fixture gate revoked"));
  expect(completed).toBe(false);
  response.resolve({ value: extraction });
  await expect(running).rejects.toThrow("fixture gate revoked");
  expect(completed).toBe(true);
  expect(publications).toBe(0);
});

test("failure at main's commit seam aborts the batch and never dispatches deep", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await expect(runWorker(fixture(), {
    model: async ({ input }) => {
      calls.push("model");
      const { tasks } = input as { tasks: { evidence: { id: string }[] }[] };
      return { value: { entries: [{ ...extraction.entries[0], evidenceIds: [tasks[0]!.evidence[0]!.id] }] } };
    },
    python: unavailablePython,
    propose: async ({ stage }) => { calls.push(stage); throw new Error("base version changed"); },
  }, controller.signal, reason => controller.abort(reason))).rejects.toThrow("base version changed");
  expect(controller.signal.aborted).toBe(true);
  expect(calls).toEqual(["model", "light"]);
});
