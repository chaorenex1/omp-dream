import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { removeFixture } from "./cleanup.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolateDaemonForSmokeTest } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { Turn } from "../../extensions/dream/contracts.ts";
import { commitSnapshot, openProjectMemory, projectMemory, readSnapshot } from "../../extensions/dream/memory.ts";

type Rpc = { type: string; id?: string; command?: string; method?: string; message?: string; success?: boolean; [key: string]: unknown };
const project = fileURLToPath(new URL("../../", import.meta.url));
const permissionOnly = process.argv.includes("--permissions-only");
const temporary = process.argv.includes("--temporary");
const omp = join(project, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
const bun = Bun.which("bun");
assert.ok(bun, "Bun is required to run the installed OMP CLI");
const closeDaemon = await isolateDaemonForSmokeTest();
const daemonDir = process.env.OMP_DAEMON_DIR;
assert.ok(daemonDir, "OMP smoke API must isolate the auxiliary daemon");
const root = await mkdtemp(join(tmpdir(), "omp-dream-real-host-"));
const workspace = join(root, "workspace");
const agent = join(root, "agent");
const sessions = join(root, "sessions");
const fixturePackage = join(root, "host-fixture");
const shutdownFile = join(root, "shutdown");
await Promise.all([mkdir(workspace), mkdir(agent), mkdir(sessions), mkdir(fixturePackage)]);

const requests: Array<{ model: string; body: string }> = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") return new Response("fixture path", { status: 404 });
    const body = await request.text();
    const params = JSON.parse(body) as { model: string; tools?: { function?: { name?: string } }[] };
    requests.push({ model: params.model, body });
    const now = Math.floor(Date.now() / 1000);
    const base = { id: `chatcmpl-fixture-${requests.length}`, model: params.model, created: now, object: "chat.completion.chunk" };
    const yieldTool = params.tools?.some(tool => tool.function?.name === "yield");
    const response = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: yieldTool ? { tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: "yield", arguments: JSON.stringify({ changes: [] }) } }] } : { content: "Synthetic IPv4 comparison noted." }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: yieldTool ? "tool_calls" : "stop" }] },
      { ...base, choices: [], usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 } },
    ];
    return new Response(response.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  },
});
const models = { providers: { fixture: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "synthetic-fixture", models: [{ id: "host", name: "Host fixture" }, { id: "memory", name: "Memory fixture" }] } } };
await Promise.all([
  Bun.write(join(agent, "models.yml"), JSON.stringify(models)),
  Bun.write(join(agent, "config.yml"), JSON.stringify({ memory: { backend: "off" }, autolearn: { enabled: false, autoContinue: false }, modelRoles: { memory: "fixture/memory" }, tools: { approvalMode: "write" } })),
  Bun.write(join(fixturePackage, "package.json"), JSON.stringify({ name: "dream-host-fixture", omp: { extensions: ["./native-fixture.ts"] } })),
  Bun.write(join(fixturePackage, "native-fixture.ts"), `import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { normalize } from 'node:path';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgAutolearnEnabled } from '@oh-my-pi/pi-coding-agent/autolearn/settings';
import { cfgOffline } from '@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy';
import { cfgMemoryBackend } from '@oh-my-pi/pi-coding-agent/memory-backend/settings';
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from '@oh-my-pi/pi-coding-agent/tools/approval';
import { approvalTreeSearchKey } from '@oh-my-pi/pi-coding-agent/tools/approval-targets';
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from '@oh-my-pi/pi-coding-agent/tools/settings';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { assertDreamExecution, watchDreamPermissions } from ${JSON.stringify(join(project, "extensions", "dream", "permissions.ts"))};

function scoped(ctx) {
  const settings = findScopedSettings(ctx.cwd);
  assert.ok(settings);
  assert.equal(normalize(settings.getCwd()), normalize(ctx.cwd));
  assert.equal(normalize(settings.getAgentDir()), normalize(${JSON.stringify(agent)}));
  return settings;
}

export default function(pi) {
  let armed;
  pi.on('session_shutdown', () => { writeFileSync(${JSON.stringify(shutdownFile)}, 'native shutdown'); });
  pi.registerCommand('dream-fixture-shutdown', { description: 'Close the isolated fixture', handler(_args, ctx) { ctx.shutdown(); } });
  pi.registerCommand('dream-fixture-managed-timer', { description: 'Probe the managed native timer', handler(_args, ctx) {
    const timer = ctx.setInterval(() => {
      ctx.clearTimer(timer);
      ctx.ui.notify('fixture-managed-timer-fired', 'info');
    }, 20);
  }});
  pi.registerCommand('dream-fixture-setting', { description: 'Synthetic profile switch', handler(args, ctx) {
    const settings = scoped(ctx);
    const desired = args.trim();
    if (['off', 'local', 'hindsight', 'mnemopi', 'sharpshooter'].includes(desired)) {
      cfgMemoryBackend.override(settings, desired);
      assert.equal(cfgMemoryBackend.get(settings), desired);
    } else if (desired === 'learn-on' || desired === 'learn-off') {
      cfgAutolearnEnabled.override(settings, desired === 'learn-on');
    } else if (desired === 'arm-memory' || desired === 'arm-learn') {
      armed = desired;
    } else {
      throw new Error('Invalid fixture setting');
    }
    ctx.ui.notify('fixture-effective:' + desired, 'info');
  }});
  pi.on('before_provider_request', (_event, ctx) => {
    if (!armed) return;
    const settings = scoped(ctx);
    if (armed === 'arm-memory') {
      const backend = cfgMemoryBackend.get(settings);
      cfgMemoryBackend.override(settings, 'off');
      cfgMemoryBackend.override(settings, backend);
    } else {
      cfgAutolearnEnabled.override(settings, false);
      cfgAutolearnEnabled.override(settings, true);
    }
    armed = undefined;
  });
  pi.on('agent_end', (event, ctx) => {
    if (!event.willContinue && !event.awaitingAsyncWork) ctx.ui.notify('fixture-final', 'info');
  });
  pi.registerCommand('dream-fixture-permissions', { description: 'Probe isolated native permissions', handler(_args, ctx) {
    const settings = scoped(ctx);
    const old = [cfgMemoryBackend.get(settings), cfgAutolearnEnabled.get(settings), cfgToolsApprovalMode.get(settings), cfgOffline.get(settings), cfgToolsApproval.get(settings)];
    let permissions;
    try {
      const values = [cfgMemoryBackend, cfgAutolearnEnabled, cfgToolsApprovalMode, cfgOffline, cfgToolsApproval, cfgToolsRestrictedFolders];
      for (const handle of values) assert.equal(handle, lookup(handle.id), handle.id);
      assert.ok(Array.isArray(cfgToolsRestrictedFolders.get(settings)), 'native restricted folders must be an array');
      permissions = watchDreamPermissions(settings, ctx.cwd, settings.getAgentDir(), () => {}, {
        cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders,
        approvalRestrictions, approvalTreeSearchKey, resolveApproval, resolveApprovalFromContext,
      });
      assert.throws(() => permissions.gate.check(), /记忆已关闭/);
      cfgMemoryBackend.override(settings, 'local');
      const local = permissions.gate;
      local.check();
      assert.equal(local.network, false);
      assert.throws(() => assertDreamExecution(local));
      cfgToolsApprovalMode.override(settings, 'yolo');
      cfgAutolearnEnabled.override(settings, true);
      const active = permissions.gate;
      const regular = assertDreamExecution(active);
      const skill = assertDreamExecution(active, 'learn');
      cfgAutolearnEnabled.override(settings, false);
      assert.equal(skill.aborted, true);
      assert.equal(regular.aborted, false);
      active.check('deep');
      cfgToolsApproval.override(settings, { bash: 'deny' });
      assert.equal(regular.aborted, true);
      assert.throws(() => assertDreamExecution(permissions.gate));
      cfgMemoryBackend.override(settings, 'off');
      assert.equal(active.signal.aborted, true);
      assert.throws(() => permissions.gate.check(), /记忆已关闭/);
      ctx.ui.notify('fixture-permission-pass', 'info');
    } catch (error) {
      ctx.ui.notify('fixture-permission-fail:' + (error?.stack ?? String(error)), 'error');
    } finally {
      permissions?.close();
      cfgMemoryBackend.override(settings, old[0]);
      cfgAutolearnEnabled.override(settings, old[1]);
      cfgToolsApprovalMode.override(settings, old[2]);
      cfgOffline.override(settings, old[3]);
      cfgToolsApproval.override(settings, old[4]);
    }
  }});
}`),
]);
const environment: Record<string, string> = {};
for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "windir", "PATHEXT", "COMSPEC", "ComSpec", "TMP", "TEMP"]) {
  const value = process.env[key];
  if (value !== undefined) environment[key] = value;
}
const hostPath = `${join(project, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`;
Object.assign(environment, {
  PATH: hostPath, Path: hostPath, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: agent, OMP_DAEMON_DIR: daemonDir,
});
const child = Bun.spawn([bun, omp, "--cwd", workspace, "--mode", "rpc", "--model", "fixture/host",
  "--offline", "--no-extensions", ...(permissionOnly ? [] : ["--session-dir", sessions, "-e", project]),
  ...(temporary ? ["--no-session"] : []), "-e", fixturePackage],
{ env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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
      try { history.push(JSON.parse(line) as Rpc); } catch { continue; }
      for (const watcher of watchers) watcher();
    }
  }
})();

function next(predicate: (frame: Rpc) => boolean, from = 0, limit = 8_000): Promise<Rpc> {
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
async function send(command: Record<string, unknown>) {
  const id = `fixture-${++sequence}`;
  const before = history.length;
  child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
  child.stdin.flush();
  const response = await next(frame => frame.type === "response" && frame.id === id, before);
  assert.equal(response.success, true, JSON.stringify(response));
  return before;
}

async function notify(command: string, predicate: (message: string) => boolean) {
  const before = await send({ type: "prompt", message: command });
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

const promptToFinal = async (message: string) => {
  const before = await send({ type: "prompt", message });
  await next(frame => frame.type === "extension_ui_request" && frame.method === "notify" && frame.message === "fixture-final", before);
};

try {
  await next(frame => frame.type === "ready", 0, 16_000);
  if (permissionOnly) {
    const result = await notify("/dream-fixture-permissions", line => /^fixture-permission-(?:pass|fail)/.test(line));
    assert.equal(result.message, "fixture-permission-pass");
    assert.deepEqual(await inbox(), []);
    assert.equal(requests.length, 0);
    await notify("/dream-fixture-managed-timer", line => line === "fixture-managed-timer-fired");
    console.log("PASS packaged native manifest, canonical Settings authority, synchronous revocation, and host-managed timer callback");
  } else if (temporary) {
    await notify("/dream-fixture-setting local", line => line === "fixture-effective:local");
    await notify("/dream status", line => /停用|关闭/.test(line));
    await promptToFinal("Synthetic nonpersistent turn.");
    assert.deepEqual(await inbox(), []);
    assert.ok(requests.some(request => request.model === "host"));
    console.log("PASS native --no-session reaches the host model but not Dream ingestion");
  } else {
    await notify("/dream status", line => /停用|关闭/.test(line));
    await notify("/dream deep", line => /停用|关闭|权限|Dream：/.test(line));
    assert.deepEqual(await inbox(), []);
    assert.equal(requests.length, 0);
    console.log("PASS packaged OMP /dream registration and off: no inbox or model requests");

    const closed = "off-window-only-marker";
    await promptToFinal(`Synthetic closed-window request ${closed}`);
    assert.deepEqual(await inbox(), []);

    await notify("/dream-fixture-setting local", line => line === "fixture-effective:local");
    await notify("/dream status", line => /已启用/.test(line));
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345678901";
    const marker = "synthetic-address-family-marker";
    await promptToFinal(`Diagnose localhost versus 127.0.0.1: ${marker}. api_key=${secret}`);
    const ingested = (await inbox()).join("\n");
    assert.match(ingested, /synthetic-address-family-marker/);
    assert.ok(!ingested.includes(secret) && !ingested.includes(closed), ingested);

    await notify("/dream-fixture-setting arm-memory", line => line === "fixture-effective:arm-memory");
    await promptToFinal("Synthetic request spanning a revoked memory epoch.");
    assert.equal((await inbox()).length, 1);
    await notify("/dream-fixture-setting learn-on", line => line === "fixture-effective:learn-on");
    await notify("/dream-fixture-setting arm-learn", line => line === "fixture-effective:arm-learn");
    await promptToFinal("Synthetic request spanning a revoked learning epoch.");
    await promptToFinal("Synthetic request after reopening learning.");
    const turns = (await inbox()).map(body => JSON.parse(body) as Turn);
    assert.equal(turns.length, 3);
    assert.equal(turns.find(turn => turn.evidence.some(item => item.text.includes("revoked learning epoch")))?.learn, false);
    assert.equal(turns.find(turn => turn.evidence.some(item => item.text.includes("after reopening learning")))?.learn, true);
    assert.ok(requests.every(request => request.model === "host"));
    console.log("PASS live scope, final-turn capture, redaction, and in-flight memory/learning revocation without replay");

    await notify("/dream-fixture-setting learn-off", line => line === "fixture-effective:learn-off");
    const deadline = performance.now() + 10_000;
    for (;;) {
      const status = await notify("/dream status", line => line.includes("Worker："));
      if (status.message?.includes("Worker：空闲") && status.message.includes(`profile=${turns.length}`)) break;
      assert.ok(performance.now() < deadline, `Profile batch did not finish: ${status.message}`);
      await Bun.sleep(100);
    }
    const scope = openProjectMemory(await projectMemory(workspace, agent));
    const base = await readSnapshot(scope.directory);
    const lesson = {
      id: "fixture-listener", kind: "lesson" as const, status: "active" as const, title: "IPv4 listener address-family comparison",
      body: "Fixture recall proof: compare the loopback listener address and the hostname resolution before changing ports.",
      tags: ["ipv4", "localhost", "listener"], evidence: ["fixture-observation"],
    };
    await commitSnapshot(scope.directory, base.version, "host-recall-fixture", "deep", { ...base, entries: [...base.entries, lesson] }, () => {});
    const requestCount = requests.length;
    await promptToFinal("How do I diagnose whether the IPv4 localhost listener and the resolved addresses match?");
    assert.ok(requests.slice(requestCount).some(item => item.model === "host" &&
      item.body.includes("How do I diagnose whether the IPv4") && item.body.includes("Fixture recall proof")),
      "The provider must receive the listener lesson with the matching task");
    const previousIds = new Set((await inbox()).map(body => (JSON.parse(body) as Turn).sessionId));
    await send({ type: "new_session" });
    await promptToFinal("Synthetic new session following a session switch.");
    const switched = (await inbox()).map(body => JSON.parse(body) as Turn)
      .find(turn => turn.evidence.some(item => item.text.includes("following a session switch")));
    assert.ok(switched && !previousIds.has(switched.sessionId));
    console.log("PASS real provider receives applicable pre-start recall and a native session switch starts fresh capture");

    for (const backend of ["hindsight", "mnemopi", "sharpshooter"]) {
      await notify(`/dream-fixture-setting ${backend}`, line => line === `fixture-effective:${backend}`);
      await notify("/dream status", line => /已启用/.test(line));
    }
    await notify("/dream-fixture-setting off", line => line === "fixture-effective:off");
    await notify("/dream status", line => /停用|关闭/.test(line));
  }
  assert.ok(!history.some(frame => frame.type === "extension_error"), JSON.stringify(history.filter(frame => frame.type === "extension_error")));
  await send({ type: "prompt", message: "/dream-fixture-shutdown" });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 20_000);
  const exit = await child.exited;
  clearTimeout(timer);
  await frames;
  const warnings = (await stderr).trim();
  if (warnings) console.error(warnings);
  server.stop(true);
  try {
    if (process.exitCode !== 1) {
      assert.equal(exit, 0, warnings);
      assert.equal(await readFile(shutdownFile, "utf8"), "native shutdown");
      console.log("PASS native shutdown callback completed before process exit");
    }
  } finally {
    try {
      await closeDaemon();
    } finally {
      await removeFixture(root);
    }
  }
}
