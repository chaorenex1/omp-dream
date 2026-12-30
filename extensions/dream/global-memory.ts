import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Entry, Snapshot } from "./contracts.ts";
import { withLock } from "./disk.ts";
import { rebuildGraph } from "./graph.ts";
import { redact } from "./ingest.ts";
import { commitSnapshot, readSnapshot } from "./memory.ts";

const ELIGIBLE = { fact: true, lesson: true, meta: true };
const PRIVATE_TEXT = /(?:\b(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/])|(?:^|\s)(?:~[\\/]|\/(?:Users|home|tmp|var)\/)|\\\\|\b(?:confidential|internal.only|private context)\b|私密|保密|机密|\[(?:redacted|path)\])/iu;

function anonymize(prefix: string, value: string): string {
  return `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 40)}`;
}

function deidentify(entry: Entry, id: string): Entry | undefined {
  if (!(entry.kind in ELIGIBLE) || !entry.evidence.length || entry.meta?.shareable !== true || entry.status === "candidate") return undefined;
  const fields = [entry.title, entry.body, entry.conditions ?? "", ...(entry.tags ?? [])];
  if (fields.some(value => PRIVATE_TEXT.test(value) || redact(value) !== value)) return undefined;
  return {
    id, kind: entry.kind, status: entry.status, title: entry.title, body: entry.body,
    evidence: entry.evidence.map(evidence => anonymize("global-proof", evidence)),
    ...(entry.conditions === undefined ? {} : { conditions: entry.conditions }),
    ...(entry.tags === undefined ? {} : { tags: entry.tags }),
    ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
    meta: { shareable: true },
  };
}

export async function publishSharedEntries(directory: string, project: string, snapshot: Snapshot, check: () => void): Promise<void> {
  if (!snapshot.version || !snapshot.entries.some(entry => entry.kind in ELIGIBLE)) return;
  check();
  const existing = await readSnapshot(directory);
  if (!existing.version && !snapshot.entries.some(entry => entry.meta?.shareable === true)) return;
  const update = await withLock(join(directory, "batch.lock"), async () => {
    check();
    const global = await readSnapshot(directory);
    const entries = new Map(global.entries.map(entry => [entry.id, entry]));
    let changed = false;
    for (const entry of snapshot.entries) {
      if (!(entry.kind in ELIGIBLE)) continue;
      const id = anonymize("global-memory", JSON.stringify([project, entry.id]));
      const old = entries.get(id);
      if (!old && entry.status !== "active") continue;
      const next = deidentify(entry, id) ?? (old ? { ...old, status: "archived" as const } : undefined);
      if (!next || isDeepStrictEqual(next, old)) continue;
      entries.set(id, next);
      changed = true;
    }
    if (!changed) return global;
    const runId = anonymize("share", JSON.stringify([snapshot.version, global.version]));
    const published = await commitSnapshot(directory, global.version, runId, "deep", { ...global, entries: [...entries.values()] }, check);
    await rebuildGraph(directory, "global", published, check);
    return published;
  });
  if (update === undefined) throw new Error("全局记忆正在发布；下次空闲时重试共享记录。");
}
