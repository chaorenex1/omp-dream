import { strict as assert } from "node:assert";
import { cp, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import type { Gate, Turn } from "../../extensions/dream/contracts.ts";
import { removeFixture } from "./cleanup.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Run with `bun tests/acceptance/runtime.ts`. The child imports OMP only after its HOME and profile are isolated.
// Pass --python-env <prepared offline venv> to also run the seven-day path with DSPy.
const fixtureSkill = "---\nname: listener-probe\ndescription: Diagnose a connection refused by a preview server.\n---\nCheck the active listener before modifying the client address. Use scripts/family.mjs to normalize labels; reject blank input.\n";
const script = 'export default function transform(text) {\n  if (!text.trim()) throw new RangeError("empty input");\n  return text.trim().toLowerCase();\n}\n';

async function weekly(workspace: string, profile: string, gate: Gate, venv: string) {
  const { DreamCoordinator } = await import("../../extensions/dream/dream.ts");
  const { openProjectMemory, projectMemory, readSnapshot, commitSnapshot } = await import("../../extensions/dream/memory.ts");
  const { WEEK } = await import("../../extensions/dream/contracts.ts");
  const project = openProjectMemory(await projectMemory(workspace, profile));
  const runtime = join(profile, "dreams", "runtime", "python");
  const version = "00000000-0000-0000-0000-000000000003";
  await cp(venv, join(runtime, "envs", version), { recursive: true });
  await Bun.write(join(runtime, "CURRENT"), `${version}\n`);
  const anchor = Date.now() - WEEK - 60_000;
  const turns: Turn[] = [
    "Share this method across projects: compare the socket listener before client changes.",
    "For a refused IPv6 preview, check the listener first.",
    "When a daemon is stopped, report an absent listener. Require scripts/family.mjs to map IPv6 to ipv6 and reject blank input.",
    "Transfer fixture: inspect the listener on a new platform.",
  ].map((text, i) => ({
    id: `turn-${i}`, learn: true, userId: `user-${i}`, assistantId: `assistant-${i}`, sessionId: `s-${i}`, time: anchor + i,
    evidence: [{ id: `source-${i}`, eventId: `event-${i}`, source: "user", taskId: `task-${i}`, text, time: anchor + i, shareable: i === 0 }],
  }));
  const ids = turns.map(turn => turn.id);
  const initial = await readSnapshot(project.directory);
  const baseline = await commitSnapshot(project.directory, null, "prior-memory", "light",
    { ...initial, consumed: { light: ids, profile: ids } }, () => gate.check());
  for (const [index, turn] of turns.entries()) {
    await Bun.write(join(project.directory, "inbox", `${String(index).padStart(64, "0")}.json`), JSON.stringify(turn));
  }
  const dream = new DreamCoordinator(profile);
  dream.setSession(project, gate, { initialize: true });
  try {
    const deadline = performance.now() + 65_000;
    for (;;) {
      const status = await dream.status();
      assert.doesNotMatch(status, /最近问题：/);
      assert.ok(performance.now() < deadline, status);
      if (status.includes("Worker：空闲") && status.includes("技能：已记录 4 轮")) {
        if (status.includes(new Date(anchor + 2 * WEEK).toISOString())) break;
        dream.tick(true);
      }
      await Bun.sleep(100);
    }
    const { review } = JSON.parse(await dream.insights());
    assert.ok(review.decision.published, review.decision.reason);
    assert.equal(review.holdoutAudit.outcomes.length, 3);
    assert.ok(review.holdoutAudit.outcomes.every((row: { model: string }) => row.model === "fixture/memory"));
    assert.equal(await readFile(join(profile, "managed-skills", "listener-probe", "SKILL.md"), "utf8"), fixtureSkill);
    assert.equal(await readFile(join(profile, "managed-skills", "listener-probe", "scripts", "family.mjs"), "utf8"), script);
    const outcomes = review.decision.comparison.results.outcomes;
    assert.ok(outcomes.some((row: { armId: string; items: { family?: boolean } }) =>
      row.armId === review.decision.arm && row.items.family === true));
    assert.equal((await readSnapshot(project.directory)).version, baseline.version);
  } finally {
    dream.close();
  }
}

const self = fileURLToPath(import.meta.url);
const timeout = 8_000;
const request = {
  prompt: "Submit exactly one successful terminal yield containing the given synthetic note.",
  input: { note: "synthetic 检查" },
  schema: { type: "object", properties: { note: { type: "string" } }, required: ["note"], additionalProperties: false },
};

async function child(root: string): Promise<void> {
  const [
    { Settings }, { cfgAutolearnEnabled }, { cfgMemoryBackend }, { cfgOffline },
    { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders }, { approvalRestrictions, resolveApproval, resolveApprovalFromContext },
    { approvalTreeSearchKey }, { DreamRuntime }, { watchDreamPermissions },
  ] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/config/settings"), import("@oh-my-pi/pi-coding-agent/autolearn/settings"),
    import("@oh-my-pi/pi-coding-agent/memory-backend/settings"), import("@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy"),
    import("@oh-my-pi/pi-coding-agent/tools/settings"), import("@oh-my-pi/pi-coding-agent/tools/approval"),
    import("@oh-my-pi/pi-coding-agent/tools/approval-targets"),
    import("../../extensions/dream/runtime.ts"), import("../../extensions/dream/permissions.ts"),
  ]);
  const authority = {
    cfgAutolearnEnabled, cfgMemoryBackend, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders,
    resolveApproval, resolveApprovalFromContext, approvalRestrictions, approvalTreeSearchKey,
  };
  const workspace = join(root, "workspace");
  const profile = join(root, "agent");
  const settings = Settings.isolated({ "memory.backend": "local", "autolearn.enabled": true, "tools.approvalMode": "yolo" });
  const watch = watchDreamPermissions(settings, workspace, profile, () => {}, authority);
  const runtime = new DreamRuntime(profile);
  try {
    assert.equal(await runtime.environment(), null);
    const text = await runtime.model(request, watch.gate, AbortSignal.timeout(timeout));
    assert.deepEqual(text, { value: request.input });
    const identity = await runtime.model({ ...request, identity: true }, watch.gate, AbortSignal.timeout(timeout));
    assert.deepEqual(identity, { value: request.input, model: "fixture/memory", tokens: 32 });
    const denied = watchDreamPermissions(Settings.isolated({ "memory.backend": "local", "tools.approvalMode": "write" }), workspace, profile, () => {}, authority);
    try {
      await assert.rejects(runtime.model(request, denied.gate, AbortSignal.timeout(timeout)));
    } finally {
      denied.close();
    }

    // The fixed interpreter path must be profile-scoped, even when Windows paths contain spaces.
    await assert.rejects(runtime.python(process.execPath, "draft", {}, watch.gate, AbortSignal.timeout(timeout)), /解释器/);
    const directory = join(profile, "dreams", "runtime", "python");
    await mkdir(directory, { recursive: true });
    await Bun.write(join(directory, "CURRENT"), "../../somewhere\n");
    await assert.rejects(runtime.environment(), /reinstall/);
    await Bun.write(join(directory, "CURRENT"), "00000000-0000-0000-0000-000000000001\n");
    const original = await runtime.environment();
    await Bun.write(join(directory, "CURRENT"), "00000000-0000-0000-0000-000000000002\n");
    assert.notEqual(original, await runtime.environment());
    assert.match(original ?? "", /00000000-0000-0000-0000-000000000001/u);

    // The provider's handshake makes cancellation occur while the model subprocess is in flight.
    const controller = new AbortController();
    const canceled = runtime.model({ ...request, input: { note: "block-until-cancel" } }, watch.gate, controller.signal);
    const settlement = assert.rejects(canceled, /fixture canceled/u);
    assert.equal(await new Promise<string>(resolve => {
      process.stdin.once("data", chunk => resolve(chunk.toString().trim()));
    }), "cancel");
    controller.abort(new Error("fixture canceled"));
    await settlement;
    assert.deepEqual(await readdir(join(profile, "dreams", "runtime", "calls")), []);
    if (process.argv[3]) await weekly(workspace, profile, watch.gate, process.argv[3]);
    console.log("native-runtime-ok");
  } finally {
    watch.close();
    process.stdin.pause();
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "omp dream isolated runtime "));
  const workspace = join(root, "workspace");
  const profile = join(root, "agent");
  await Promise.all([mkdir(workspace), mkdir(profile)]);
  const crossed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: { model: string; tools: string[]; data: string }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
    const data = await req.text();
    const params = JSON.parse(data) as { model: string; tools?: { function?: { name?: string } }[] };
    requests.push({ model: params.model, tools: params.tools?.map(tool => tool.function?.name ?? "") ?? [], data });
    if (data.includes("block-until-cancel")) {
      crossed.resolve();
      await release.promise;
    }
    let output: unknown = request.input;
    if (data.includes("Distill reusable operations")) {
      output = { feedback: "Reusable diagnostic.", drafts: [{ name: "listener-probe", parentIds: [], evidenceIds: ["source-0"],
        reason: "Check the listener.", focus: "", writes: [{ path: "SKILL.md", text: fixtureSkill }, { path: "scripts/family.mjs", text: script }], removes: [] }] };
    } else if (data.includes("Construct one self-contained")) {
      const source = /source-[123]/.exec(data)?.[0];
      output = { task: { input: { request: "Which diagnostic should come first?", context: "Preview refused." },
        checks: [{ id: "order", criterion: "Check the listener.", evidenceIds: [source], required: true, method: "text",
          scope: "capability", disputed: false, assertion: { field: "answer", op: "contains", value: "listener" } },
          ...(source === "source-2" ? [{ id: "family", criterion: "Normalize family and reject blank input.", required: true, evidenceIds: [source],
            method: "execution", script: { path: "scripts/family.mjs", input: "IPv6", expected: "ipv6" } }] : [])] } };
    } else if (data.includes("Complete this independent text-only task")) {
      output = { answer: data.includes("listener-probe") ? "Check the listener." : "Change the client.", artifacts: {} };
    }
    const base = { id: "synthetic-chat", model: params.model, created: 1, object: "chat.completion.chunk" };
    const frames = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_dream_fixture", type: "function", function: { name: "yield", arguments: JSON.stringify({ data: output }) } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { ...base, choices: [], usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 } },
    ];
    return new Response(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    await Promise.all([
      Bun.write(join(profile, "models.yml"), JSON.stringify({ providers: { fixture: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "synthetic-runtime", models: [{ id: "host", name: "Host fixture", reasoning: false }, { id: "memory", name: "Memory fixture", reasoning: false }] } } })),
      Bun.write(join(profile, "config.yml"), JSON.stringify({ model: "fixture/host", modelRoles: { memory: "fixture/memory" }, tools: { approvalMode: "write" } })),
    ]);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value && /^(path|systemroot|windir|pathext|comspec|tmp|temp)$/iu.test(key)) env[key] = value;
    }
    Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: profile });
    const bun = Bun.which("bun");
    if (!bun) throw new Error("Bun is unavailable for the isolated fixture.");
    const controller = new AbortController();
    const venv = process.argv[3];
    const timer = setTimeout(() => controller.abort(new Error("Isolated native runtime fixture timed out.")), venv ? 85_000 : timeout + 4_000);
    const worker = Bun.spawn([bun, self, root, ...(venv ? [venv] : [])], { cwd: workspace, env, signal: controller.signal, stdout: "pipe", stderr: "pipe", stdin: "pipe", windowsHide: true });
    const stdout = new Response(worker.stdout).text();
    const stderr = new Response(worker.stderr).text();
    try {
      const managed = await Promise.race([crossed.promise.then(() => true), worker.exited.then(() => false)]);
      if (managed) {
        worker.stdin.write("cancel\n");
        worker.stdin.end();
      }
      const code = await worker.exited;
      assert.equal(code, 0, await stderr);
      assert.match(await stdout, /native-runtime-ok/u);
      assert.deepEqual(requests.map(item => ({ model: item.model, tools: item.tools })), Array.from({ length: venv ? 16 : 3 }, () => ({ model: "memory", tools: ["yield"] })));
      if (venv) {
        assert.equal(requests.findIndex(item => item.data.includes("Transfer fixture:")), 12);
        console.log("PASS scheduled seven-day Worker → isolated DSPy → OMP @memory comparison, native skill discovery, publication and subsequent holdout");
      }
      assert.ok(requests[0]?.data.includes("synthetic 检查"));
      console.log("Isolated native runtime: text, identity, fixed role/tools, unsafe paths, process cancellation and cleanup passed.");
    } finally {
      clearTimeout(timer);
      controller.abort();
      await worker.exited;
    }
  } finally {
    release.resolve();
    server.stop(true);
    await removeFixture(root);
  }
}

if (process.argv[2] && process.argv[2] !== "--python-env") await child(process.argv[2]);
else await main();
