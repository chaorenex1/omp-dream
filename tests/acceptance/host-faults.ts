import { strict as assert } from "node:assert";
import { cp, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { removeFixture } from "./cleanup.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// bun tests/acceptance/host-faults.ts [--smoke | --python-env <offline fixture venv>]
// The fixture controls real scoped host settings and injects one process exit at the IPC ack boundary.
type Frame = { type: string; id?: string; method?: string; message?: string; success?: boolean };
type SentPrompt = { id: string; from: number };
interface Host {
  next(predicate: (frame: Frame) => boolean, from?: number): Promise<Frame>;
  send(message: string): SentPrompt;
  ack(sent: SentPrompt): Promise<void>;
  notify(message: string, expected: RegExp): Promise<string>;
  notice(expected: RegExp, from: number): Promise<Frame>;
  stop(): Promise<void>;
  control: string;
  exited: Promise<number>;
}
type ProviderCall = { model: string; body: string; light: boolean; evidence: string | undefined };
const source = fileURLToPath(new URL("../../", import.meta.url));
const omp = join(source, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
const fixtureRoot = process.env.DREAM_HOST_FAULT_FIXTURE_ROOT;
if (!fixtureRoot) {
  const privateRoot = await mkdtemp(join(tmpdir(), "omp dream host faults "));
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|pathext|comspec)$/i.test(key))) as Record<string, string>;
  try {
    const isolate = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      cwd: source,
      env: {
        ...system, DREAM_HOST_FAULT_FIXTURE_ROOT: privateRoot,
        HOME: privateRoot, USERPROFILE: privateRoot, APPDATA: privateRoot, LOCALAPPDATA: privateRoot,
        XDG_CACHE_HOME: privateRoot, TEMP: privateRoot, TMP: privateRoot,
      },
      stdin: "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true,
    });
    process.exitCode = await isolate.exited;
  } finally {
    // The child imports OMP's native module; only its parent can remove mapped DLLs after exit.
    await removeFixture(privateRoot);
  }
  process.exit(process.exitCode ?? 1);
}
const root: string = fixtureRoot;
// Resolve OMP only inside the isolated child: its import can map the native addon under HOME.
const { isolateDaemonForSmokeTest } = await import("@oh-my-pi/pi-coding-agent/daemon/client");
const teardownDaemon = await isolateDaemonForSmokeTest();
const project = join(root, "workspace");
const agent = join(root, "agent");
const fixture = join(root, "test-controls.ts");
const sentinel = "outside-dream-sentinel";
const secret = "sk-abcdefghijklmnopqrstuvwxyz012345678901";
const draftPrompt = "Distill reusable operations from a single authorized completed turn";
const draftFeedback = "Native isolated DSPy draft completed; no skill changed.";
const calls: ProviderCall[] = [];
const entered = Promise.withResolvers<ProviderCall>();
const release = Promise.withResolvers<void>();
let fault: "none" | "invalid" | "hold" = "none";

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== "/v1/chat/completions" || request.method !== "POST") {
    return new Response("fixture only", { status: 404 });
  }
  const body = await request.text();
  const { model, messages, tools } = JSON.parse(body) as {
    model: string;
    messages: { content: string | { type: string; text?: string }[] | null }[];
    tools?: { function?: { name?: string } }[];
  };
  const content = messages.map(({ content }) => typeof content === "string" ? content :
    (content ?? []).filter(block => block.type === "text").map(block => block.text).join("\n")).join("\n");
  const light = model === "memory" && content.includes("Stage short-term candidates");
  const evidence = /"id"\s*:\s*"(e-[a-f0-9]{64})"\s*,\s*"source"\s*:\s*"user"/.exec(content)?.[1];
  const call = { model, body, light, evidence };
  calls.push(call);
  const base = { id: `chatcmpl-host-fault-${calls.length}`, model, created: 1, object: "chat.completion.chunk" };
  const yieldTool = tools?.some(tool => tool.function?.name === "yield");
  let validYield = yieldTool;
  let data: unknown = { changes: [], reviews: [] };
  if (light) {
    if (fault === "hold") {
      entered.resolve(call);
      await release.promise;
    } else if (fault === "invalid") {
      validYield = false;
    }
    data = { entries: evidence ? [{
      title: "Compare listener address families", body: "Check the observed listener family before changing the address.",
      conditions: "A running TCP listener and a refusing connection.", tags: ["listener", "address families"],
      evidenceIds: [evidence], specialCase: false, kind: "fact", outcome: "observed",
    }] : [] };
  } else if (content.includes("Choose how to incorporate each supplied candidate")) {
    const key = /"candidateKey"\s*:\s*"([a-z0-9-]+)"/.exec(content)?.[1];
    data = { operations: key ? [{ candidateKey: key, action: "added", priorIds: [] }] : [] };
  } else if (content.includes(draftPrompt)) {
    data = { feedback: draftFeedback, drafts: [] };
  } else if (content.includes("Extract only explicitly stated, durable collaboration preferences")) {
    data = { changes: [] };
  }
  const frames = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: validYield ? { tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: "yield", arguments: JSON.stringify({ data }) } }] } : { content: "Synthetic listener observation received." }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: validYield ? "tool_calls" : "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
  ];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
} });

function start(name: string, crash = false): Host {
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|pathext|comspec|tmp|temp)$/i.test(key))) as Record<string, string>;
  const path = [join(source, "node_modules", ".bin"), process.env.PATH ?? process.env.Path ?? ""].join(delimiter);
  const env = {
    ...system, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, OMP_DAEMON_DIR: process.env.OMP_DAEMON_DIR!, PATH: path, Path: path,
    DREAM_FIXTURE_CONTROL: join(root, `control-${name}`), DREAM_FIXTURE_CRASH: crash ? "1" : "0",
  };
  const child = Bun.spawn([process.execPath, omp, "--cwd", project, "--session-dir", join(root, `sessions-${name}`), "--mode", "rpc", "--model", "fixture/host", "--offline", "--no-extensions", "-e", source, "-e", fixture], { cwd: project, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const log: Frame[] = [];
  const events = new EventTarget();
  const stderr = new Response(child.stderr).text();
  const stream = (async () => {
    let pending = "";
    const decoder = new TextDecoder();
    for await (const bytes of child.stdout) {
      pending += decoder.decode(bytes, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line) continue;
        let frame: Frame;
        try { frame = JSON.parse(line) as Frame; } catch { continue; }
        log.push(frame);
        events.dispatchEvent(new Event("frame"));
      }
    }
  })();
  let sequence = 0;
  async function next(predicate: (frame: Frame) => boolean, from = 0, limit = 12_000): Promise<Frame> {
    const match = log.slice(from).find(predicate);
    if (match) return match;
    let index = log.length;
    const { promise, resolve, reject } = Promise.withResolvers<Frame>();
    const watch = () => {
      while (index < log.length) {
        const item = log[index++]!;
        if (predicate(item)) { resolve(item); return; }
      }
    };
    const timer = setTimeout(() => reject(new Error(`${name} RPC timed out: ${JSON.stringify(log.slice(-6))}`)), limit);
    events.addEventListener("frame", watch);
    return promise.finally(() => { clearTimeout(timer); events.removeEventListener("frame", watch); });
  }
  function send(message: string) {
    const id = `${name}-${++sequence}`;
    const from = log.length;
    child.stdin.write(`${JSON.stringify({ id, type: "prompt", message })}\n`);
    child.stdin.flush();
    return { id, from };
  }
  async function ack(sent: SentPrompt) {
    const reply = await next(frame => frame.type === "response" && frame.id === sent.id, sent.from);
    assert.equal(reply.success, true, JSON.stringify(reply));
  }
  async function notify(message: string, expected: RegExp) {
    const sent = send(message);
    const [, frame] = await Promise.all([ack(sent), notice(expected, sent.from)]);
    return frame.message!;
  }
  function notice(expected: RegExp, from: number) {
    return next(frame => frame.type === "extension_ui_request" && frame.method === "notify" && typeof frame.message === "string" && expected.test(frame.message), from);
  }
  async function stop() {
    if (child.exitCode === null) {
      send("/dream-fixture-shutdown");
      const timer = setTimeout(() => child.kill(), 4_500);
      try {
        assert.equal(await child.exited, 0, `${name}: native shutdown did not finish`);
      } finally {
        clearTimeout(timer);
        child.stdin.end();
      }
    }
    await stream;
    const warnings = (await stderr).trim();
    if (warnings) console.error(`${name}: ${warnings}`);
  }
  return { next, send, ack, notify, notice, stop, control: env.DREAM_FIXTURE_CONTROL, exited: child.exited };
}

const running: Host[] = [];
async function window(name: string, crash = false) {
  const host = start(name, crash);
  running.push(host);
  await host.next(frame => frame.type === "ready");
  return host;
}

async function current(directory: string) {
  const pointer = Bun.file(join(directory, "CURRENT"));
  return await pointer.exists() ? (await pointer.text()).trim() : null;
}

try {
  await Promise.all([mkdir(project), mkdir(agent)]);
  const config = JSON.stringify({ memory: { backend: "off" }, autolearn: { enabled: false, autoContinue: false }, modelRoles: { memory: "fixture/memory" }, tools: { approvalMode: "yolo" } });
  await Promise.all([
    Bun.write(join(project, "untouched.txt"), sentinel),
    Bun.write(join(agent, "config.yml"), config),
    Bun.write(join(agent, "memories", "untouched.txt"), sentinel),
    Bun.write(join(agent, "skills", "untouched.txt"), sentinel),
    Bun.write(join(agent, "models.yml"), JSON.stringify({ providers: { fixture: { baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "synthetic-faults", models: ["host", "memory"].map(id => ({ id, name: id, reasoning: false })) } } })),
    Bun.write(fixture, `import { appendFileSync, watchFile, unwatchFile } from 'node:fs';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgMemoryBackend } from '@oh-my-pi/pi-coding-agent/memory-backend/settings';
import { cfgOffline } from '@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy';
import { cfgToolsApprovalMode } from '@oh-my-pi/pi-coding-agent/tools/settings';
import { cfgAutolearnEnabled } from '@oh-my-pi/pi-coding-agent/autolearn/settings';
export default function(pi) {
  const control = process.env.DREAM_FIXTURE_CONTROL;
  function trace(event, ctx) {
    const manager = ctx.sessionManager;
    const messages = event.messages?.map(message => ({ role: message.role, time: message.timestamp, model: message.model, provider: message.provider, stop: message.stopReason }));
    const branch = manager.getBranch().slice(-8).map(entry => ({ type: entry.type, id: entry.id, role: entry.message?.role, time: entry.message?.timestamp, model: entry.message?.model, provider: entry.message?.provider, stop: entry.message?.stopReason }));
    appendFileSync(control + '.trace', JSON.stringify({ type: event.type, reason: event.reason, willContinue: event.willContinue, awaiting: event.awaitingAsyncWork, kind: ctx.agent.kind, persisted: !!manager.getSessionFile(), leaf: manager.getLeafId(), messages, branch }) + '\\n');
  }
  pi.on('before_agent_start', trace);
  pi.on('agent_end', (event, ctx) => {
    trace(event, ctx);
    if (!event.willContinue && !event.awaitingAsyncWork) ctx.ui.notify('fixture-final-agent-end', 'info');
  });
  if (process.env.DREAM_FIXTURE_CRASH === '1') {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message, ...args) {
      if (message?.type === 'committed' && message.stage === 'light') process.exit(73);
      return post.call(this, message, ...args);
    };
  }
  pi.registerCommand('dream-fixture-shutdown', { description: 'Close only this isolated fixture', handler(_args, ctx) { ctx.shutdown(); } });
  pi.registerCommand('dream-fixture-learn', { description: 'Enable only this synthetic profile', handler(_args, ctx) {
    const settings = findScopedSettings(ctx.cwd);
    if (!settings || settings.getCwd() !== ctx.cwd) throw new Error('Missing active scoped settings');
    cfgAutolearnEnabled.override(settings, true);
    ctx.ui.notify('fixture-learning:' + cfgAutolearnEnabled.get(settings), 'info');
  }});
  pi.registerCommand('dream-fixture-enable', { description: 'Synthetic profile setting only', handler(_args, ctx) {
    const settings = findScopedSettings(ctx.cwd);
    if (!settings || settings.getCwd() !== ctx.cwd) throw new Error('Missing active scoped settings');
    cfgToolsApprovalMode.override(settings, 'yolo');
    cfgMemoryBackend.override(settings, 'local');
    cfgOffline.override(settings, false);
    watchFile(control, { interval: 40, persistent: false }, stat => {
      if (!stat.size) return;
      unwatchFile(control);
      cfgToolsApprovalMode.override(settings, 'write');
      ctx.ui.notify('fixture-policy:' + cfgToolsApprovalMode.get(settings), 'info');
    });
    ctx.ui.notify('fixture-enabled:' + cfgMemoryBackend.get(settings), 'info');
  }});
}`),
  ]);
  const a = await window("a");
  const pythonOption = process.argv.indexOf("--python-env");
  if (pythonOption !== -1) {
    const venv = process.argv[pythonOption + 1];
    assert.ok(venv && await Bun.file(join(venv, "pyvenv.cfg")).exists(), "Pass the prepared offline fixture venv directory");
    const environment = join(agent, "dreams", "runtime", "python");
    const id = "00000000-0000-0000-0000-000000000001";
    await mkdir(join(environment, "envs"), { recursive: true });
    await cp(venv, join(environment, "envs", id), { recursive: true });
    await Bun.write(join(environment, "CURRENT"), `${id}\n`);
    await a.notify("/dream-fixture-enable", /^fixture-enabled:local$/);
    await a.notify("/dream-fixture-learn", /^fixture-learning:true$/);

    const turn = a.send("I verified the local preview: compare the listener address family before changing the client address. Native offline DSPy fixture.");
    await Promise.all([a.ack(turn), a.notice(/^fixture-final-agent-end$/, turn.from)]);
    let status = await a.notify("/dream status", /技能：/);
    for (let attempt = 0; attempt < 40 && !status.includes("技能：已记录 1 轮"); attempt++) {
      await Bun.sleep(100);
      status = await a.notify("/dream status", /技能：/);
    }
    assert.match(status, /技能：已记录 1 轮、待审候选 0/, status);
    await a.notify("/dream insights", /Native isolated DSPy draft completed/);
    const drafts = calls.filter(call => call.body.includes(draftPrompt));
    assert.deepEqual(drafts.map(call => call.model), ["memory"]);
    assert.ok(drafts[0]!.body.includes("Native offline DSPy fixture"));
    await assert.rejects(readdir(join(agent, "managed-skills")), { code: "ENOENT" });
    assert.equal(await readFile(join(environment, "CURRENT"), "utf8"), `${id}\n`);
    console.log("PASS native final turn runs the isolated DSPy bridge once through @memory without installation, publication or an early review");
  } else if (process.argv.includes("--smoke")) {
    const status = await a.notify("/dream status", /Dream/);
    const turn = a.send("Synthetic host provider prerequisite");
    await Promise.all([a.ack(turn), a.next(frame => frame.type === "agent_end", turn.from)]);
    await a.notify("/dream-fixture-enable", /^fixture-enabled:local$/);
    assert.deepEqual(calls.map(call => call.model), ["host"]);
    console.log(`PASS native packaged OMP registered /dream, scoped-settings alias, isolated loopback: ${status.split("\n")[0]}`);
  } else {
    await a.notify("/dream status", /停用|关闭/);
    const b = await window("b");
    await Promise.all([a.notify("/dream-fixture-enable", /^fixture-enabled:local$/), b.notify("/dream-fixture-enable", /^fixture-enabled:local$/)]);
    const turn = a.send(`I verified the TCP listener on 127.0.0.1 refuses a connection to localhost: fault-address-family-marker.\napi_key=${secret}`);
    await Promise.all([a.ack(turn), a.notice(/^fixture-final-agent-end$/, turn.from)]);
    const trace = await readFile(a.control + ".trace", "utf8");
    if (!trace.includes('"type":"agent_end"')) throw new Error(`No packaged extension final event:\n${trace}`);
    const projects = join(agent, "dreams", "projects");
    const ids = await readdir(projects);
    assert.equal(ids.length, 1);
    const directory = join(projects, ids[0]!);
    let status = await a.notify("/dream status", /Worker：/);
    for (let attempt = 0; attempt < 12 && !status.includes("Worker：空闲"); attempt++) {
      await Bun.sleep(100);
      status = await a.notify("/dream status", /Worker：/);
    }
    assert.match(status, /Worker：空闲/);
    assert.doesNotMatch(status, /收件箱：0/, `No persisted turn despite loaded host callbacks:\n${trace}`);
    const prior = await current(directory);

    fault = "invalid";
    const beforeFailure = calls.length;
    await a.notify("/dream nap", /^Dream：/);
    assert.ok(calls.slice(beforeFailure).some(call => call.light), "The error must follow the native SSE call");
    assert.equal(await current(directory), prior);
    console.log("PASS invalid model result leaves the native Worker publication unchanged");

    fault = "hold";
    const pending = a.send("/dream nap");
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => deadline.reject(new Error("Native light model did not reach the loopback fixture")), 12_000);
    const blocked = await Promise.race([entered.promise, deadline.promise]).finally(() => clearTimeout(timer));
    assert.equal(blocked.model, "memory");
    assert.ok(!blocked.body.includes(secret), "A raw synthetic credential reached @memory");
    assert.ok(blocked.evidence, "No source user evidence in the light request");
    assert.ok(blocked.body.includes("fault-address-family-marker"), "No synthetic observation marker in the light request");
    const beforeContention = calls.length;
    await b.notify("/dream nap", /另一窗口正在处理|其他窗口已持有/);
    assert.equal(calls.length, beforeContention);
    assert.equal(await current(directory), prior);
    await Bun.write(a.control, "revoke\n");
    await Promise.all([a.notice(/^fixture-policy:write$/, pending.from), a.notice(/^Dream：/, pending.from), a.ack(pending)]);
    assert.deepEqual(await readdir(join(agent, "dreams", "runtime", "calls")), []);
    fault = "none";
    release.resolve();
    assert.equal(await current(directory), prior);
    const normal = a.send("Synthetic ordinary turn after Dream permission revocation");
    await Promise.all([a.ack(normal), a.next(frame => frame.type === "agent_end", normal.from)]);
    assert.equal(calls.at(-1)?.model, "host");
    console.log("PASS two packaged hosts share one project lock; live policy revocation cancels the active model and ordinary chat continues");

    const crashing = await window("crash", true);
    await crashing.notify("/dream-fixture-enable", /^fixture-enabled:local$/);
    const beforeCrash = calls.length;
    crashing.send("/dream deep");
    const exitDeadline = setTimeout(() => deadline.reject(new Error("Native host did not exit at the acknowledgement boundary")), 12_000);
    assert.equal(await Promise.race([crashing.exited, deadline.promise]).finally(() => clearTimeout(exitDeadline)), 73);
    const committed = await current(directory);
    assert.ok(committed && committed !== prior);
    assert.match(await readFile(join(directory, "versions", committed, "CANDIDATES.md"), "utf8"), /Compare listener address families/);
    assert.equal(calls.slice(beforeCrash).filter(call => call.light).length, 1);
    const resumed = await window("resumed");
    await resumed.notify("/dream-fixture-enable", /^fixture-enabled:local$/);
    const crashState = JSON.parse(await readFile(join(directory, "versions", committed, "state.json"), "utf8")) as { runId: string };
    const recovered = await resumed.notify("/dream report", /根据已提交版本补记/);
    assert.ok(recovered.includes(crashState.runId) && recovered.includes("已提交：light"));
    const beforeResume = calls.length;
    await resumed.notify("/dream deep", / · deep · /);
    assert.ok(!calls.slice(beforeResume).some(call => call.light));
    const published = await current(directory);
    assert.ok(published && published !== committed);
    const memory = await readFile(join(directory, "versions", published, "MEMORY.md"), "utf8");
    assert.equal(memory.match(/Compare listener address families/g)?.length, 1);
    await resumed.notify("/dream deep", /没有待处理/);
    assert.equal(await current(directory), published);
    const runs = join(directory, "journals", "runs");
    const receipts = await Promise.all((await readdir(runs)).map(name => readFile(join(runs, name), "utf8")));
    assert.equal(receipts.filter(text => JSON.parse(text).runId === crashState.runId).length, 1);
    console.log("PASS restart after committed-light acknowledgement loss resumes deep without duplicate extraction, publication or journal");

    assert.equal(await readFile(join(agent, "config.yml"), "utf8"), config);
    for (const path of [join(project, "untouched.txt"), join(agent, "memories", "untouched.txt"), join(agent, "skills", "untouched.txt")]) assert.equal(await readFile(path, "utf8"), sentinel);
    assert.deepEqual(await readdir(project), ["untouched.txt"]);
    assert.equal(await Bun.file(join(agent, "dreams", "runtime", "python", "CURRENT")).exists(), false);
    await assert.rejects(readdir(join(agent, "managed-skills")), { code: "ENOENT" });
    console.log("PASS no business project, ordinary profile memory, skill, settings or Python changes");
  }
} finally {
  release.resolve();
  try {
    await Promise.all(running.map(host => host.stop()));
  } finally {
    server.stop(true);
    await teardownDaemon();
  }
}
