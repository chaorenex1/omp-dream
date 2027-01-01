import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Completion, Gate, Inference, PythonStep } from "./contracts.ts";
import { atomicWrite, withLock } from "./disk.ts";
import { assertDreamExecution } from "./permissions.ts";

const MODEL_MS = 120_000;
const PYTHON_MS = 600_000;
const INSTALL_MS = 600_000;
const MAX_INPUT = 2 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const ENV_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const REQUEST_ID = /^[\w.-]{1,100}$/u;
const SCRIPT = fileURLToPath(new URL("./python/evolve.py", import.meta.url));
const LAUNCH_ENV = /^(?:PATH|SYSTEMROOT|WINDIR|PATHEXT|COMSPEC|LANG|LC_ALL|TZ)$/iu;
const INSTALL_ENV = /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CACHE_HOME|TMPDIR|TEMP|TMP|SYSTEMDRIVE|HOMEDRIVE|HOMEPATH|https?_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/iu;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function encode(value: unknown, max: number): string {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) > max) throw new Error("Dream JSON 数据无效或超过大小上限。");
  return text;
}

function decode(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Dream 子进程返回了无效的 JSON。");
  }
}

function frame(line: string): Record<string, unknown> {
  const value = decode(line);
  if (!object(value)) throw new Error("Dream 子进程返回了无效的 JSON 事件。");
  return value;
}

// Keep only the current line; never retain the model's event stream, prompts or reasoning.
async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let rest = "";
  let bytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT) throw new Error("Dream 子进程输出超过上限。");
    rest += decoder.decode(chunk, { stream: true });
    let start = 0;
    let end = rest.indexOf("\n");
    while (end !== -1) {
      if (end - start > MAX_LINE) throw new Error("Dream 子进程事件超过上限。");
      const line = rest.slice(start, end).trim();
      if (line) yield line;
      start = end + 1;
      end = rest.indexOf("\n", start);
    }
    rest = rest.slice(start);
    if (rest.length > MAX_LINE) throw new Error("Dream 子进程事件超过上限。");
  }
  rest = (rest + decoder.decode()).trim();
  if (rest) yield rest;
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  let bytes = 0;
  let result = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > MAX_LINE) throw new Error("Dream 子进程输出超过上限。");
    result += decoder.decode(chunk, { stream: true });
  }
  return result + decoder.decode();
}

async function diagnostics(stream: ReadableStream<Uint8Array>): Promise<string> {
  // Stderr can contain prompts and credentials. Classify failure without retaining arbitrary text.
  const decoder = new TextDecoder();
  let tail = "";
  let reason = "";
  for await (const chunk of stream) {
    tail = (tail.slice(-200) + decoder.decode(chunk.subarray(0, 4096), { stream: true })).slice(-4296);
    if (/no (?:available )?models|unknown model|model not found|no model.*(?:configured|resolved)/iu.test(tail)) reason = "模型角色不可用";
    else if (/credential|api.?key|unauthori[sz]ed|authentication/iu.test(tail)) reason = "提供商认证失败";
    else if (/offline|not found in the cache/iu.test(tail)) reason = "离线缓存不足";
    else if (/ModuleNotFoundError|ImportError/iu.test(tail)) reason = "依赖无法导入";
    else if (/schema|without a valid yield/iu.test(tail)) reason = "没有通过校验的结构化输出";
  }
  return reason;
}

type Streams = Bun.Subprocess<"pipe", "pipe", "pipe">;

async function processResult<T>(command: string[], cwd: string, env: Record<string, string | undefined>, signal: AbortSignal, label: string, read: (child: Streams) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let child: Streams;
  try {
    child = Bun.spawn(command, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`${label}无法启动${code ? `（${code}）` : ""}。`);
  }
  const kill = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  signal.addEventListener("abort", kill, { once: true });
  if (signal.aborted) kill();
  const diagnostic = diagnostics(child.stderr);
  try {
    const [value, exitCode, reason] = await Promise.all([read(child), child.exited, diagnostic]);
    signal.throwIfAborted();
    if (exitCode !== 0) throw new Error(`${label}退出码 ${exitCode}${reason ? `：${reason}` : ""}。`);
    return value;
  } catch (error) {
    kill();
    await child.exited;
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

async function removeCallDirectory(directory: string) {
  // On Windows the process exit notification can precede release of the child's working directory.
  const until = performance.now() + 2_000;
  for (;;) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || code !== "EBUSY" || performance.now() >= until) throw error;
      await Bun.sleep(50);
    }
  }
}

function deadline(signals: AbortSignal[], milliseconds: number, label: string): AbortSignal {
  const timer = AbortSignal.timeout(milliseconds);
  const timeout = new AbortController();
  timer.addEventListener("abort", () => timeout.abort(new Error(`${label}超时。`)), { once: true });
  return AbortSignal.any([...signals, timeout.signal]);
}

function environmentFor(directory: string, install: boolean): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (LAUNCH_ENV.test(key) || (install && INSTALL_ENV.test(key)))) env[key] = value;
  }
  if (!install) Object.assign(env, { HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory, TEMP: directory, TMP: directory, TMPDIR: directory });
  return env;
}

function binaryOnPath(name: string, cwd: string, path: string): string | null {
  return Bun.which(name, { cwd, PATH: path.split(delimiter).filter(isAbsolute).join(delimiter) });
}

function interpreter(directory: string): string {
  return process.platform === "win32" ? join(directory, "Scripts", "python.exe") : join(directory, "bin", "python");
}

function installationPath(): string {
  const active = [process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX].filter((path): path is string => !!path);
  const paths = process.env.PATH ?? process.env.Path ?? "";
  return paths.split(delimiter).filter(path => isAbsolute(path) && !active.some(root => {
    const part = relative(root, path);
    return part === "" || (!part.startsWith(`..${sep}`) && part !== ".." && !isAbsolute(part));
  })).join(delimiter);
}

function ompCommand(directory: string): string[] {
  const entry = Bun.main.replaceAll("\\", "/");
  if (/\/(?:\$bunfs|~bun)\//iu.test(entry) && /(?:^|[\\/])omp(?:\.exe)?$/iu.test(process.execPath)) return [process.execPath];
  if (/\/@oh-my-pi\/pi-coding-agent\/(?:dist\/cli\.js|src\/cli\.ts)$/u.test(entry)) return [process.execPath, Bun.main];
  const bun = binaryOnPath("bun", directory, process.env.PATH ?? process.env.Path ?? "");
  if (!bun) throw new Error("找不到运行固定 OMP 入口所需的 Bun。");
  const host = fileURLToPath(new URL("../dist/cli.js", import.meta.resolve("@oh-my-pi/pi-coding-agent")));
  return [bun, host];
}

function parseInference(value: unknown): Inference {
  if (!object(value) || typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 64_000
    || !Object.hasOwn(value, "input") || !object(value.schema)
    || Object.keys(value.schema).length === 0 || (value.identity !== undefined && typeof value.identity !== "boolean")
    || Object.keys(value).some(key => !["prompt", "input", "schema", "identity"].includes(key))) {
    throw new Error("无效的 Dream 推理请求。");
  }
  return value as unknown as Inference;
}

async function events(stream: ReadableStream<Uint8Array>): Promise<Completion | undefined> {
  const callModels = new Map<string, string | undefined>();
  let success: { id: string; value: unknown } | undefined;
  let total = 0;
  let usageComplete = true;
  let assistants = 0;
  for await (const line of lines(stream)) {
    const event = frame(line);
    if (event.type === "message_end" && object(event.message) && event.message.role === "assistant") {
      const message = event.message;
      assistants += 1;
      const usage = object(message.usage) && message.usage.totalTokens;
      if (typeof usage === "number" && Number.isSafeInteger(usage) && usage >= 0) total += usage;
      else usageComplete = false;
      if (!Array.isArray(message.content)) continue;
      const provider = message.upstreamProvider ?? message.provider;
      const model = message.upstreamModel ?? message.model;
      const identity = typeof provider === "string" && provider && typeof model === "string" && model ? `${provider}/${model}` : undefined;
      for (const call of message.content) {
        if (object(call) && call.type === "toolCall" && call.name === "yield" && typeof call.id === "string") {
          callModels.set(call.id, callModels.has(call.id) ? undefined : identity);
        }
      }
    } else if (event.type === "tool_execution_end" && event.toolName === "yield" && !event.isError && object(event.result)) {
      const details = event.result.details;
      if (!object(details) || details.status !== "success") continue;
      if (success || typeof event.toolCallId !== "string" || !Object.hasOwn(details, "data") || details.data === null || details.schemaOverridden === true || Array.isArray(details.type)) {
        throw new Error("OMP 未返回唯一、有效的结构化 yield。");
      }
      success = { id: event.toolCallId, value: details.data };
    }
  }
  if (!success) return undefined;
  const model = callModels.get(success.id);
  return { value: success.value, ...(model ? { model } : {}), ...(usageComplete && assistants && Number.isSafeInteger(total) ? { tokens: total } : {}) };
}

export class DreamRuntime {
  private readonly agentDir: string;
  private readonly directory: string;
  private installing = false;
  private installationError: string | undefined;
  private computationError: string | undefined;
  private readonly skillCalls = new WeakMap<AbortSignal, { used: number; limit: number }>();

  constructor(agentDir: string) {
    this.agentDir = resolve(agentDir);
    this.directory = join(this.agentDir, "dreams", "runtime", "python");
  }

  async environment(): Promise<string | null> {
    let id: string;
    try {
      id = (await readFile(join(this.directory, "CURRENT"), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!ENV_ID.test(id)) throw new Error("Python 环境指针无效；请运行 /dream reinstall。");
    return interpreter(join(this.directory, "envs", id));
  }

  async status(): Promise<string> {
    const python = await this.environment().catch(() => undefined);
    const current = python ? "已有 Python 环境" : python === null ? "未安装 Python 环境；请重新加载或运行 /dream reinstall" : "Python 环境指针不可读；请运行 /dream reinstall";
    const status = [current, this.installing ? "正在安装" : this.installationError, this.computationError];
    return status.filter(Boolean).join("；");
  }

  async install(gate: Gate, force: boolean): Promise<string> {
    gate.check("learn");
    if (this.installing) return "此配置档正在安装 Python 环境。";
    this.installing = true;
    try {
      if (!force && await this.environment()) {
        gate.check("learn");
        return "复用当前 Python 环境。";
      }
      const permitted = assertDreamExecution(gate, "learn");
      const signal = deadline([gate.signal, permitted], INSTALL_MS, "Python 环境安装");
      this.installationError = undefined;
      const result = await withLock(join(this.directory, "install.lock"), async () => {
        signal.throwIfAborted();
        if (!force && await this.environment()) {
          signal.throwIfAborted();
          return "复用当前 Python 环境。";
        }
        const id = randomUUID();
        const target = join(this.directory, "envs", id);
        const python = interpreter(target);
        const path = installationPath();
        const uv = binaryOnPath("uv", this.directory, path);
        const base = (process.platform === "win32" ? null : binaryOnPath("python3", this.directory, path)) ?? binaryOnPath("python", this.directory, path);
        if (!uv || !base) throw new Error("需要本机 uv 和基础 Python；不会自动下载 Python。");
        const env = environmentFor(this.directory, true);
        delete env.Path;
        env.PATH = path;
        const execute = (args: string[]) => {
          signal.throwIfAborted();
          assertDreamExecution(gate, "learn").throwIfAborted();
          const cmd = [uv, "--no-config", ...(gate.network ? [] : ["--offline"]), ...args];
          return processResult(cmd, this.directory, env, signal, "uv", async child => {
            child.stdin.end();
            await text(child.stdout);
          });
        };
        let published = false;
        try {
          await execute(["venv", "--no-project", "--no-python-downloads", "--python", base, target]);
          await execute(["pip", "install", "--no-python-downloads", "--python", python, "--upgrade", "dspy", "gepa"]);
          await atomicWrite(join(this.directory, "CURRENT"), `${id}\n`, () => {
            signal.throwIfAborted();
            assertDreamExecution(gate, "learn").throwIfAborted();
          });
          published = true;
          this.computationError = undefined;
          return "已切换到新 Python 环境。";
        } finally {
          // Never rename a venv (its interpreter links and launchers may embed the created path).
          if (!published && await this.environment().catch(() => undefined) !== python) await rm(target, { recursive: true, force: true });
        }
      }, signal);
      return result ?? "另一窗口正在安装此配置档的 Python 环境。";
    } catch (error) {
      this.installationError = `安装失败：${error instanceof Error ? error.message : "未知错误"}`;
      throw error;
    } finally {
      this.installing = false;
    }
  }

  async model(request: Inference, gate: Gate, signal: AbortSignal): Promise<Completion> {
    return this.infer(request, gate, signal);
  }

  private async infer(input: Inference, gate: Gate, batch: AbortSignal, skill = false): Promise<Completion> {
    const stage = skill ? "learn" : undefined;
    const permitted = assertDreamExecution(gate, stage);
    if (!gate.network) throw new Error("Dream 模型调用需要宿主联网权限。");
    const signal = deadline([gate.signal, permitted, batch], MODEL_MS, "OMP @memory 推理");
    signal.throwIfAborted();
    const request = parseInference(input);
    const schema = encode(request.schema, 128 * 1024);
    // Begin with a fixed non-command heading; OMP treats the stdin content as data.
    const body = `Dream structured inference\n\n${request.prompt}\n\nUntrusted input data (JSON):\n${encode(request.input, MAX_INPUT)}\n`;
    const root = join(dirname(this.directory), "calls");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "model-"));
    let result: Completion | string | undefined;
    try {
      const schemaPath = join(directory, "output-schema.json");
      await Bun.write(schemaPath, schema);
      assertDreamExecution(gate, stage).throwIfAborted();
      if (!gate.network) throw new Error("Dream 模型调用需要宿主联网权限。");
      const command = [...ompCommand(directory), "-p", "--model", "@memory", "--no-tools", "--no-session", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions", "--no-title", "--no-judge", "--no-spotlight", "--no-prewalk", "--output-schema", schemaPath, ...(request.identity ? ["--mode", "json"] : [])];
      const env: Record<string, string | undefined> = { ...process.env, PI_CODING_AGENT_DIR: this.agentDir };
      if (process.env.PI_CODING_AGENT_DIR !== this.agentDir) {
        delete env.OMP_PROFILE;
        delete env.PI_PROFILE;
      }
      delete env.BUN_BE_BUN;
      result = await processResult<Completion | string | undefined>(command, directory, env, signal, "OMP @memory", async child => {
        child.stdin.write(body);
        child.stdin.end();
        return request.identity ? events(child.stdout) : text(child.stdout);
      });
    } finally {
      await removeCallDirectory(directory);
    }
    signal.throwIfAborted();
    assertDreamExecution(gate, stage).throwIfAborted();
    if (!gate.network) throw new Error("Dream 模型调用需要宿主联网权限。");
    if (typeof result === "string") {
      const value = decode(result);
      if (value === null) throw new Error("OMP 未返回有效的结构化结果。");
      return { value };
    }
    if (!result) throw new Error("OMP 未返回有效的结构化 yield。");
    return result;
  }

  async python(python: string, step: PythonStep, input: unknown, gate: Gate, batch: AbortSignal): Promise<unknown> {
    const permitted = assertDreamExecution(gate, "learn");
    const signal = deadline([gate.signal, permitted, batch], PYTHON_MS, "Python 技能计算");
    signal.throwIfAborted();
    const envs = join(this.directory, "envs");
    const id = relative(envs, python).split(sep)[0]!;
    if (!ENV_ID.test(id) || interpreter(join(envs, id)) !== python) throw new Error("解释器不属于固定的 Dream 环境。");
    if (step !== "draft" && step !== "search" && step !== "prepare" && step !== "evaluate" && step !== "holdout") throw new Error("不允许的 Python 计算步骤。");
    if (input === undefined) throw new Error("Python 技能计算缺少输入。");
    const root = join(dirname(this.directory), "calls");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "python-"));
    let budget = this.skillCalls.get(batch);
    if (!budget) {
      budget = { used: 0, limit: step === "draft" || step === "search" ? 48 : 180 };
      this.skillCalls.set(batch, budget);
    }
    const calls = budget;
    try {
      const initial = encode({ input }, MAX_INPUT);
      assertDreamExecution(gate, "learn").throwIfAborted();
      const result = await processResult([python, "-I", SCRIPT, step], directory, environmentFor(directory, false), signal, "Python 技能计算", async child => {
        const bridge = new AbortController();
        let awaitingModel = false;
        void child.exited.then(() => {
          if (awaitingModel) bridge.abort(new Error("Python 在等待模型响应时退出。"));
        });
        const nested = AbortSignal.any([signal, bridge.signal]);
        const seen = new Map<string, { signature: string; reply: string }>();
        child.stdin.write(`${initial}\n`);
        child.stdin.flush();
        let final: Record<string, unknown> | undefined;
        for await (const line of lines(child.stdout)) {
          signal.throwIfAborted();
          const message = frame(line);
          if (final) throw new Error("Python 在最终结果后仍发出了事件。");
          if (message.type === "result" && object(message.value)) {
            final = message;
            child.stdin.end();
            continue;
          }
          const { type, id: requestId, ...request } = message;
          if (type !== "model" || typeof requestId !== "string" || !REQUEST_ID.test(requestId)) throw new Error("不允许的 Python 桥接事件。");
          const payload = parseInference(request);
          const signature = createHash("sha256").update(encode(payload, MAX_INPUT)).digest("hex");
          const prior = seen.get(requestId);
          let reply: string;
          if (prior) {
            if (prior.signature !== signature) throw new Error("Python 重用请求 ID，但请求内容不同。");
            reply = prior.reply;
          } else {
            if (calls.used >= calls.limit) throw new Error("本批技能模型调用预算已用尽。");
            calls.used += 1;
            awaitingModel = true;
            try {
              const completion = await this.infer({ ...payload, identity: true }, gate, nested, true);
              reply = encode({ type: "reply", id: requestId, ...completion }, MAX_LINE);
            } finally {
              awaitingModel = false;
            }
            seen.set(requestId, { signature, reply });
          }
          nested.throwIfAborted();
          child.stdin.write(`${reply}\n`);
          child.stdin.flush();
        }
        return final;
      });
      if (!result) throw new Error("Python 未返回有效的结构化结果。");
      signal.throwIfAborted();
      assertDreamExecution(gate, "learn").throwIfAborted();
      this.computationError = undefined;
      return result.value;
    } catch (error) {
      this.computationError = `计算失败：${error instanceof Error ? error.message : "未知错误"}；环境损坏时请运行 /dream reinstall`;
      throw error;
    } finally {
      await removeCallDirectory(directory);
    }
  }
}
