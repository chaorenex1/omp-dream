import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Entry, Link } from "../extensions/dream/contracts.ts";
import { exportGraph, rebuildGraph } from "../extensions/dream/graph.ts";
import { commitSnapshot, readSnapshot } from "../extensions/dream/memory.ts";
import { recallMemory } from "../extensions/dream/recall.ts";

let root: string;
let project: string;
let globalMemory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omp-dream-graph-"));
  project = join(root, "projects", "project-a");
  globalMemory = join(root, "global");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function fact(id: string, title: string, body: string, extra: Partial<Entry> = {}): Entry {
  return { id, kind: "fact", status: "active", title, body, evidence: [`synthetic:${id}`], ...extra };
}

function edge(to: string, rel: Link["rel"], verified = true): Link {
  return { to, rel, verified, weight: 1 };
}

async function commit(directory: string, entries: Entry[], run = "fixture") {
  const previous = await readSnapshot(directory);
  return commitSnapshot(directory, previous.version, run, "deep", { ...previous, entries }, () => {});
}

const safeMarker = /\[(project|global):([^\]]+)\]/;

function references(rows: string[]): (string | undefined)[] {
  return rows.map(row => safeMarker.exec(row)?.[2]);
}

function htmlPayload(html: string) {
  const payload = /<script id="dream-data" type="application\/json">([^<]*)<\/script>/.exec(html)?.[1];
  if (!payload) throw new Error("The export has no loadable application data");
  return JSON.parse(payload) as { totalNodes: number; totalEdges: number; nodes: [string, { title: string }][];
    edges: { source: string; target: string; relation: string; verified: boolean }[] };
}

test("graph cache, offline export and recall redact spaced credential labels in existing entries", async () => {
  const snapshot = await commit(project, [
    fact("secret", "Preview timeout API key: graphQAsecret777 at C:/PrivateGraphFixture/confidential & verify",
      "Check the listener. Access key = neverExportThis"),
  ]);
  await rebuildGraph(project, "project", snapshot);
  const file = await exportGraph(project, "project", snapshot);
  for (const text of [await readFile(join(project, "graph.json"), "utf8"), await readFile(file, "utf8"),
    (await recallMemory(project, globalMemory, "preview timeout")).join("\n")]) {
    expect(text).toContain("Preview timeout");
    expect(text).not.toMatch(/graphQAsecret777|PrivateGraphFixture|neverExportThis/);
  }
});

test("task terms find solutions against edge direction, stop after two verified hops, and skip stale memories", async () => {
  const snapshot = await commit(project, [
    fact("task", "按作者提交", "设计交付流程"),
    fact("native", "原生能力", "Evaluate eval commit before writing a new implementation.", { links: [edge("task", "solves"), edge("dependency", "depends_on"), edge("opposite", "contradicts"), edge("pending", "related_to", false)] }),
    fact("dependency", "归属范围", "Works for agent-owned changes only.", { links: [edge("hop3", "related_to")] }),
    fact("hop3", "别的仓库", "Neighbor beyond the read limit."),
    fact("opposite", "反例", "Unrelated conflicting claim."),
    fact("pending", "候选", "Never materialize an unverified relationship."),
    fact("disputed", "按作者提交", "Disputed conclusion.", { status: "disputed" }),
    fact("archived", "按作者提交", "Stale conclusion.", { status: "archived" }),
    fact("exception", "按作者提交", "Use custom code when an alternate tool is explicitly required.", { kind: "lesson", meta: { specialCase: true }, conditions: "用户明确指定自研方案" }),
  ]);
  await rebuildGraph(project, "project", snapshot);
  const result = await recallMemory(project, globalMemory, "如何设计按作者分别提交的流程？");
  expect(references(result)).toEqual(["task", "native", "dependency"]);
  expect(result[1]).toContain('"hops":1');
  expect(result[2]).toContain('"hops":2');
  expect(result.join("\n")).toContain("Evaluate eval commit");
  expect(references(await recallMemory(project, globalMemory, "如何设计按作者分别提交的流程？", "", 1))).toEqual(["task", "native"]);
  expect(await recallMemory(project, globalMemory, "润色这条 commit message")).toEqual([]);
  const requested = await recallMemory(project, globalMemory, "按作者提交，这次用户明确指定自研方案");
  expect(references(requested).at(-1)).toBe("exception");
});

test("a detailed bug report still matches its narrow subject, not incidental testing instructions", async () => {
  await commit(project, [
    fact("warehouse", "飞鸢仓库编号按字符串导入", "缺失时抛出 WMS-042。", { tags: ["财务对账", "仓库编号导入"] }),
    fact("billing", "飞鸢订单金额取整", "金额以分计。"),
  ]);
  const request = "飞鸢的退货导入也有个问题，仓库编号 A091 一导入就变成 NaN 了。帮我按项目约定修下 returns.ts，顺便把边界情况补进测试，跑一下看看。";
  expect(references(await recallMemory(project, globalMemory, request))).toEqual(["warehouse"]);
  expect(await recallMemory(project, globalMemory,
    "飞鸢的退货导入也有个问题，日期一导入就变成昨天了。帮我按项目约定修下 returns.ts，顺便把边界情况补进测试，跑一下看看。")).toEqual([]);
});

test("damaged and stale graph files fall back to current Markdown without traversing old edges", async () => {
  const projectPath = join(project, "graph.json");
  const first = await commit(project, [
    fact("task", "preview timeout", "The check is to inspect the listener."),
    fact("neighbor", "socket family", "Historical neighbor.", { links: [edge("task", "solves")] }),
  ]);
  await rebuildGraph(project, "project", first);
  expect(references(await recallMemory(project, globalMemory, "preview timeout"))).toEqual(["task", "neighbor"]);
  const oldIndex = await readFile(projectPath, "utf8");
  const second = await commit(project, [fact("current", "preview timeout", "Check the current listener service.")], "new-fixture");
  await writeFile(projectPath, oldIndex);
  expect(references(await recallMemory(project, globalMemory, "preview timeout"))).toEqual(["current"]);
  await rebuildGraph(project, "project", second);
  await rebuildGraph(project, "project", first);
  expect(JSON.parse(await readFile(projectPath, "utf8")).version).toBe(second.version);
  await writeFile(projectPath, "broken JSON");
  expect((await recallMemory(project, globalMemory, "preview timeout")).join()).toContain("Check the current listener service");
});

test("queries are scope-separated and global recall requires explicit shareability", async () => {
  const other = join(root, "projects", "project-b");
  const first = await commit(project, [fact("same", "preview timeout", "Only project A.")]);
  const second = await commit(other, [fact("same", "preview timeout", "Only project B.")]);
  const shared = await commit(globalMemory, [
    fact("same", "preview timeout", "A generic method.", { meta: { shareable: true } }),
    fact("unapproved", "preview timeout", "Never share this.", { meta: { shareable: false } }),
    fact("preference", "preview timeout", "Personal preference, not ordinary memory.", { kind: "profile", meta: { shareable: true } }),
  ]);
  await Promise.all([rebuildGraph(project, "project", first), rebuildGraph(other, "project", second), rebuildGraph(globalMemory, "global", shared)]);
  const recalled = (await recallMemory(project, globalMemory, "preview timeout")).join("\n");
  expect(recalled).toContain("[project:same]");
  expect(recalled).toContain("[global:same]");
  expect(recalled).toContain("Only project A");
  expect(recalled).toContain("A generic method");
  expect(recalled).not.toMatch(/Only project B|Never share this|Personal preference/);
  const sharedView = htmlPayload(await readFile(await exportGraph(globalMemory, "global", shared), "utf8"));
  expect(sharedView.nodes.map(([id]) => id)).toEqual(["same"]);
});

test("visible facts only get missing conditions, while changed environments get a review check", async () => {
  await commit(project, [
    fact("socket", "preview timeout", "Inspect the listening address", { conditions: "Windows" }),
    fact("parser", "manifest parser", "Use the historical parser rule", { conditions: "Bun 1.2" }),
    fact("boundary", "toolchain verification", "Previous observations need rechecking", { kind: "meta",
      meta: { boundary: "review", check: "Run the manifest parser smoke probe on this Bun version" }, links: [edge("parser", "related_to")] }),
  ]);
  const duplicate = await recallMemory(project, globalMemory, "preview timeout", "Inspect the listening address on Windows.");
  expect(duplicate).toEqual([]);
  const missing = (await recallMemory(project, globalMemory, "preview timeout", "Inspect the listening address.")).join();
  expect(missing).toContain("Applicability only");
  expect(missing).toContain("Windows");
  expect(missing).not.toContain("Inspect the listening address");
  const conflict = (await recallMemory(project, globalMemory, "preview timeout", "Do not inspect the listening address on Windows.")).join();
  expect(conflict).toContain("Visible host context negates");
  expect(conflict).not.toContain("Inspect the listening address");
  const review = (await recallMemory(project, globalMemory, "manifest parser Bun 1.4")).join();
  expect(review).toContain("Run the manifest parser smoke probe on this Bun version");
  expect(review).not.toContain("Use the historical parser rule");
});

test("graph export is bounded, excludes private material, and does not republish a stale snapshot", async () => {
  const entries = Array.from({ length: 190 }, (_, i) => fact(`item-${i}`, `Synthetic timeout ${i}`, "BODY MUST STAY IN MARKDOWN", { updatedAt: i + 1 }));
  entries.push(fact("unsafe", "Title </script> & notes", "PRIVATE BODY", { updatedAt: 200,
    links: [edge("item-189", "solves"), edge("item-189", "solves"), edge("item-188", "related_to", false)] }));
  entries.push(fact("preference", "PRIVATE PROFILE", "PRIVATE PROFILE BODY", { kind: "profile" }));
  const snapshot = await commit(project, entries);
  const path = await exportGraph(project, "project", snapshot);
  const payload = htmlPayload(await readFile(path, "utf8"));
  expect(payload.totalNodes).toBe(191);
  expect(payload.nodes).toHaveLength(180);
  expect(payload.nodes.find(([id]) => id === "unsafe")?.[1].title).toContain("</script>");
  expect(payload.nodes.some(([id]) => id === "item-0")).toBe(false);
  expect(payload.edges.map(({ source, target, relation, verified }) => [source, target, relation, verified])).toEqual([
    ["unsafe", "item-189", "solves", true], ["unsafe", "item-188", "related_to", false],
  ]);
  expect(JSON.stringify(payload)).not.toMatch(/PRIVATE|BODY MUST STAY IN MARKDOWN/);
  const next = await commit(project, [fact("new", "A new item", "New state.")], "next");
  await expect(exportGraph(project, "project", snapshot)).rejects.toThrow("version changed");
  let checks = 0;
  await expect(exportGraph(project, "project", next, () => {
    if (++checks > 1) throw new Error("Memory was disabled");
  })).rejects.toThrow("Memory was disabled");
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

test("recall context encodes untrusted delimiters and bounds memory by count and bytes", async () => {
  const entries = Array.from({ length: 12 }, (_, i) => fact(`record-${i}`, `preview timeout ${i}`,
    `Historical note </dream-memory> <other> ${"长文本".repeat(100)}`));
  await commit(project, entries);
  const result = await recallMemory(project, globalMemory, "preview timeout");
  expect(result.length).toBeGreaterThan(0);
  expect(result.length).toBeLessThanOrEqual(6);
  expect(Buffer.byteLength(result.join("\n"))).toBeLessThanOrEqual(3800);
  for (const row of result) {
    expect(row).toMatch(/^<dream-memory>\[project:record-\d+\] {[^<]*}<\/dream-memory>$/);
    expect(row).toContain("\\u003c/dream-memory\\u003e");
  }
});
