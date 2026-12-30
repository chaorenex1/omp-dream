import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { removeFixture } from "./cleanup.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolateDaemonForSmokeTest } from "@oh-my-pi/pi-coding-agent/daemon/client";

type Rpc = { type: string; id?: string; command?: string; method?: string; message?: string; success?: boolean; [key: string]: unknown };
const project = fileURLToPath(new URL("../../", import.meta.url));
const entry = join(project, "extensions", "dream", "index.ts");
const cli = join(project, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
const bun = Bun.which("bun");
if (!bun) throw new Error("The isolated host fixture requires Bun on PATH.");
const root = await mkdtemp(join(tmpdir(), "omp-dream-real-host-"));
const workspace = join(root, "workspace");
const agent = join(root, "agent");
const sessions = join(root, "sessions");
await Promise.all([mkdir(workspace), mkdir(agent), mkdir(sessions)]);

const requests: Array<{ model: string; body: string }> = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") return new Response("fixture path", { status: 404 });
    const body = await request.text();
    const params = JSON.parse(body) as { model: string; messages?: { content?: unknown }[]; tools?: { function?: { name?: string } }[] };
    requests.push({ model: params.model, body });
    const now = Math.floor(Date.now() / 1000);
    const base = { id: `chatcmpl-fixture-${requests.length}`, model: params.model, created: now, object: "chat.completion.chunk" };
    const yieldTool = params.tools?.some(tool => tool.function?.name === "yield");
    const content = params.messages?.flatMap(({ content }) => {
      if (typeof content === "string") return [content];
      if (!Array.isArray(content)) return [];
      return content.flatMap((block: unknown) => {
        if (!block || typeof block !== "object" || !("text" in block) || typeof block.text !== "string") return [];
        return [block.text];
      });
    }).join("\n") ?? "";
    let data: unknown = { changes: [] };
    if (content.includes("Extract only explicitly stated, durable collaboration preferences")) {
      const statement = /"sourceId"\s*:\s*"(e-[a-f0-9]{64})"\s*,\s*"start"\s*:\s*(\d+)\s*,\s*"end"\s*:\s*(\d+)/.exec(content);
      if (statement?.[1] && content.includes("start code reviews with findings")) {
        data = { changes: [{
          sourceId: statement[1], start: Number(statement[2]), end: Number(statement[3]),
          scope: "project", action: "set", key: "review.order", value: "start code reviews with findings",
        }] };
      }
    } else if (content.includes("Stage short-term candidates")) {
      const id = /"id"\s*:\s*"(e-[a-f0-9]{64})"\s*,\s*"source"\s*:\s*"user"/.exec(content)?.[1];
      data = { entries: id ? [{
        title: "Compare listener address families",
        body: "Check the observed listener family before changing the address.",
        conditions: "A running TCP listener and a refusing connection.",
        tags: ["listener", "address families"], evidenceIds: [id], specialCase: false, kind: "fact", outcome: "observed",
      }] : [] };
    } else if (content.includes("Review the supplied short-term candidates")) {
      data = { changes: [], reviews: [] };
    } else if (content.includes("Choose how to incorporate each supplied candidate")) {
      const key = /"candidateKey"\s*:\s*"([a-z0-9-]+)"/.exec(content)?.[1];
      data = { operations: key ? [{ candidateKey: key, action: "added", priorIds: [] }] : [] };
    }
    const response = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: yieldTool ? { tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: "yield", arguments: JSON.stringify({ data }) } }] } : { content: "Synthetic IPv4 comparison noted." }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: yieldTool ? "tool_calls" : "stop" }] },
      { ...base, choices: [], usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 } },
    ];
    return new Response(response.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  },
});
const fixtureExtension = join(root, "settings-fixture.ts");
const models = { providers: { fixture: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "synthetic-fixture", models: [{ id: "host", name: "Host fixture", reasoning: false }, { id: "memory", name: "Memory fixture", reasoning: false }] } } };
await Promise.all([
  Bun.write(join(agent, "models.yml"), JSON.stringify(models)),
  Bun.write(join(agent, "config.yml"), JSON.stringify({ memory: { backend: "off" }, autolearn: { enabled: false, autoContinue: false }, modelRoles: { memory: "fixture/memory" }, tools: { approvalMode: "yolo" } })),
  Bun.write(fixtureExtension, `import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgMemoryBackend } from '@oh-my-pi/pi-coding-agent/memory-backend/settings';
import { cfgOffline } from '@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy';
export default function(pi) {
  pi.on('agent_end', (event, ctx) => {
    if (!event.willContinue && !event.awaitingAsyncWork) ctx.ui.notify('fixture-final-agent-end', 'info');
  });
  pi.registerCommand('dream-fixture-shutdown', { description: 'Close the isolated fixture', handler(_args, ctx) { ctx.shutdown(); } });
  pi.registerCommand('dream-fixture-setting', { description: 'Synthetic profile switch', handler(args, ctx) {
    const settings = findScopedSettings(ctx.cwd);
    if (!settings || settings.getCwd() !== ctx.cwd) throw new Error('Missing active scoped settings');
    const desired = args.trim();
    if (desired === 'online' || desired === 'offline') {
      cfgOffline.override(settings, desired === 'offline');
      ctx.ui.notify('fixture-offline:' + cfgOffline.get(settings), 'info');
      return;
    }
    if (!['off', 'local', 'hindsight', 'mnemopi', 'sharpshooter'].includes(desired)) throw new Error('Invalid fixture backend');
    cfgMemoryBackend.override(settings, desired);
    ctx.ui.notify('fixture-effective:' + cfgMemoryBackend.get(settings), 'info');
  }});
}`),
]);
const environment: Record<string, string> = {};
for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "windir", "PATHEXT", "COMSPEC", "ComSpec", "TMP", "TEMP"]) {
  const value = process.env[key];
  if (value !== undefined) environment[key] = value;
}
const hostPath = `${join(project, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`;
Object.assign(environment, { PATH: hostPath, Path: hostPath, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, PI_CODING_AGENT_DIR: agent });
const teardownDaemon = await isolateDaemonForSmokeTest();
environment.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
const child = Bun.spawn([bun, cli, "--cwd", workspace, "--session-dir", sessions, "--mode", "rpc", "--model", "fixture/host", "--offline", "--no-extensions", "-e", entry, "-e", fixtureExtension], { env: environment, cwd: workspace, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
const stderr = new Response(child.stderr).text();
const history: Rpc[] = [];
const watchers = new Set<() => void>();
const frames = (async () => {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of child.stdout) {
    buffer += decoder.decode(bytes, { stream: true });
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let frame: Rpc;
      try { frame = JSON.parse(line) as Rpc; } catch { continue; }
      history.push(frame);
      if (frame.type === "extension_ui_request" && frame.method === "confirm" &&
          (frame.title === "撤销项目记忆批次" || frame.title === "更改 Dream 画像")) {
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: frame.id, confirmed: true })}\n`);
        child.stdin.flush();
      }
      for (const watcher of watchers) watcher();
    }
  }
})();

function next(predicate: (frame: Rpc) => boolean, from = 0, limit = 18_000): Promise<Rpc> {
  let index = from;
  const { promise, resolve, reject } = Promise.withResolvers<Rpc>();
  const watch = () => {
    while (index < history.length) {
      const frame = history[index++]!;
      if (!predicate(frame)) continue;
      clearTimeout(timer);
      watchers.delete(watch);
      resolve(frame);
      return;
    }
  };
  const timer = setTimeout(() => {
    watchers.delete(watch);
    const brief = history.slice(-8).map(({ type, id, method, message, error }) => ({ type, id, method, message, error }));
    reject(new Error(`RPC fixture timed out: ${JSON.stringify(brief)}`));
  }, limit);
  watchers.add(watch);
  watch();
  return promise;
}

let sequence = 0;
async function prompt(message: string) {
  const id = `fixture-${++sequence}`;
  const before = history.length;
  child.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
  child.stdin.flush();
  const response = await next(frame => frame.type === "response" && frame.id === id, before);
  assert.equal(response.success, true, JSON.stringify(response));
  return before;
}

async function notify(command: string, predicate: (message: string) => boolean) {
  const before = await prompt(command);
  return next(frame => frame.type === "extension_ui_request" && frame.method === "notify" && typeof frame.message === "string" && predicate(frame.message), before);
}

async function inbox(): Promise<string[]> {
  const projects = join(agent, "dreams", "projects");
  const contents: string[] = [];
  let ids: string[];
  try { ids = await readdir(projects); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return contents; throw error; }
  for (const id of ids) {
    const dir = join(projects, id, "inbox");
    let files: string[];
    try { files = await readdir(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for (const file of files) if (file.endsWith(".json") || file.endsWith(".jsonl")) contents.push(await readFile(join(dir, file), "utf8"));
  }
  return contents;
}

try {
  await next(frame => frame.type === "ready");
  await notify("/dream status", line => /停用|关闭/.test(line));
  await notify("/dream deep", line => /停用|关闭|权限|Dream：/.test(line));
  assert.deepEqual(await inbox(), []);
  assert.equal(requests.length, 0);
  console.log("PASS packaged OMP /dream registration and off: no inbox or model requests");

  const closed = "off-window-only-marker";
  const denied = await prompt(`Synthetic closed-window request ${closed}`);
  await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", denied);
  assert.deepEqual(await inbox(), []);

  await notify("/dream-fixture-setting local", line => line === "fixture-effective:local");
  await notify("/dream status", line => /已启用/.test(line));
  const secret = "sk-abcdefghijklmnopqrstuvwxyz012345678901";
  const marker = "synthetic-address-family-marker";
  const accepted = await prompt(`I verified the TCP listener on 127.0.0.1 refuses a connection to localhost: ${marker}.\napi_key=${secret}`);
  await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", accepted);
  await notify("/dream status", line => /已启用/.test(line));
  const ingested = (await inbox()).join("\n");
  assert.match(ingested, /synthetic-address-family-marker/);
  assert.ok(!ingested.includes(secret) && !ingested.includes(closed), ingested);
  assert.ok(requests.some(request => request.model === "host"));
  console.log("PASS live scoped settings, persistent host final-turn capture, disabled-window exclusion and secret redaction");

  await notify("/dream-fixture-setting online", line => line === "fixture-offline:false");
  async function waitForIdle() {
    const deadline = performance.now() + 10_000;
    do {
      const status = await notify("/dream status", line => line.includes("Worker："));
      if (status.message?.includes("Worker：空闲")) return;
      await Bun.sleep(100);
    } while (performance.now() < deadline);
    assert.fail("Dream worker did not release the project batch within ten seconds");
  }
  await waitForIdle();
  await notify("/dream nap", line => line.includes("light"));
  const modelCalls = requests.filter(request => request.body.includes("Stage short-term candidates"));
  assert.equal(modelCalls.length, 1, `Expected one shallow model call: observed model IDs ${requests.map(request => request.model).join(", ")}`);
  assert.equal(modelCalls[0]!.model, "memory");
  assert.ok(modelCalls[0]!.body.includes(marker) && !modelCalls[0]!.body.includes(secret) && !modelCalls[0]!.body.includes(closed));
  await notify("/dream deep", line => line.includes("deep"));
  const queries = requests.filter(request => request.body.includes("Review the supplied short-term candidates") || request.body.includes("Choose how to incorporate each supplied candidate"));
  assert.equal(queries.length, 2);
  assert.ok(queries.every(request => request.model === "memory"));
  const dreams = join(agent, "dreams", "projects");
  const [id] = await readdir(dreams);
  assert.ok(id);
  const directory = join(dreams, id);
  const version = (await readFile(join(directory, "CURRENT"), "utf8")).trim();
  const memory = await readFile(join(directory, "versions", version, "MEMORY.md"), "utf8");
  assert.match(memory, /Compare listener address families/);
  const journal = await notify("/dream report", line => line.includes("Dream 日记"));
  assert.match(journal.message!, /@memory · 实际模型：fixture\/memory/);
  assert.match(journal.message!, /64 Token/);
  const beforeNoMaterial = requests.length;
  await notify("/dream deep", line => /没有待处理/.test(line));
  assert.equal(requests.length, beforeNoMaterial);
  console.log("PASS real Worker path, @memory role, light to deep without REM, Markdown publication and zero-call idle replay");

  await notify("/dream report", line => line.includes("Compare listener address families"));
  await notify("/dream undo", line => line.includes("已撤销"));
  const undone = (await readFile(join(directory, "CURRENT"), "utf8")).trim();
  const candidates = await readFile(join(directory, "versions", undone, "CANDIDATES.md"), "utf8");
  assert.match(candidates, /Compare listener address families/);
  assert.equal(requests.length, beforeNoMaterial);
  console.log("PASS real command confirmation restores the candidate without another model call");

  const declare = await prompt("From now on, start code reviews with findings.");
  await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", declare);
  let profileId: string | undefined;
  for (let attempt = 0; attempt < 15; attempt++) {
    const profile = await notify("/dream profile", line => line.includes("project profiles:"));
    profileId = /\bproject:(p-[a-z0-9-]+)\s+review\.order/.exec(profile.message ?? "")?.[1];
    if (profileId) break;
    await Bun.sleep(150);
  }
  assert.ok(profileId, "Expected explicit review preference in the project profile");
  const beforeRecall = requests.length;
  const review = await prompt("Please review this synthetic code for issues.");
  await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", review);
  assert.ok(requests.slice(beforeRecall).some(request => request.model === "host" && request.body.includes(`Dream preference project:${profileId}`)));
  await waitForIdle();
  await notify(`/dream profile forget project:${profileId}`, line => line.includes("已更新"));
  const forgotten = await notify("/dream profile", line => line.includes("project profiles:"));
  assert.ok(!forgotten.message?.includes(profileId));
  console.log("PASS explicit preference live extraction, task recall and confirmed scoped forget");

  for (const instruction of ["Reply in English.", "Please answer in English."]) {
    const index = await prompt(instruction);
    await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", index);
    await waitForIdle();
  }
  await notify("/dream nap", line => line.includes("light"));
  const inferred = await notify("/dream profile", line => line.includes("project profiles:"));
  const candidate = /project:(p-[a-z0-9-]+)\s+response\.language \[candidate;/.exec(inferred.message ?? "")?.[1];
  assert.ok(candidate, inferred.message);
  const verifyLanguage = async (expected: boolean) => {
    const start = requests.length;
    const turn = await prompt("Describe the stage boundary.");
    await next(frame => frame.method === "notify" && frame.message === "fixture-final-agent-end", turn);
    assert.equal(requests.slice(start).some(item => item.model === "host" && item.body.includes(`Dream preference project:${candidate}`)), expected);
    await waitForIdle();
  };
  await verifyLanguage(false);
  await notify(`/dream profile confirm project:${candidate}`, line => line.includes("已更新"));
  await verifyLanguage(true);
  console.log("PASS repeated collaboration choices remain project candidates until explicit confirmation");

  await notify("/dream-fixture-setting offline", line => line === "fixture-offline:true");
  for (const backend of ["hindsight", "mnemopi", "sharpshooter"]) {
    await notify(`/dream-fixture-setting ${backend}`, line => line === `fixture-effective:${backend}`);
    await notify("/dream status", line => /已启用/.test(line));
  }
  await notify("/dream-fixture-setting off", line => line === "fixture-effective:off");
  await notify("/dream status", line => /停用|关闭/.test(line));
  assert.ok(!history.some(frame => frame.type === "extension_error"), JSON.stringify(history.filter(frame => frame.type === "extension_error")));
  console.log("PASS all four non-off effective backends retain Dream and off revokes it");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null) {
    await prompt("/dream-fixture-shutdown");
    child.stdin.end();
  }
  // OMP's own post-prompt drain may take five seconds before session shutdown.
  const timer = setTimeout(() => child.kill(), 20_000);
  const exit = await child.exited;
  clearTimeout(timer);
  if (exit !== 0) {
    console.error(`Isolated host exited ${exit} instead of shutting down cleanly.`);
    process.exitCode = 1;
  }
  await frames;
  const warnings = (await stderr).trim();
  if (warnings) console.error(warnings);
  server.stop(true);
  try {
    await teardownDaemon();
  } catch (error) {
    console.error("Could not stop the isolated fixture daemon:", error);
    process.exitCode = 1;
  }
  try {
    await removeFixture(root);
  } catch (error) {
    console.error("Could not remove the isolated host fixture:", error);
    process.exitCode = 1;
  }
}
