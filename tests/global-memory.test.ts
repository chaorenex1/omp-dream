import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry, Snapshot } from "../extensions/dream/contracts.ts";
import { publishSharedEntries } from "../extensions/dream/global-memory.ts";
import { readSnapshot } from "../extensions/dream/memory.ts";
import { recallMemory } from "../extensions/dream/recall.ts";

const check = () => {};
const base: Snapshot = { version: "v1", previous: null, runId: "r1", stage: "deep", entries: [], consumed: {}, suppressed: [], revisions: {}, meta: {} };
const ordinary: Entry = {
  id: "before-archive", kind: "lesson", status: "active", title: "Compare listener address families",
  body: "Check the listener address before changing the client.", conditions: "A running TCP listener and a refusing connection.",
  evidence: ["private-session:raw-evidence"], tags: ["listener", "address", "families"], meta: { shareable: true },
};

test("global sharing publishes only opted-in deidentified entries and stops recalling withdrawn ones", async () => {
  const root = await mkdtemp(join(tmpdir(), "dream-global-sharing-"));
  try {
    const directory = join(root, "global");
    const project = "private-repository-identity";
    const source = {
      ...base,
      entries: [
        ordinary,
        { ...ordinary, id: "private", title: "Private workspace fact", meta: {} },
        { ...ordinary, id: "absolute", title: "Unsafe path", body: "Read C:\\Users\\Casey\\private-data", meta: { shareable: true } },
        { ...ordinary, id: "profile", kind: "profile" as const, title: "Personal profile" },
      ],
    };
    await publishSharedEntries(directory, project, source, check);
    const global = await readSnapshot(directory);
    expect(global.entries.map(entry => entry.title)).toEqual([ordinary.title]);
    const json = await readFile(join(directory, "graph.json"), "utf8");
    for (const excluded of ["Private workspace fact", "Unsafe path", "Personal profile", ordinary.id, ordinary.evidence[0]!, project]) {
      expect(json).not.toContain(excluded);
    }
    const query = "How do I compare listener address families?";
    expect((await recallMemory(join(root, "another-project"), directory, query)).join("\n")).toContain(ordinary.title);
    await publishSharedEntries(directory, project, { ...source, version: "v2" }, check);
    expect((await readSnapshot(directory)).version).toBe(global.version);
    await publishSharedEntries(directory, project, { ...source, version: "v3", entries: [{ ...ordinary, status: "archived" }] }, check);
    expect(await recallMemory(join(root, "another-project"), directory, query)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
