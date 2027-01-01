import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { linkSync } from "node:fs";
import { access, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { join, posix } from "node:path";
import type { Evidence, Turn } from "./contracts.ts";
import type { RecallDelivery } from "./reports.ts";
import { collaborationChoice, preferenceDirective } from "./profile.ts";

type Message = Extract<SessionEntry, { type: "message" }>["message"];
type Assistant = Extract<Message, { role: "assistant" }>;
type ToolResult = Extract<Message, { role: "toolResult" }>;
type UserInput = { text: string; steering: boolean };
type Call = { executionId: string; name: string; args: Record<string, unknown> };

interface IngestOptions {
  sessionId: string;
  learn: boolean;
  memoryBoundary?: string;
  learnBoundary?: string;
  skillList?: { name: string; pathKey: string; descriptionSha256: string; inPrompt: boolean }[];
  delivery?: { ids: string[]; context: RecallDelivery };
  now: number;
  check: () => void;
}

interface SkillRead {
  eventId: string;
  kind: "read" | "prompt";
  pathKey: string;
  name?: string;
  contentSha256?: string;
}

const REDACTED = "[redacted]";
const MAX_TEXT = 1200;
const OMP_TOOL_RESULT_LIMIT = 32_000;
const INBOX_FILE = /^[a-f0-9]{64}\.json$/;
const NO_MEMORY = /\b(?:do not|don['’]t|never)\s+(?:remember|memorize|learn from)\b|\b(?:do not|don['’]t|never)\s+(?:store|retain|record|save)\s+(?:any of\s+)?(?:this|that|these|it|my|the following|the (?:conversation|details|credentials))\b|\boff the record\b|(?:不要|别|不得|请勿)(?:记录|记住|记忆|记|学习|保存|保留)(?:这|此|以下|我的)/iu;
const SENSITIVE_CONTEXT = /\b(?:confidential|private context|internal[- ]only|for my eyes only)\b|(?:私密|保密|机密)/iu;
const PRIVATE = /\b(?:project[- ]private|for this project only|not for (?:training|sharing)|do not (?:train|share))\b|仅限(?:本项目|当前项目)|(?:不得共享|不要共享)/iu;
const PERSONAL = /\b(?:medical record|date of birth|social security|patient id|health diagnosis|passport number|bank account|private address|credit card)\b|身份证(?:号|号码)|病例|病历|诊断结果|家庭住址|银行卡号/iu;
const CORRECTION = /^(?:actually\b|(?:no|correction|wrong)[,:.!]|(?:please )?correct(?:ion)?\b|that (?:is|was) (?:wrong|incorrect)\b|(?:the )?(?:previous|prior) (?:answer|conclusion|result) (?:was|is) (?:wrong|incorrect)\b|更正|纠正|不对|实际(?:上|是)|刚才[的说].*错|确认为)/iu;
const CONTINUATION = /^(?:and\b|also\b|now (?:test|fix|retry|verify|run|repeat)\b|(?:please )?(?:continue|retry|try again|follow[- ]up)\b|(?:yes|confirmed|that worked|that failed|it works|it failed|still fails)\b|(?:上次|刚才|前面|上述|继续|接着|再试|补充|确认|已验证|成功了|仍然失败))/iu;
const PROFILE = /\b(?:from now on|going forward|in future|for future|as a (?:standing )?rule|default to|by default|i (?:always )?prefer|i no longer want|my (?:preference|default)|always (?:use|write|respond|answer|report|show|start|list|prefer|keep)|never (?:use|write|respond|answer|report|show|start|list|keep)|stop (?:applying|using|remembering) my)\b|以后|今后|往后|一律|默认(?:中文|英文|日文|简短|简洁|详细)|长期|每次|始终|我的偏好|我的习惯|不要再|不再|(?:撤回|忘掉).*偏好/iu;
const EXPLICIT_SHARE = /^(?:(?:please\s+)?(?:allow|authorize|share|publish|save|remember)\s+(?:(?:this|the (?:following|stated))\s+)?(?:lesson|method|workflow|procedure|checklist)\b[^.!?;\n]{0,120}\b(?:across projects|cross[- ]project|as a global (?:lesson|workflow|method))\b|(?:请|我允许|同意|明确允许)?(?:把|将)?(?:这条|此|以下)?(?:经验|方法|流程|做法|检查步骤)[^。！？；\n]{0,80}(?:跨项目(?:使用|共享)|共享到所有项目|作为全局经验))/iu;
const DENY_SHARE = /[?？]|\b(?:never|do not|don't|not allowed|not across|not for sharing)\b|(?:不能|不许|不得|不要|禁止|不允许)/iu;

export function redact(text: string): string {
  return text
    .replace(/\x1b\[[\d;]*[a-z]|[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/gi, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/<(?:SECRET|SEC)(?:\s[^>]*|\/)?>(?:[^<]*<\/(?:SECRET|SEC)>)?|\$\$SEC\d+\$\$/gi, REDACTED)
    .replace(/\b(authorization|proxy-authorization|set-cookie|cookie)["']?\s*[:=][^\r\n]*/gi, `$1: ${REDACTED}`)
    .replace(/\b(?:bearer|basic)\s+[a-z0-9+/_.=-]+/gi, REDACTED)
    .replace(/\b[\w.-]*(?:(?:api|access|private)[_ \t-]*key|secret|password|passwd|token|credentials?)["']?\s*[:=：]\s*(?:"(?:\\.|[^"\\\r\n])*(?:"|$)|'(?:\\.|[^'\\\r\n])*(?:'|$)|[^\s,;}]+)/gi, REDACTED)
    .replace(/\b(?:sk-(?:proj-)?[\w-]{12,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, REDACTED)
    .replace(/\b[\w.+-]+:[^\s/@]+@(?=[\w.-]+)/g, REDACTED)
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, REDACTED)
    .replace(/\b(?:\d{3}-\d{2}-\d{4}|(?:\d[ -]?){12,18}\d)\b/g, REDACTED)
    .replace(/[^\r\n]+/g, line => PERSONAL.test(line) ? REDACTED : line)
    .replace(/(["'`])(?:[A-Za-z]:[\\/]|\\\\|~?\/(?!\/))[^"'`\r\n]*\1/g, "$1[path]$1")
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|(?<![\w:/])[~]?\/(?!\/)(?=[\w.~-]+\/|home\b|Users\b|tmp\b|etc\b|var\b|root\b|opt\b|mnt\b))[^\s"'`;,<>)]*/gu, "[path]");
}

function digest(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function eventKey(entry: SessionEntry): string {
  // OMP keeps entry IDs and timestamps when it copies a branch. The timestamp scopes its short IDs.
  return digest([entry.id, entry.timestamp, entry.type]);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    const part = object(block);
    return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
  }).join("\n");
}

function authoredProse(text: string): string {
  return text.normalize("NFKC")
    .replace(/^[\t ]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^[\t ]*\1[\t ]*$|(?![\s\S]))/gm, "")
    .replace(/<(system-reminder|system-notice|untrusted_text|private|attachment|file|tool_result|dream-memory|memory-context|omp:[\w-]+)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^(?:[>“「『"']|(?:example|for example|quote|copied|pasted)\s*:|(?:例如|比如|示例|引用)\s*[:：])/iu.test(line))
    .join("\n");
}

function safeProse(text: string): string {
  return redact(authoredProse(text))
    .split("\n")
    .map(line => {
      const marker = line.indexOf(REDACTED);
      if (marker === -1) return line;
      // Retain only complete preceding sentences, never the remainder of a credential-bearing line.
      return line.slice(0, marker).match(/^.*(?:[。！？]|[.!?](?=\s))/u)?.[0] ?? "";
    })
    .filter(line => line && !PERSONAL.test(line) && !/^(?:\{|\[|<|[\w.-]+=[^ ]|(?:\+\+\+|---|@@)\s)/.test(line))
    .join("\n").slice(0, MAX_TEXT).trim();
}

function userOf(entry: SessionEntry): UserInput | undefined {
  if (entry.type === "message" && entry.message.role === "user") {
    const message = entry.message;
    if (message.synthetic || message.attribution === "agent" || message.parentIrc || message.liveSteered) return;
    return { text: messageText(message.content), steering: message.steering === true };
  }
  if (entry.type === "custom_message" && entry.customType === "skill-prompt" && entry.attribution === "user" && !entry.excludeFromContext) {
    const details = object(entry.details);
    // The custom message body is SKILL.md, not the user's request. Only use the separately authored args.
    return { text: typeof details?.args === "string" ? details.args : "", steering: details?.steering === true };
  }
}

function assistantOf(entry: SessionEntry): Assistant | undefined {
  return entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
}

function boundaryIndex(branch: readonly SessionEntry[], boundary: string | undefined): number {
  if (boundary === undefined) return -1;
  const index = branch.findIndex(entry => entry.id === boundary);
  return index < 0 ? branch.length : index;
}

function openingInput(branch: readonly SessionEntry[], tail: number): number {
  let opening = -1;
  for (let i = tail - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "reset_boundary") break;
    const user = userOf(entry);
    if (!user) continue;
    opening = i;
    if (!user.steering) break;
  }
  return opening;
}

function taskRoot(branch: readonly SessionEntry[], initial: number, boundary: number): SessionEntry {
  let root = branch[initial]!;
  for (let i = initial; i > boundary;) {
    const text = authoredProse(userOf(root)!.text);
    if (!CORRECTION.test(text) && !CONTINUATION.test(text) && !/^(?:Dream recall|Dream 召回|Dream known error|Dream 已知错误)\s/i.test(text)) break;
    let older: SessionEntry | undefined;
    while (--i > boundary) {
      const entry = branch[i]!;
      if (entry.type === "reset_boundary") return root;
      const user = userOf(entry);
      if (!user || user.steering) continue;
      if (!NO_MEMORY.test(authoredProse(user.text))) older = entry;
      break;
    }
    if (!older) break;
    root = older;
  }
  return root;
}

function makeEvidence(entry: SessionEntry, taskId: string, now: number, source: Evidence["source"], text: string): Evidence {
  const time = Date.parse(entry.timestamp);
  return { id: `e-${eventKey(entry)}`, source, taskId, eventId: entry.id, time: Number.isFinite(time) ? time : now, text };
}

export function skillPathKey(path: string): string {
  const portable = path.replaceAll("\\", "/");
  const normalized = posix.normalize(portable);
  return digest(/^(?:[A-Za-z]:\/|\/\/)/.test(portable) || process.platform === "win32" ? normalized.toLowerCase() : normalized);
}

function readPath(details: Record<string, unknown> | undefined): string | undefined {
  const source = object(object(details?.meta)?.source);
  const path = details?.resolvedPath ?? (source?.type === "path" ? source.value : undefined);
  return typeof path === "string" && /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path) ? path : undefined;
}

function skillPrompt(entry: SessionEntry): SkillRead | undefined {
  if (entry.type !== "custom_message" || entry.customType !== "skill-prompt" || entry.excludeFromContext) return;
  const details = object(entry.details);
  if (typeof details?.path !== "string" || typeof details.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(details.name)) return;
  return { kind: "prompt", eventId: entry.id, name: details.name, pathKey: skillPathKey(details.path) };
}

function skillRead(entry: SessionEntry, result: ToolResult, call: Call): SkillRead | undefined {
  if (result.toolName !== "read" || result.isError) return;
  const details = object(result.details);
  const path = readPath(details);
  if (!path || !/(?:^|[\\/])(?:managed-skills|skills)[\\/]|[\\/]SKILL\.md$/i.test(path)) return;
  const witness: SkillRead = { kind: "read", eventId: entry.id, pathKey: skillPathKey(path) };
  const named = path.match(/[\\/]managed-skills[\\/]([a-z0-9][a-z0-9-]{0,63})[\\/]/i)?.[1] ??
    path.match(/[\\/]([a-z0-9][a-z0-9-]{0,63})[\\/]SKILL\.md$/i)?.[1];
  if (named) witness.name = named;
  const meta = object(details?.meta);
  const body = result.content.length === 1 && result.content[0]?.type === "text" ? result.content[0].text : undefined;
  if (typeof call.args.path === "string" && call.args.path.endsWith(":raw") &&
    details?.raw === true && !details.suffixResolution && !details.summary && !details.truncation &&
    !meta?.truncation && !meta?.artifact && !meta?.limits && body !== undefined &&
    Buffer.byteLength(body) === details.fileSize) {
    witness.contentSha256 = createHash("sha256").update(body).digest("hex");
  }
  return witness;
}

const INCOMPLETE_TEXT = /^\s*(?:\[(?:aborted|cancelled|canceled|timed out|timeout|missing exit status|output incomplete)|operation (?:aborted|cancelled|canceled)|tool execution (?:aborted|denied|cancelled)|(?:permission|approval|user) (?:denied|rejected)|not approved)/im;
const PRIVATE_PATH = /(?:^|[\\/])(?:\.[^\\/]+|skills|managed-skills|SKILL\.md|secrets?|private|dreams|memories|sessions|credentials?)(?:[\\/]|$)|\.(?:pem|key|pfx|p12)$/i;
const TEST_COMMAND = /^(?:(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+test\b|pytest\b|cargo\s+test\b|go\s+test\b)/i;

// Match OMP memory's head/tail split without cutting a UTF-16 surrogate pair.
export function truncateToolText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = text.length - (limit - head);
  const start = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, "");
  const end = text.slice(tail).replace(/^[\uDC00-\uDFFF]/, "");
  return `${start}\n\n...[truncated]...\n\n${end}`;
}

function observeResult(result: ToolResult, call: Call, body: string, redactMemorySecrets: (text: string) => string): { source: "tool" | "snapshot"; text: string } | undefined {
  function toolExcerpt(source: "tool" | "snapshot", label: string) {
    if (SENSITIVE_CONTEXT.test(body) || NO_MEMORY.test(body) || body.includes("\0")) return;
    const clean = redact(redactMemorySecrets(body)).replaceAll("[REDACTED]", REDACTED).trim();
    if (!clean) return;
    return { source, text: truncateToolText(`${label}: ${clean}`, MAX_TEXT) };
  }
  const details = object(result.details);
  if (body.length > OMP_TOOL_RESULT_LIMIT || details?.backgroundJobs || !body.trim()) return;
  const name = result.toolName;
  if (name === "read") {
    const path = readPath(details);
    if (!path || result.isError || details?.summary || details?.truncation || details?.isDirectory ||
      PRIVATE_PATH.test(path) || object(object(details?.meta)?.source)?.type === "internal") return;
    if (!/\.(?:jsonc?|ya?ml|toml|ini|conf)$/i.test(path)) {
      // Don't turn source files or skill bodies into execution evidence.
      if (!/\.(?:log|txt|md)$/i.test(path)) return;
      return toolExcerpt("snapshot", "Read");
    }
    const fields = body.matchAll(/^\s*(?:\d+[:-]\S*?\||\d+[|:])?\s*["']?(version|(?:listen|server)[_-]?port|port|(?:listen|bind)[_-]?address|ipv6|address[_-]?family)["']?\s*[:=]\s*["']?(\d{1,5}(?:\.\d{1,5}){0,3}|::1|::|localhost|IPv[46]|true|false)["']?\s*[,;]?\s*$/gim);
    const observations = [...new Set(Array.from(fields, match => `${match[1]}=${match[2]}`))].slice(0, 8);
    return observations.length ? { source: "snapshot", text: `Configuration snapshot: ${observations.join(", ")}` } : undefined;
  }
  if (name === "grep") {
    const path = typeof call.args.path === "string" ? call.args.path : "";
    if (result.isError || path.includes("://") || path.split(";").some(p => PRIVATE_PATH.test(p))) return;
    return toolExcerpt("snapshot", "Grep");
  }
  if (name !== "bash" && name !== "eval" && name !== "test") return;
  const code = details?.exitCode;
  const state = Number.isSafeInteger(code) ? `exit code ${code}` : result.isError ? "error" : name === "bash" ? "exit code 0" : "result";
  return toolExcerpt("tool", `Observed ${name} ${state}`);
}

function turnReceipt(directory: string, user: SessionEntry, assistant: SessionEntry): string {
  return join(directory, `${digest([eventKey(user), eventKey(assistant)])}.json`);
}

function absent(error: unknown): false {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return false;
}

function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, absent);
}

async function append(inbox: string, receipt: string, turn: Turn, check: () => void): Promise<boolean> {
  // Immutable receipts make compare-and-publish one filesystem operation, even across windows.
  const pending = join(inbox, ".pending");
  check();
  await mkdir(pending, { recursive: true });
  const temp = join(pending, randomUUID());
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(turn));
      await file.sync();
    } finally {
      await file.close();
    }
    check();
    try {
      linkSync(temp, receipt);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  } finally {
    await unlink(temp);
  }
}

export function turnEndEntries(branch: readonly SessionEntry[]) {
  for (let tail = branch.length - 1; tail >= 0; tail--) {
    const assistant = branch[tail]!;
    const answer = assistantOf(assistant);
    if (answer) {
      const start = openingInput(branch, tail);
      return start < 0 ? null : { start, tail, user: branch[start]!, assistant, answer };
    }
    if (userOf(assistant) || assistant.type === "reset_boundary") break;
  }
  return null;
}

// Adaptation of OpenClaw v2026.12.20 memory-core/src/session-ingestion.ts source gating,
// incremental selection and stable source deduplication. OMP consumes branch entries rather than file offsets.
export async function ingestTurn(directory: string, branch: readonly SessionEntry[], opts: IngestOptions): Promise<Turn | null> {
  opts.check();
  const end = turnEndEntries(branch);
  if (!end) return null;
  const { start, tail, user, assistant, answer } = end;
  const boundary = boundaryIndex(branch, opts.memoryBoundary);
  if (start <= boundary) return null;
  const inbox = join(directory, "inbox");
  const receipt = turnReceipt(inbox, user, assistant);
  if (await exists(receipt)) return null;
  for (let i = start + 1; i < tail; i++) {
    const entry = branch[i]!;
    if (assistantOf(entry) && await exists(turnReceipt(inbox, user, entry))) return null;
  }

  const learnBoundary = opts.learn ? boundaryIndex(branch, opts.learnBoundary) : branch.length;
  let learn = start > learnBoundary;
  let contextualAnswer = true;
  for (let i = start; i < tail; i++) {
    const input = userOf(branch[i]!);
    if (!input) continue;
    const text = authoredProse(input.text);
    if (NO_MEMORY.test(text) || SENSITIVE_CONTEXT.test(text) || /^\/dream(?:\s|$)/i.test(text)) return null;
    if (PRIVATE.test(text) || PERSONAL.test(text) || redact(text).includes(REDACTED)) {
      contextualAnswer = false;
      learn = false;
    }
  }

  // Workers share the text helpers, but only the host can resolve OMP modules.
  const { redactMemorySecrets } = await import("@oh-my-pi/pi-coding-agent/memory-backend/redact");
  const taskId = `t-${eventKey(taskRoot(branch, start, boundary))}`;
  const turn: Turn = {
    id: `turn-${digest([opts.sessionId, user.id, user.timestamp, assistant.id, assistant.timestamp])}`,
    sessionId: opts.sessionId,
    userId: user.id,
    assistantId: assistant.id,
    time: opts.now,
    learn,
    evidence: [],
  };
  const calls = new Map<string, Call>();
  const outcomes = new Set<string>();
  const skillReads: SkillRead[] = [];
  let tokens = 0;
  let measured = true;
  const models = new Set<string>();
  const checks = new Set<string>();
  for (let i = start; i < branch.length; i++) {
    const entry = branch[i]!;
    const input = userOf(entry);
    if (input) {
      const text = safeProse(input.text);
      if (text) {
        const parts = text.split(/(?<=[。！？；])|(?<=[.!?;])\s+|\n+/u).filter(Boolean);
        const profile: string[] = [], technical: string[] = [];
        for (const part of parts) {
          if ((PROFILE.test(part) || preferenceDirective(part) || collaborationChoice(part)) && !EXPLICIT_SHARE.test(part.trim())) profile.push(part);
          else technical.push(part);
        }
        const mixed = profile.length > 0 && technical.length > 0;
        const evidence = makeEvidence(entry, taskId, opts.now, "user", mixed ? technical.join("\n") : text);
        if (CORRECTION.test(evidence.text)) evidence.correction = true;
        if (profile.length && !mixed) evidence.profileOnly = true;
        if (!evidence.profileOnly && contextualAnswer && EXPLICIT_SHARE.test(text) && !DENY_SHARE.test(text)) evidence.shareable = true;
        turn.evidence.push(evidence);
        if (mixed) {
          // Both fragments retain one source event and task; the profile is never a second independent observation.
          const preference = makeEvidence(entry, taskId, opts.now, "user", profile.join("\n"));
          preference.id = `e-${digest([eventKey(entry), "profile"])}`;
          preference.profileOnly = true;
          turn.evidence.push(preference);
        }
      }
    }
    if (learn) {
      const prompt = skillPrompt(entry);
      if (prompt) skillReads.push(prompt);
    }
    const step = assistantOf(entry);
    if (step) {
      for (const part of step.content) {
        if (part.type !== "toolCall") continue;
        calls.set(part.id, { name: part.name, args: part.arguments, executionId: `x-${digest([eventKey(entry), part.id])}` });
      }
      if (Number.isSafeInteger(step.usage?.totalTokens) && step.usage.totalTokens >= 0 && step.provider && step.model) {
        tokens += step.usage.totalTokens;
        models.add(`${step.provider}/${step.model}`);
      } else measured = false;
      // Only the final visible answer is contextual evidence. No thinking, interim claims or errors.
      if (i === tail && contextualAnswer && step.stopReason === "stop" && !turn.evidence.some(source => source.profileOnly)) {
        const text = safeProse(messageText(step.content));
        if (text) turn.evidence.push(makeEvidence(entry, taskId, opts.now, "assistant", text));
      }
    }
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const result = entry.message;
    const call = calls.get(result.toolCallId);
    if (!call || call.name !== result.toolName || outcomes.has(call.executionId) || result.prunedAt || result.compactedAt ||
      result.collapsedAt || result.collapsedStub || result.useless || result.noop) continue;
    const body = messageText(result.content);
    const details = object(result.details);
    if (INCOMPLETE_TEXT.test(body) || details?.timedOut || details?.outputIncomplete || details?.cancelled || details?.aborted) continue;
    outcomes.add(call.executionId);
    if (learn) {
      const read = skillRead(entry, result, call);
      if (read) skillReads.push(read);
    }
    const observed = observeResult(result, call, body, redactMemorySecrets);
    if (result.toolName === "bash" && !result.isError && !details?.backgroundJobs && (details?.exitCode ?? 0) === 0 &&
      typeof call.args.command === "string" && TEST_COMMAND.test(call.args.command.trim())) {
      checks.add(digest(call.args.command.trim()));
    }
    if (observed) turn.evidence.push({ ...makeEvidence(entry, taskId, opts.now, observed.source, observed.text), executionId: call.executionId });
  }
  if (answer.stopReason !== "stop" || [...calls.values()].some(call => !outcomes.has(call.executionId))) turn.incomplete = true;
  const requests = turn.evidence.filter(source => source.source === "user" && !source.profileOnly);
  const comparable = measured && !turn.incomplete && contextualAnswer && models.size === 1 && checks.size && requests.length;
  if (measured || opts.delivery || (learn && (skillReads.length || opts.skillList?.length))) turn.meta = {
    ...(opts.delivery ? { delivery: opts.delivery } : {}),
    ...(comparable ? {
      recallCost: {
        model: [...models][0], taskClass: digest(requests.map(item => item.text)),
        acceptance: digest([...checks].sort())
      }
    } : {}),
    ...(learn && skillReads.length ? { skillReads } : {}),
    ...(learn && opts.skillList?.length ? { skillList: opts.skillList } : {}),
    ...(measured ? { usage: { tokens } } : {}),
  };
  if (!turn.evidence.some(evidence => evidence.source !== "assistant") && !skillReads.length) return null;
  return await append(inbox, receipt, turn, opts.check) ? turn : null;
}

export async function readTurns(directory: string): Promise<Turn[]> {
  const inbox = join(directory, "inbox");
  const files = await readdir(inbox, { withFileTypes: true }).catch(error => {
    absent(error);
    return [];
  });
  const turns: Turn[] = [];
  const paths = files.filter(entry => entry.isFile() && INBOX_FILE.test(entry.name));
  for (let i = 0; i < paths.length; i += 32) {
    turns.push(...await Promise.all(paths.slice(i, i + 32).map(async entry => {
      const turn = JSON.parse(await readFile(join(inbox, entry.name), "utf8")) as Turn;
      if (!turn || !Array.isArray(turn.evidence) || typeof turn.id !== "string" || !Number.isFinite(turn.time)) throw new Error("Invalid Dream inbox receipt");
      return turn;
    })));
  }
  return turns.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

export function learningTurn(turn: Turn): Turn | null {
  if (!turn.learn) return null;
  const evidence = turn.evidence.filter(source =>
    !source.profileOnly && !source.revoked && (source.source === "user" || source.source === "tool" || source.source === "snapshot") &&
    !PRIVATE.test(source.text) && !PERSONAL.test(source.text) && !source.text.includes(REDACTED) && !source.text.includes("[path]"));
  return evidence.length ? { ...turn, evidence } : null;
}
