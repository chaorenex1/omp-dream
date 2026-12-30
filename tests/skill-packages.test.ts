import { afterEach, beforeEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { runScriptCase } from "../extensions/dream/skill-scripts.ts";
import { existsSync, mkdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillPackages, skillPackageDigest, type SkillPackageChanges } from "../extensions/dream/skill-packages.ts";

let profile: string;
let repo: SkillPackages;
const allow = () => {};
const managed = (...parts: string[]) => join(profile, "managed-skills", ...parts);

beforeEach(async () => {
  profile = await mkdtemp(join(tmpdir(), "dream-skill-packages-"));
  repo = new SkillPackages(profile);
});

afterEach(async () => {
  await rm(profile, { recursive: true, force: true });
});

function contents(name: string, body = "Check the current inputs before acting.") {
  return {
    "SKILL.md": `---\nname: ${name}\ndescription: Identify relevant inputs.\n---\n\n${body}\n`,
    "references/guide.md": "# Guide\r\n\r\nInspect the assumptions first.\r\n",
    "assets/template.txt": "<input>\n",
  };
}

function target(name: string, body?: string, expected: string | null = null): SkillPackageChanges["targets"][number] {
  const files = contents(name, body);
  return { name, family: name, expected, after: { files, digest: skillPackageDigest(files), shareable: true } };
}

function batch(batchId: string, targets: SkillPackageChanges["targets"], action: SkillPackageChanges["action"] = "publish"): SkillPackageChanges {
  return { batchId, action, targets, reason: "Selected after independent checks", evidenceIds: ["synthetic:1"] };
}

async function seed() {
  const initial = batch("period-1", [target("alpha"), target("beta")]);
  await repo.publish(initial, allow);
  const { entries } = await repo.inspect();
  const archive = entries.map(({ name, family, version }) => ({ name, family, expected: version, after: null }));
  return batch("period-2", [...archive, target("combined", "Apply both procedures.")], "merge");
}

test("publishes byte-exact packages outside other skills and reverses complete merge and split mappings", async () => {
  const merge = await seed();
  expect(await readFile(managed("alpha", "references", "guide.md"), "utf8")).toBe(contents("alpha")["references/guide.md"]);
  const { entries: original } = await repo.inspect();
  const combined = await repo.publish(merge, allow);
  const { entries } = await repo.inspect();
  expect(entries.map((entry) => entry.name)).toEqual(["combined"]);
  expect(await readdir(managed())).toEqual(["combined"]);
  const retry = await repo.publish(merge, allow);
  expect(retry).toEqual(combined);
  await repo.publish({ ...batch("period-3", [], "rollback"), rollbackOf: combined.batchId }, allow);
  const restored = await repo.inspect();
  expect(restored.entries.map(({ name, id, files }) => ({ name, id, files }))).toEqual(original.map(({ name, id, files }) => ({ name, id, files })));
  expect(restored.batches.map(({ action }) => action)).toEqual(["publish", "merge", "rollback"]);
  const split = await repo.publish(batch("period-4", [
    { name: "alpha", family: "alpha", expected: restored.entries[0]!.version, after: null },
    target("alpha-first"), target("alpha-second"),
  ], "split"), allow);
  await repo.publish({ ...batch("period-5", [], "rollback"), rollbackOf: split.batchId }, allow);
  expect((await readdir(managed())).sort()).toEqual(["alpha", "beta"]);
});

test("archive keeps ownership and permits exact restoration without claiming a foreign replacement", async () => {
  const first = await repo.publish(batch("one", [target("leaf")]), allow);
  const revision = first.targets[0]!.after!;
  const archive = await repo.publish(batch("two", [{ name: "leaf", family: "leaf", expected: revision.version, after: null }], "archive"), allow);
  const foreign = managed("leaf", "SKILL.md");
  await mkdir(managed("leaf"));
  await writeFile(foreign, "outside the ownership ledger");
  const restore = { ...batch("three", [], "rollback"), rollbackOf: archive.batchId };
  await rejects(repo.publish(restore, allow), /occupied|conflict/i);
  expect(await readFile(foreign, "utf8")).toBe("outside the ownership ledger");
  await rm(managed("leaf"), { recursive: true });
  await repo.publish(restore, allow);
  expect((await repo.inspect()).entries[0]!.id).toBe(revision.id);
});

test("refuses non-Dream names, foreign packages and externally edited owned packages", async () => {
  await mkdir(managed("Foreign"), { recursive: true });
  const foreign = managed("Foreign", "SKILL.md");
  await writeFile(foreign, "foreign content");
  await rejects(repo.publish(batch("a", [target("foreign")]), allow), /occupied|collision/i);
  await rejects(repo.publish({ ...batch("b", [target("manual")]), foreignNames: () => ["Manual"] }, allow), /occupied|collision/i);
  await mkdir(join(profile, "skills", "Handwritten"), { recursive: true });
  await rejects(repo.publish(batch("handwritten", [target("handwritten")]), allow), /occupied|collision/i);
  expect(await readFile(foreign, "utf8")).toBe("foreign content");
  const selected = await repo.publish(batch("c", [target("owned")]), allow);
  const version = selected.targets[0]!.after!.version;
  await writeFile(managed("owned", "assets", "template.txt"), "Edited separately");
  await rejects(repo.publish(batch("d", [target("owned", "Next", version)]), allow), /conflict/i);
  expect(await readFile(managed("owned", "assets", "template.txt"), "utf8")).toBe("Edited separately");
  expect((await repo.inspect()).conflicts).toContain("owned");
});

test("a frozen script must execute the expected transformation, reject blanks and contain no extra code", async () => {
  const path = "scripts/normalize.mjs";
  const source = 'export default function transform(text) {\n  if (!text.trim()) throw new RangeError("empty input");\n  return text.trim().replaceAll(" ", "-").toUpperCase();\n}\n';
  const sample = { path, input: " a b ", expected: "A-B" };
  expect(await runScriptCase({ [path]: source }, sample)).toBe(true);
  expect(await runScriptCase({ [path]: source }, { ...sample, expected: "a-b" })).toBe(false);
  for (const modified of [source + "throw Error();", source.replace("trim()", "trimStart()"),
    source.replace("toUpperCase()", "repeat(3)"), source.replace('"-"', '"---"')]) {
    expect(await runScriptCase({ [path]: modified }, sample)).toBeNull();
  }
});

test("rejects mismatched evaluation bytes, private material, active content and portable path aliases", async () => {
  const malformed: Array<[string, Record<string, string>]> = [
    ["escape", { "references/../../escape.txt": "should not escape" }],
    ["script", { "scripts/task.py": "print('not permitted')" }],
    ["module", { "scripts/task.mjs": "export default function transform(text) { return text; }" }],
    ["html", { "assets/view.html": "<script>42</script>" }],
    ["alias", { "references/GUIDE.md": "ambiguous portable path" }],
    ["device", { "assets/NUL.txt": "not a portable file" }],
    ["frontmatter", { "SKILL.md": "---\nname: frontmatter\ndescription: Valid name\nallowed-tools: Bash\n---\nInstructions\n" }],
  ];
  for (const [name, extra] of malformed) {
    const files = { ...contents(name), ...extra };
    await rejects(repo.publish(batch(name, [{ ...target(name), after: { files, digest: skillPackageDigest(files), shareable: true } }]), allow), /unsafe|collision|frontmatter/i);
    expect(existsSync(managed(name))).toBe(false);
  }
  const privateTarget = target("private");
  Object.assign(privateTarget.after!, { shareable: false });
  await rejects(repo.publish(batch("private", [privateTarget]), allow), /share/i);
  const tampered = target("tampered");
  tampered.after!.files["references/guide.md"] = "changed after evaluation";
  await rejects(repo.publish(batch("tampered", [tampered]), allow), /digest/i);
  expect((await repo.inspect()).entries).toEqual([]);
});

test("native managed discovery must find a usable staged body before cutover", async () => {
  const empty = target("no-body", "  ");
  await rejects(repo.publish(batch("no-instructions", [empty]), allow), /discover/);
  expect(existsSync(managed("no-body"))).toBe(false);
  expect((await repo.inspect()).pending).toBeNull();
});

test("rejects a redirected managed directory without writing through it", async () => {
  const outside = join(profile, "untouched");
  await mkdir(outside);
  await symlink(outside, managed(), process.platform === "win32" ? "junction" : "dir");
  await rejects(repo.publish(batch("redirect", [target("redirect")]), allow), /unsafe|link/i);
  expect(await readdir(outside)).toEqual([]);
});

test("recovery restores the original combination when permission stops a partial cutover", async () => {
  const merge = await seed();
  await rejects(repo.publish(merge, () => {
    if (!existsSync(managed("alpha")) && existsSync(managed("beta"))) throw new Error("access revoked");
  }), /access revoked/);
  expect((await readdir(managed())).sort()).toEqual(["beta"]);
  expect(await new SkillPackages(profile).recover(allow)).toBe("restored");
  expect((await readdir(managed())).sort()).toEqual(["alpha", "beta"]);
  expect((await repo.inspect()).batches.map(({ batchId }) => batchId)).toEqual(["period-1"]);
  await repo.publish(merge, allow);
  expect(await readdir(managed())).toEqual(["combined"]);
});

test("recovery commits a fully switched batch once without rewriting its directories", async () => {
  const fresh = batch("finished", [target("first"), target("last")]);
  await rejects(repo.publish(fresh, () => {
    if (existsSync(managed("first")) && existsSync(managed("last"))) throw new Error("access revoked after cutover");
  }), /access revoked after cutover/);
  const before = await lstat(managed("last"));
  expect(await repo.recover(allow)).toBe("committed");
  const after = await lstat(managed("last"));
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect((await repo.inspect()).batches.map(({ batchId }) => batchId)).toEqual(["finished"]);
  expect(await repo.recover(allow)).toBe("clean");
});

test("recovery preserves an external edit while a partial transaction remains unresolved", async () => {
  const merge = await seed();
  await rejects(repo.publish(merge, () => {
    if (!existsSync(managed("alpha")) && existsSync(managed("beta"))) throw new Error("interrupted");
  }), /interrupted/);
  await writeFile(managed("beta", "SKILL.md"), "edited outside Dream");
  await rejects(repo.recover(allow), /conflict/i);
  expect(await readFile(managed("beta", "SKILL.md"), "utf8")).toBe("edited outside Dream");
  expect(existsSync(managed("alpha"))).toBe(false);
  expect(existsSync(managed("combined"))).toBe(false);
  expect((await repo.inspect()).pending).toBe("period-2");
});

test("exclusive cutover preserves a foreign directory created after the pending record is written", async () => {
  const pending = join(profile, "dreams", "global", "evolution", "pending.json");
  await rejects(repo.publish(batch("race", [target("reserved")]), () => {
    if (existsSync(pending) && !existsSync(managed("reserved"))) mkdirSync(managed("reserved"));
  }), /cutover|conflict/i);
  expect(await readdir(managed("reserved"))).toEqual([]);
  await rejects(repo.recover(allow), /conflict/i);
  expect((await repo.inspect()).batches).toEqual([]);
});

test("a changed archival snapshot cannot be rolled back into the host-visible package", async () => {
  const first = await repo.publish(batch("one", [target("leaf")]), allow);
  const revision = first.targets[0]!.after!;
  const archive = batch("two", [{ name: "leaf", family: "leaf", expected: revision.version, after: null }], "archive");
  await repo.publish(archive, allow);
  await writeFile(join(profile, "dreams", "global", "evolution", "snapshots", revision.digest, "assets", "template.txt"), "not evaluated");
  const restore = { ...batch("three", [], "rollback"), rollbackOf: archive.batchId };
  await rejects(repo.publish(restore, allow), /history digest conflict/i);
  expect(await readdir(managed())).toEqual([]);
});

test("restores an update interrupted between moving the old package and installing the new one", async () => {
  const old = await repo.publish(batch("first", [target("routine", "Old routine")]), allow);
  const update = batch("next", [target("routine", "New routine", old.targets[0]!.after!.version)]);
  await rejects(repo.publish(update, () => {
    if (!existsSync(managed("routine"))) throw new Error("update interrupted");
  }), /update interrupted/);
  expect(await readdir(managed())).toEqual([]);
  expect(await repo.recover(allow)).toBe("restored");
  expect(await readFile(managed("routine", "SKILL.md"), "utf8")).toContain("Old routine");
  await repo.publish(update, allow);
  expect(await readFile(managed("routine", "SKILL.md"), "utf8")).toContain("New routine");
});

test("another process cannot publish during cutover; killing the owner releases the lock and permits restoration", async () => {
  const merge = await seed();
  const module = new URL("../extensions/dream/skill-packages.ts", import.meta.url).href;
  const code = `
    import { SkillPackages } from ${JSON.stringify(module)};
    import { existsSync, readSync, writeSync } from "node:fs";
    await new SkillPackages(${JSON.stringify(profile)}).publish(${JSON.stringify(merge)}, () => {
      if (!existsSync(${JSON.stringify(managed("alpha"))})) {
        writeSync(1, "between");
        readSync(0, Buffer.alloc(1));
      }
    });
  `;
  const owner = Bun.spawn([process.execPath, "-e", code], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const ready = await owner.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe("between");
    await rejects(repo.publish(batch("project-b", [target("unrelated")]), allow), /already in progress/i);
    expect(existsSync(managed("unrelated"))).toBe(false);
  } finally {
    owner.kill();
    await owner.exited;
  }
  expect(await repo.recover(allow)).toBe("restored");
  expect((await readdir(managed())).sort()).toEqual(["alpha", "beta"]);
  await repo.publish(batch("project-b", [target("unrelated")]), allow);
  expect((await readdir(managed())).sort()).toEqual(["alpha", "beta", "unrelated"]);
});
