import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { ingestTurn, learningTurn, readTurns, redact } from "../extensions/dream/ingest.ts";
import { WEEK } from "../extensions/dream/contracts.ts";
import { latestReport, runWeekly } from "../extensions/dream/reports.ts";

type Message = Extract<SessionEntry, { type: "message" }>["message"];
type Answer = Extract<Message, { role: "assistant" }>;
type User = Extract<Message, { role: "user" }>;
type Block = Answer["content"][number];
const clock = Date.UTC(2026, 11, 20);
let directory: string;
const options = { sessionId: "session-a", learn: true, now: clock, check() { } };
const noUsage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dream-ingestion-"));
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function entry(id: string, parentId: string | null, message: Message, offset = 0): SessionEntry {
  return { type: "message", id, parentId, timestamp: new Date(clock + offset).toISOString(), message };
}

function user(id: string, parent: string | null, content: string, flags?: Partial<User>): SessionEntry {
  return entry(id, parent, { role: "user", content, timestamp: clock, ...flags });
}

function answer(id: string, parent: string, content: string | Block[], stopReason: Answer["stopReason"] = "stop") {
  return entry(id, parent, {
    role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    model: "synthetic", provider: "openai", api: "openai-completions", timestamp: clock, usage: noUsage, stopReason,
  });
}

function result(id: string, parent: string, toolCallId: string, toolName: string, text: string, details?: unknown, isError = false): SessionEntry {
  return entry(id, parent, { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError, timestamp: clock });
}

function call(id: string, name: string, args: Record<string, unknown>): Block {
  return { type: "toolCall", id, name, arguments: args };
}

function injection(id: string, parentId: string, customType: string, content: string, details?: unknown): SessionEntry {
  return { type: "custom_message", id, parentId, timestamp: new Date(clock).toISOString(), customType, content, details, display: false };
}

test("copies and repeated notifications cannot re-register an identical turn or capture a no-user continuation", async () => {
  const branch = [user("u", null, "Check the local service."), answer("a", "u", "The service was checked.")];
  const saved = await Promise.all([
    ingestTurn(directory, branch, options),
    ingestTurn(directory, [...branch, injection("j", "a", "dream-summary", "NO_JOURNAL")], { ...options, sessionId: "copy" }),
  ]);
  expect(saved.filter(Boolean)).toHaveLength(1);
  expect(await ingestTurn(directory, [...branch, answer("a2", "a", "Follow-up without a user.")], options)).toBeNull();
  const [turn] = await readTurns(directory);
  expect(turn?.userId).toBe("u");
  expect(turn?.assistantId).toBe("a");
  expect(turn?.evidence.map(e => [e.source, e.eventId])).toEqual([["user", "u"], ["assistant", "a"]]);
});

test("two independent writers cannot replace the winning durable receipt", async () => {
  const branch = [user("u", null, "Check the preview service."), answer("a", "u", "Service checked.")];
  const source = `
import { ingestTurn } from ${JSON.stringify(new URL("../extensions/dream/ingest.ts", import.meta.url).href)};
const { directory, branch, sessionId } = await new Response(Bun.stdin.stream()).json();
const result = await ingestTurn(directory, branch, { sessionId, learn: true, now: ${clock}, check() {} });
process.stdout.write(result?.sessionId ?? "duplicate");`;
  const run = async (sessionId: string) => {
    const process = Bun.spawn([Bun.argv[0]!, "-e", source], {
      stdin: new TextEncoder().encode(JSON.stringify({ directory, branch, sessionId })),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, out, error] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    expect(exit, error).toBe(0);
    return out;
  };
  const outcomes = await Promise.all([run("window-a"), run("window-b")]);
  expect(outcomes.filter(value => value === "duplicate")).toHaveLength(1);
  expect((await readTurns(directory)).map(turn => turn.sessionId)).toEqual(outcomes.filter(value => value !== "duplicate"));
});

test("a fork can add a new result, but copied raw events and repeated results do not create independent evidence", async () => {
  const root = [
    user("u", null, "Run the tests."),
    answer("call", "u", [call("c", "bash", { command: "bun test" })], "toolUse"),
    result("r", "call", "c", "bash", "1 pass\n0 fail\nSuite complete"),
    result("r-duplicate", "r", "c", "bash", "1 pass"),
  ];
  await ingestTurn(directory, [...root, answer("a", "r-duplicate", "Tests ran.")], options);
  await ingestTurn(directory, [...root, answer("fork", "r-duplicate", "A different summary.")], { ...options, sessionId: "copy" });
  const stored = await readTurns(directory);
  expect(stored.map(turn => turn.evidence.filter(e => e.source === "tool").map(e => e.eventId))).toEqual([["r"], ["r"]]);
  const observations = stored.flatMap(turn => turn.evidence.filter(e => e.source === "tool"));
  expect(new Set(observations.map(e => e.executionId)).size).toBe(1);
  expect(new Set(observations.map(e => e.id)).size).toBe(1);
  expect(observations[0]?.text).toBe("Observed bash exit code 0: 1 pass\n0 fail\nSuite complete");
  expect(new Set(stored.map(turn => turn.evidence[0]?.taskId)).size).toBe(1);
});

test("exclusive activation cutoffs suppress disabled material independently and fail closed on a different branch", async () => {
  const old = [user("off", null, "Not for replay."), answer("cutoff", "off", "Older answer.")];
  const next = [...old, user("m", "cutoff", "Compare the network check."), answer("ma", "m", "New memory.")];
  expect(await ingestTurn(directory, old, { ...options, memoryBoundary: "cutoff" })).toBeNull();
  expect(await ingestTurn(directory, next, { ...options, memoryBoundary: "old-fork-leaf" })).toBeNull();
  const stored = await ingestTurn(directory, next, { ...options, memoryBoundary: "cutoff", learnBoundary: "m" });
  expect(stored?.learn).toBe(false);
  expect(stored?.evidence.map(e => e.eventId)).toEqual(["m", "ma"]);
  expect(await ingestTurn(directory, next, options)).toBeNull();
  const later = [...next, user("u2", "ma", "Verify listener availability."), answer("a2", "u2", "New authorized material.")];
  const eligible = await ingestTurn(directory, later, { ...options, memoryBoundary: "cutoff", learnBoundary: "m" });
  expect(eligible?.learn).toBe(true);
  expect((await readTurns(directory)).find(t => t.userId === "m")?.learn).toBe(false);
});

test("tool loops and steers keep task identity; a correction follows a closed task without claiming a missing result failed", async () => {
  const branch = [
    user("u", null, "Diagnose the preview server."),
    answer("c", "u", [call("check", "bash", { command: "curl http://localhost:3333" })], "toolUse"),
    user("steer", "c", "Use port 3333.", { steering: true }),
    answer("a", "steer", "Partial work", "aborted"),
  ];
  const first = await ingestTurn(directory, branch, options);
  expect(first?.userId).toBe("u");
  expect(first?.incomplete).toBe(true);
  expect(first?.evidence.map(e => e.eventId)).toEqual(["u", "steer"]);
  const next = await ingestTurn(directory, [
    ...branch, user("u2", "a", "Correction: the server listens on port 4444."), answer("a2", "u2", "I will use 4444."),
  ], options);
  expect(next?.evidence[0]?.correction).toBe(true);
  expect(next?.evidence[0]?.taskId).toBe(first?.evidence[0]?.taskId);
  const unrelated = await ingestTurn(directory, [...branch, user("u3", "a", "Summarize the build options."), answer("a3", "u3", "Summary.")], options);
  expect(unrelated?.evidence[0]?.taskId).not.toBe(first?.evidence[0]?.taskId);
});

test("a business default remains evidence even next to a real Chinese collaboration preference", async () => {
  const turn = await ingestTurn(directory, [
    user("u", null, "仓库编号必须保留前导零；没传、传 null 或全空白都得抛 WMS-042，不能回落到默认仓。默认用中文回复。"),
    answer("a", "u", "已修复。"),
  ], options);
  const material = learningTurn(turn!)!.evidence.map(item => item.text).join("");
  expect(material).toContain("WMS-042");
  expect(material).toContain("默认仓");
  expect(material).not.toContain("中文回复");
  expect(turn!.evidence.filter(item => item.profileOnly).map(item => item.text)).toEqual(["默认用中文回复。"]);
});

test("a mixed request keeps technical evidence without leaking a standing preference or credential", async () => {
  const turn = await ingestTurn(directory, [
    user("u", null, "From now on, start code reviews with findings.\nInspect the listener address family."),
    answer("a", "u", "The preference will be applied."),
  ], options);
  expect(turn?.evidence.map(e => e.eventId)).toEqual(["u", "u"]);
  expect(turn?.evidence[1]?.profileOnly).toBe(true);
  expect(learningTurn(turn!)?.evidence.map(e => e.text)).toEqual(["Inspect the listener address family."]);
  const sensitive = await ingestTurn(directory, [
    user("s", null, "Check the listener.\nAccess key：DROP_ACCESS\nPrivate key = DROP_PRIVATE"),
    answer("a2", "s", "DROP_CONTEXT"),
  ], options);
  expect(sensitive?.learn).toBe(false);
  expect(JSON.stringify(await readTurns(directory))).not.toContain("DROP_");
});

test("weekly recovers the actual delivery from the inbox before feedback flush and only pairs matching successful test criteria", async () => {
  for (const [i, command] of ["bun test a", "bun test b", "bun test a", "bun test c"].entries()) {
    const branch = [
      user(`u${i}`, null, "Verify the preview tests."),
      answer(`c${i}`, `u${i}`, [call("test", "bash", { command })], "toolUse"),
      result(`r${i}`, `c${i}`, "test", "bash", "1 pass", { exitCode: 0 }),
      answer(`a${i}`, `r${i}`, "Done."),
    ];
    await ingestTurn(directory, branch, {
      ...options, learn: false, now: clock + i, ...(i >= 2 ? {
        delivery: { ids: ["project:listener"], context: { strategy: { hops: 1, version: "limited" }, hops: { "project:listener": 1 } } },
      } : {})
    });
  }
  await runWeekly(directory, clock + WEEK, options.check);
  const weekly = await latestReport(directory, true);
  expect(weekly).toContain("策略 limited");
  expect(weekly).toContain("已送达任务 2");
  expect(weekly).toContain("净 Token 收益估算 0（1 对：基线 6 − 实际 6");
});

test("ordinary task usage survives learning-off without capturing skill registration or inferred preferences as procedures", async () => {
  const start = [user("m", null, "Reply in English. Diagnose a timeout."), answer("ma", "m", "Checked.")];
  const first = await ingestTurn(directory, start, {
    ...options, learn: false,
    skillList: [{ name: "sample", pathKey: "key", descriptionSha256: "digest", inPrompt: true }]
  });
  expect(first?.meta).toEqual({ usage: { tokens: 3 } });
  expect(first?.evidence.find(item => item.profileOnly)?.text).toBe("Reply in English.");
  const feedback = await ingestTurn(directory, [...start, user("f", "ma", "Dream 召回 project:fact 有帮助"), answer("fa", "f", "OK")], options);
  expect(feedback?.evidence[0]?.taskId).toBe(first!.evidence[0]!.taskId);
});

test("excluded and sensitive inputs never reach the inbox; profile directives and private project context never reach learning", async () => {
  const branch = [
    user("synthetic", null, "DROP_SYNTHETIC", { synthetic: true }),
    injection("old", "synthetic", "memory", "DROP_MEMORY"),
    user("u", "old", "Inspect configuration.\n> DROP_QUOTED\n```env\nDROP_FENCED\n```\nAuthorization: Bearer DROP_AUTH\n<system-reminder>DROP_INJECTED</system-reminder>"),
    answer("a", "u", [{ type: "thinking", thinking: "DROP_THINKING" }, { type: "text", text: "Check the configured port." }]),
  ];
  const turn = await ingestTurn(directory, branch, options);
  expect(turn?.learn).toBe(false);
  expect(learningTurn(turn!)).toBeNull();
  expect(turn?.evidence[0]?.text).toBe("Inspect configuration.");
  const privateSource = [...branch, user("p", "a", "Project-private: keep the project-only procedure."), answer("pa", "p", "Acknowledged.")];
  expect(learningTurn((await ingestTurn(directory, privateSource, options))!)).toBeNull();
  const sensitive = [...branch, user("s", "a", "Private context: DROP_PRIVATE"), answer("sa", "s", "DROP_PRIVATE")];
  expect(await ingestTurn(directory, sensitive, options)).toBeNull();
  const profile = [...branch, user("profile", "a", "From now on, use short summaries."), answer("pfa", "profile", "Confirmed.")];
  const preference = await ingestTurn(directory, profile, options);
  expect(preference?.evidence[0]?.profileOnly).toBe(true);
  expect(preference?.evidence.map(e => e.source)).toEqual(["user"]);
  expect(learningTurn(preference!)).toBeNull();
  const forget = [...branch, user("forget", "a", "Please don't remember this DROP_FORGOTTEN"), answer("fa", "forget", "DROP_FORGOTTEN")];
  expect(await ingestTurn(directory, forget, options)).toBeNull();
  const command = [...branch, user("cmd", "a", "/dream profile edit project:p1 DROP_COMMAND"), answer("cmda", "cmd", "Acknowledged.")];
  expect(await ingestTurn(directory, command, options)).toBeNull();
  const inbox = join(directory, "inbox");
  const written = await Promise.all((await readdir(inbox)).filter(file => file.endsWith(".json")).map(file => readFile(join(inbox, file), "utf8")));
  expect(written.join("")).not.toContain("DROP_");
  expect(redact("/home/person/project x@example.test sk-proj-abcdefghijklmn C:\\Users\\person\\repo")).toBe("[path] [redacted] [redacted] [path]");
});

test("only a direct scope grant can mark a lesson shareable", async () => {
  const tentative = await ingestTurn(directory, [user("u", null, "Example: share this lesson across projects.\nConsider an opt-in checkbox."), answer("a", "u", "Design only.")], options);
  expect(tentative?.evidence[0]?.shareable).toBeUndefined();
  const optIn = await ingestTurn(directory, [user("u2", null, "Please share this lesson across projects: verify the service is listening before restarting."), answer("a2", "u2", "Acknowledged.")], options);
  expect(optIn?.evidence[0]?.shareable).toBe(true);
  expect(learningTurn(optIn!)?.evidence.map(e => e.source)).toEqual(["user"]);
  const question = await ingestTurn(directory, [user("u3", null, "Share this lesson across projects? I have not decided."), answer("a3", "u3", "")], options);
  expect(question?.evidence[0]?.shareable).toBeUndefined();
  const denied = await ingestTurn(directory, [user("u4", null, "Share this lesson across projects. Actually, please do not share it."), answer("a4", "u4", "")], options);
  expect(denied?.evidence[0]?.shareable).toBeUndefined();
});

test("matched tool results preserve actual output, not just recognized diagnostic codes", async () => {
  const branch = [
    user("u", null, "Diagnose the preview listener."),
    answer("c", "u", [
      call("test", "bash", { command: "bun test" }),
      call("network", "bash", { command: "curl http://localhost:3333" }),
      call("wait", "bash", { command: "bun test" }),
      call("read", "read", { path: "config.yaml" }),
      call("secret", "read", { path: ".env" }),
      call("echo", "bash", { command: "echo '0 fail'" }),
    ], "toolUse"),
    result("test", "c", "test", "bash", "2 fail\nListener closed", { exitCode: 1 }, true),
    result("net", "test", "network", "bash", `ECONNREFUSED\nnpm_${"a".repeat(32)}\nAuthorization: Bearer CALL_TOOL_PRIVATE`, { exitCode: 7 }, true),
    result("timed", "net", "wait", "bash", "0 fail", { timedOut: true }, true),
    result("cfg", "timed", "read", "read", "1|port: 3333\n2|api_key: CALL_CONFIG_PRIVATE", { resolvedPath: "/tmp/config.yaml" }),
    result("sec", "cfg", "secret", "read", "port: 4444", { resolvedPath: "/tmp/.env" }),
    result("echo", "sec", "echo", "bash", "0 fail"),
    result("unmatched", "echo", "invented", "bash", "12 pass"),
    answer("a", "unmatched", "The client failed to connect."),
  ];
  const stored = await ingestTurn(directory, branch, options);
  expect(stored?.incomplete).toBe(true);
  expect(stored?.evidence.filter(e => e.source === "tool" || e.source === "snapshot").map(e => [e.eventId, e.text])).toEqual([
    ["test", "Observed bash exit code 1: 2 fail\nListener closed"], ["net", "Observed bash exit code 7: ECONNREFUSED\n[redacted]\nAuthorization: [redacted]"],
    ["cfg", "Configuration snapshot: port=3333"], ["echo", "Observed bash exit code 0: 0 fail"],
  ]);
  expect(JSON.stringify(await readTurns(directory))).not.toContain("CALL_");
});

test("Git evidence survives both truncation boundaries; oversized, empty and private tools stay out", async () => {
  const revision = "71f6f00930093355b603f7e09972f4fd1c5d2c04";
  const output = `local ${revision}\n${".".repeat(1600)}DROP_MIDDLE${".".repeat(800)}\nremote ${revision}`;
  const turn = await ingestTurn(directory, [
    user("u", null, "Verify the remote branch."),
    answer("c", "u", [
      call("git", "bash", { command: "git ls-remote origin" }), call("limit", "eval", {}),
      call("over", "bash", { command: "git log" }), call("empty", "eval", {}),
      call("private", "grep", { path: "memory://root" }), call("hits", "grep", { path: "src" }),
    ], "toolUse"),
    result("git", "c", "git", "bash", output),
    result("limit", "git", "limit", "eval", "first".padEnd(31996, " ") + "last"),
    result("over", "limit", "over", "bash", "DROP_BIG".padEnd(32001, " ")),
    result("empty", "over", "empty", "eval", ""),
    result("private", "empty", "private", "grep", "DROP_MEMORY"),
    result("hits", "private", "hits", "grep", "listener: port changed"),
    answer("a", "hits", "Done."),
  ], options);
  expect(turn?.evidence.map(e => e.eventId)).toEqual(["u", "git", "limit", "hits", "a"]);
  const tools = learningTurn(turn!)!.evidence.filter(e => e.source === "tool");
  expect(tools[0]?.text).toContain(`local ${revision}`);
  expect(tools[0]?.text.endsWith(`remote ${revision}`)).toBeTrue();
  expect(tools[1]?.text).toContain("first");
  expect(tools[1]?.text.endsWith("last")).toBeTrue();
  expect(JSON.stringify(await readTurns(directory))).not.toContain("DROP_");
  expect(turn?.meta?.recallCost).toBeUndefined();
});

test("skill attribution records observed prompt/read events, not private contents or a guessed live version", async () => {
  const path = "/tmp/managed-skills/probe/SKILL.md";
  const body = "---\nname: probe\n---\nSKILL_BODY_PRIVATE\n";
  const branch = [
    user("u", null, "Check the listener."),
    injection("prompt", "u", "skill-prompt", "PROMPT_BODY_PRIVATE", { name: "probe", path }),
    answer("c", "prompt", [call("read", "read", { path: "skill://probe:raw" }), call("partial", "read", { path: "skill://probe:raw:1" })], "toolUse"),
    result("read", "c", "read", "read", body, { raw: true, fileSize: Buffer.byteLength(body), meta: { source: { type: "path", value: path } } }),
    result("partial", "read", "partial", "read", "---", { raw: true, fileSize: Buffer.byteLength(body), resolvedPath: path }),
    answer("a", "partial", "Check complete."),
  ];
  const stored = await ingestTurn(directory, branch, options);
  const pathKey = (stored?.meta?.skillReads as Array<{ pathKey: string }>)[0]?.pathKey;
  const sha = createHash("sha256").update(body).digest("hex");
  expect(stored?.meta?.skillReads).toEqual([
    { kind: "prompt", eventId: "prompt", name: "probe", pathKey },
    { kind: "read", eventId: "read", name: "probe", pathKey, contentSha256: sha },
    { kind: "read", eventId: "partial", name: "probe", pathKey },
  ]);
  expect(stored?.meta?.usage).toEqual({ tokens: 6 });
  expect(JSON.stringify(stored)).not.toMatch(/_PRIVATE|\/tmp\/|"version"/);
  expect(learningTurn(stored!)?.evidence.map(e => e.source)).toEqual(["user"]);
});

test("a terminal notification can have a trailing tool result but does not turn an unfinished request into success", async () => {
  const branch = [
    user("u", null, "Run tests."),
    answer("a", "u", [call("c", "bash", { command: "bun test" })], "toolUse"),
    result("r", "a", "c", "bash", "1 fail", { exitCode: 1 }, true),
  ];
  const stored = await ingestTurn(directory, branch, options);
  expect(stored?.incomplete).toBeTrue();
  expect(stored?.assistantId).toBe("a");
  expect(stored?.evidence[1]?.text).toBe("Observed bash exit code 1: 1 fail");
  expect(await ingestTurn(directory, [...branch, answer("later", "r", "No new user input.")], options)).toBeNull();
});

test("revocation immediately before publish leaves no receipt and a permitted retry preserves the material", async () => {
  const branch = [user("u", null, "Check the running service."), answer("a", "u", "Check complete.")];
  let checks = 0;
  await expect(ingestTurn(directory, branch, { ...options, check() { if (++checks === 3) throw new Error("permission revoked"); } })).rejects.toThrow("permission revoked");
  expect(await readTurns(directory)).toEqual([]);
  expect(await ingestTurn(directory, branch, options)).not.toBeNull();
  expect((await readTurns(directory))[0]?.evidence[0]?.text).toBe("Check the running service.");
});
