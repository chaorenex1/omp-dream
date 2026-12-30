import { createHash, randomUUID } from "node:crypto";
import { link, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { WEEK, type Snapshot, type Stage, type Turn } from "./contracts.ts";
import { atomicWrite, readJson, syncDirectory, withLock } from "./disk.ts";
import { readTurns, redact } from "./ingest.ts";
import { commitSnapshot, readSnapshot, readStatus } from "./memory.ts";

const SCOPED_ID = /^(?:project|global):[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const STAGES: Stage[] = ["profile", "light", "deep", "learn", "review", "weekly"];
const checkNothing = () => {};
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const numeric = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown): string | undefined => typeof value === "string" && VERSION_ID.test(value) ? value : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" ? redact(value).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 400) : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.flatMap(item => text(item) ?? []) : [];
const stagesOf = (value: unknown): Stage[] => Array.isArray(value) ? value.filter((stage): stage is Stage => STAGES.includes(stage)) : [];
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const journals = (directory: string) => join(directory, "journals");
const digest = (key: unknown) => createHash("sha256").update(JSON.stringify(key)).digest("hex");
const receipt = (directory: string, group: string, key: unknown) => join(journals(directory), group, `${digest(key)}.json`);

async function saveOnce(path: string, value: unknown, check: () => void): Promise<void> {
  const directory = dirname(path);
  const pending = join(directory, `.receipt-${randomUUID()}`);
  try {
    await atomicWrite(pending, `${JSON.stringify(value)}\n`, check);
    check();
    // Publish a complete, fsynced receipt without replacing a previously acknowledged one.
    await link(pending, path);
    await syncDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await rm(pending, { force: true });
  }
}

async function receipts<T>(directory: string): Promise<T[]> {
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (!missing(error)) throw error;
    return [];
  });
  const result: T[] = [];
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9]{64}\.json$/.test(file.name)) continue;
    const value = await readJson<T>(join(directory, file.name));
    if (value !== null) result.push(value);
  }
  return result;
}

interface Change { id: string; kind: string; status: string; evidence: string[]; title?: string }
interface Journal {
  runId: string;
  time: number;
  before?: string | undefined;
  after?: string | undefined;
  stages: Stage[];
  completed: Stage[];
  tokens?: number | undefined;
  models?: string[];
  errors: string[];
  changes: Change[];
  selection: string[];
  summary?: string | undefined;
  recovered?: boolean;
}

function changesOf(value: unknown): Change[] {
  return Array.isArray(value) ? value.flatMap(item => {
    const row = object(item);
    const entryId = id(row?.id);
    if (!row || !entryId) return [];
    if (row.kind === "profile") return [{ id: entryId, kind: "profile", status: text(row.status) ?? "", evidence: [] }];
    const title = text(row.title);
    return [{ id: entryId, kind: text(row.kind) ?? "", status: text(row.status) ?? "", evidence: strings(row.evidence), ...(title ? { title } : {}) }];
  }) : [];
}

function selectionOf(value: unknown): string[] {
  const row = object(value);
  return row ? Object.entries(row).flatMap(([key, detail]) => {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(key)) return [];
    if (numeric(detail)) return [`${key} ${detail}`];
    if (!Array.isArray(detail)) return [];
    const items = detail.flatMap(item => {
      const fields = object(item);
      if (!fields) return text(item) ?? [];
      return [fields.id ?? fields.candidateKey ?? fields.turnId, fields.action, fields.reason].flatMap(field => text(field) ?? []).join(" · ") || [];
    });
    return items.length ? [`${key}：${items.join("；")}`] : [];
  }) : [];
}

export async function writeJournal(directory: string, runId: string, report: unknown, check = checkNothing): Promise<void> {
  check();
  const row = object(report);
  if (!id(runId) || !row) throw new Error("无效的 Dream 日记。");
  const path = receipt(directory, "runs", runId);
  if (await readJson<Journal>(path)) return;
  const journal: Journal = {
    runId, time: numeric(row.time) ? row.time : Date.now(), before: id(row.before), after: id(row.after),
    stages: stagesOf(row.stages), completed: stagesOf(row.completed), tokens: numeric(row.tokens) ? row.tokens : undefined,
    models: strings(row.models),
    errors: strings(row.errors), changes: changesOf(row.changes), selection: selectionOf(row.selection), summary: text(row.summary),
  };
  await saveOnce(path, journal, check);
}

interface CommitState extends Omit<Snapshot, "entries"> { writtenAt: number; rollbackFrom?: string }

async function recover(directory: string, version: string, check: () => void): Promise<void> {
  const marker = join(journals(directory), "recovered.json");
  const frontier = await readJson<string>(marker);
  if (frontier === version) return;
  const pending = [version];
  const seen = new Set<string>();
  const known = new Set<string>();
  const lost = new Map<string, CommitState[]>();
  while (pending.length) {
    const key = pending.pop()!;
    if (seen.has(key) || key === frontier) continue;
    seen.add(key);
    if (!id(key)) throw new Error("Dream 日记恢复遇到无效版本标识。");
    const state = await readJson<CommitState>(join(directory, "versions", key, "state.json"));
    if (!state || state.version !== key || !numeric(state.writtenAt)) throw new Error("Dream 日记恢复无法核对已提交的版本。");
    if (state.previous) pending.push(state.previous);
    if (state.rollbackFrom) pending.push(state.rollbackFrom);
    // An undo snapshot carries the restored metadata, not another acknowledgement.
    const runId = id(state.runId);
    if (state.rollbackFrom || !runId || !state.stage || !STAGES.includes(state.stage) || state.stage === "weekly" || known.has(runId)) continue;
    const earlier = lost.get(runId);
    if (earlier) {
      earlier.push(state);
    } else if (await readJson<Journal>(receipt(directory, "runs", runId))) {
      known.add(runId);
    } else {
      lost.set(runId, [state]);
    }
  }
  for (const [runId, states] of lost) {
    const ordered = states.reverse();
    const last = ordered.at(-1)!;
    const completed = [...new Set(ordered.map(state => state.stage!))];
    let tokens = 0;
    let measured = true;
    const changes = new Map<string, Change>();
    const selection: string[] = [];
    const models = new Set<string>();
    for (const state of ordered) {
      const details = object(state.meta.journalStage);
      if (details?.runId === runId && details.stage === state.stage) {
        for (const change of changesOf(details.changes)) changes.set(change.id, change);
        selection.push(...selectionOf(details.selection));
        for (const model of strings(details.models)) models.add(model);
        if (numeric(details.tokens)) tokens += details.tokens;
        else measured = false;
      } else {
        measured = false;
      }
    }
    await saveOnce(receipt(directory, "runs", runId), {
      runId, time: last.writtenAt, before: ordered[0]!.previous ?? undefined, after: last.version ?? undefined,
      stages: completed, completed, models: [...models], tokens: measured ? tokens : undefined, errors: [], changes: [...changes.values()], selection, recovered: true,
    } satisfies Journal, check);
  }
  await atomicWrite(marker, `${JSON.stringify(version)}\n`, check);
}

export async function recoverJournals(directory: string, check: () => void): Promise<void> {
  check();
  const { version } = await readStatus({ id: "", directory });
  if (!version) return;
  if (version === await readJson<string>(join(journals(directory), "recovered.json"))) return;
  await withLock(join(directory, "batch.lock"), async () => {
    const { version: current } = await readStatus({ id: "", directory });
    if (current) await recover(directory, current, check);
  });
}

export async function latestReport(directory: string, weekly: boolean, check = checkNothing): Promise<string> {
  check();
  if (weekly) return (await readJson<Weekly>(join(journals(directory), "weekly.json")))?.latest?.body ?? "暂无梦境周评。";
  await recoverJournals(directory, check);
  const rows = await receipts<Journal>(join(journals(directory), "runs"));
  const row = rows.sort((a, b) => b.time - a.time || b.runId.localeCompare(a.runId)).find(journal =>
    journal.stages.length === 0 || journal.stages.some(stage => stage !== "learn" && stage !== "review"));
  if (!row) return "暂无梦境日记。";
  return [
    `Dream 日记 · ${row.runId}${row.recovered ? "（根据已提交版本补记，未提交阶段与中断原因未知）" : ""}`,
    `计划：${row.stages.join(" → ") || "未记录"} · 已提交：${row.completed.join(" → ") || "无"}`,
    `版本：${row.before ?? "无"} → ${row.after ?? "无"} · ${row.tokens === undefined ? "用量未知" : `${row.tokens} Token`}`,
    ...(row.models?.length ? [`@memory · 实际模型：${row.models.join("、")}`] : []),
    ...row.changes.map(change => change.kind === "profile" ? `- ${change.id} [profile/${change.status}]` :
      `- ${change.id} [${change.kind}/${change.status}]${change.title ? ` ${change.title}` : ""} · 依据：${change.evidence.join("、") || "未登记"}`),
    ...row.selection, ...row.errors.map(error => `失败：${error}`), ...(row.summary ? [row.summary] : []),
  ].join("\n");
}

export interface RecallStrategy { hops: 1 | 2; version: string }
export interface RecallDelivery {
  strategy: RecallStrategy;
  hops: Readonly<Record<string, 0 | 1 | 2>>;
  sentAt?: number | undefined;
}
interface StrategyState extends RecallStrategy { trial?: { id: string; expiresAt: number; prior: RecallStrategy }; lastTrial?: string }
const DEFAULT: RecallStrategy = { hops: 2, version: "default" };
const strategyState = (snapshot: Snapshot): StrategyState => (snapshot.meta.recallStrategy as StrategyState | undefined) ?? DEFAULT;

export function recallStrategy(snapshot: Snapshot, now: number): RecallStrategy {
  const { hops, version, trial } = strategyState(snapshot);
  return trial && now >= trial.expiresAt ? trial.prior : { hops, version };
}

interface Delivered { ids: string[]; context?: RecallDelivery }

function delivery(ids: string[], context?: RecallDelivery): Delivered {
  const scoped = [...new Set(ids.filter(entry => SCOPED_ID.test(entry)))];
  if (!context) return { ids: scoped };
  return { ids: scoped, context: {
    strategy: context.strategy, sentAt: numeric(context.sentAt) ? context.sentAt : undefined,
    hops: Object.fromEntries(scoped.flatMap(entry => {
      const hops = context.hops[entry];
      return hops === 0 || hops === 1 || hops === 2 ? [[entry, hops]] : [];
    })),
  } };
}

export async function stageRecall(directory: string, sessionId: string, userId: string, delivered: string[], now: number, check: () => void, context?: RecallDelivery): Promise<void> {
  check();
  const row = delivery(delivered, context && { ...context, sentAt: now });
  if (row.ids.length) await saveOnce(receipt(directory, "sent", [sessionId, userId]), row, check);
}

const OBSERVATION = /^(?:(?:Correction|更正)\s*[:：]\s*)?(?:Dream recall|Dream 召回)\s+\[?((?:project|global):[A-Za-z0-9][A-Za-z0-9_-]{0,95})\]?\s+(adopted|helped|misled|irrelevant|not used|no effect|已采用|有帮助|误导|无关|未采用|无效果)(?:[.!。！]|[:：]\s*(.{1,160}))?$/i;
const KNOWN_ERROR = /^(?:(?:Correction|更正)\s*[:：]\s*)?(?:Dream known error|Dream 已知错误)\s+\[?(project:[A-Za-z0-9][A-Za-z0-9_-]{0,95})\]?\s+(repeated|avoided|unknown|重犯|避免|未知)(?:[.!。！])?$/i;
type Effect = "adopted" | "helped" | "misled" | "irrelevant" | "not used" | "no effect";
type Repeat = "repeated" | "avoided" | "unknown";
const EFFECTS: Readonly<Record<string, Effect>> = { adopted: "adopted", helped: "helped", misled: "misled", irrelevant: "irrelevant", "not used": "not used", "no effect": "no effect", 已采用: "adopted", 有帮助: "helped", 误导: "misled", 无关: "irrelevant", 未采用: "not used", 无效果: "no effect" };
const REPEATS: Readonly<Record<string, Repeat>> = { repeated: "repeated", avoided: "avoided", unknown: "unknown", 重犯: "repeated", 避免: "avoided", 未知: "unknown" };
interface Observation { entry: string; event: string; at: number; opening: boolean; effect: Effect; reason?: string | undefined }
interface Repeated { entry: string; outcome: Repeat }
interface Cost { model: string; taskClass: string; acceptance: string; baselineTurnId?: string | undefined }
interface Feedback extends Delivered {
  turnId: string; sessionId: string; taskId: string; time: number; effects: Observation[]; repeats: Repeated[];
  incomplete?: boolean | undefined; usage?: number | undefined; cost?: Cost | undefined;
}

function costOf(turn: Turn): Cost | undefined {
  // Host-collected identity and comparable acceptance metadata, never model-authored predictions.
  const cost = object(turn.meta?.recallCost);
  if (!cost) return undefined;
  const { model, taskClass, acceptance, baselineTurnId } = cost;
  if (typeof model !== "string" || typeof taskClass !== "string" || typeof acceptance !== "string" ||
      [model, taskClass, acceptance].some(value => !value || value.length > 160 || value !== redact(value))) return undefined;
  return { model, taskClass, acceptance, baselineTurnId: typeof baselineTurnId === "string" ? baselineTurnId : undefined };
}

export async function recordFeedback(directory: string, turn: Turn, delivered: string[], check = checkNothing, context?: RecallDelivery): Promise<void> {
  check();
  const path = receipt(directory, "feedback", turn.id);
  if (await readJson<Feedback>(path)) return;
  const stashed = context ? null : await readJson<Delivered>(receipt(directory, "sent", [turn.sessionId, turn.userId]));
  const supplied = delivery(delivered, context);
  const sent = stashed && (supplied.ids.length === 0 || supplied.ids.length === stashed.ids.length &&
    supplied.ids.every(entry => stashed.ids.includes(entry))) ? stashed : supplied;
  await saveOnce(path, await turnFeedback(directory, turn, sent), check);
}

async function turnFeedback(directory: string, turn: Turn, sent: Delivered): Promise<Feedback> {
  const effects: Observation[] = [];
  const repeats: Repeated[] = [];
  for (const evidence of turn.evidence) {
    if (evidence.source !== "user" || evidence.revoked || evidence.profileOnly) continue;
    for (const line of evidence.text.split("\n")) {
      const observed = OBSERVATION.exec(line.trim());
      if (observed) effects.push({ entry: observed[1]!, event: evidence.id, at: evidence.time, opening: evidence.eventId === turn.userId, effect: EFFECTS[observed[2]!.toLowerCase()]!, reason: text(observed[3]) });
      const repeat = KNOWN_ERROR.exec(line.trim());
      if (repeat) repeats.push({ entry: repeat[1]!, outcome: REPEATS[repeat[2]!.toLowerCase()]! });
    }
  }
  if (repeats.length) {
    const snapshot = await readSnapshot(directory);
    const known = new Set(snapshot.entries.filter(entry =>
      entry.kind === "reflection" && (entry.status === "active" || entry.status === "review")).map(entry => `project:${entry.id}`));
    for (let i = repeats.length - 1; i >= 0; i--) if (!known.has(repeats[i]!.entry)) repeats.splice(i, 1);
  }
  const usage = object(turn.meta?.usage)?.tokens;
  return {
    ...sent, turnId: turn.id, sessionId: turn.sessionId, taskId: turn.evidence[0]?.taskId ?? turn.id, time: turn.time, effects, repeats,
    incomplete: turn.incomplete, usage: numeric(usage) ? usage : undefined, cost: costOf(turn),
  };
}

interface Suggestion { id: string; prior: RecallStrategy; adverse: number }
interface WeeklyReport { body: string; suggestion?: Suggestion | undefined }
interface Weekly { start: number; next: number; pending?: number; latest?: WeeklyReport }
const localDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const ratio = (numerator: number, denominator: number, unknown: number) => `${numerator}/${denominator} · 未判定 ${unknown}${denominator ? "" : "（暂无可评估样本）"}`;
interface Task { delivered: Set<string>; effects: Set<Effect> }

function tally(rows: Feedback[], start: number, cutoff: number, dream: Journal[], strategy: RecallStrategy): WeeklyReport {
  const versions = new Map<string, Map<string, Task>>();
  const tasks = new Map<string, Task>();
  const knownErrors = new Map<string, Map<string, Set<Repeat>>>();
  const deliveries = new Map<string, Map<string, Feedback>>();
  const adverse = new Set<string>();
  const misleading = new Map<string, string>();
  let caseText: string | undefined;
  let costs = 0;
  let baseline = 0;
  let actual = 0;
  let knownUsage = 0;
  let unknownUsage = 0;
  const baselines = new Map<string, Feedback>();
  const costKey = (cost: Cost) => JSON.stringify([cost.model, cost.taskClass, cost.acceptance]);
  const compared = new Set<string>();
  const comparedTasks = new Set<string>();
  const collect = (group: Map<string, Task>, taskId: string, item: string, effect?: Effect) => {
    let task = group.get(taskId);
    if (!task) group.set(taskId, task = { delivered: new Set(), effects: new Set() });
    task.delivered.add(item);
    if (effect) task.effects.add(effect);
  };
  const attribute = (row: Feedback, sent: Feedback, item: string, effect?: Effect) => {
    const version = sent.context?.strategy.version ?? "策略未知";
    let group = versions.get(version);
    if (!group) versions.set(version, group = new Map());
    collect(group, row.taskId, item, effect);
    collect(tasks, row.taskId, item, effect);
  };
  for (const row of rows) {
    if (row.time >= cutoff) break;
    const recent = row.time >= start;
    const sequence = JSON.stringify([row.sessionId, row.taskId]);
    let taskDeliveries = deliveries.get(sequence);
    for (const effect of recent ? row.effects : []) {
      const sameTurn = !effect.opening && row.context?.sentAt !== undefined && effect.at > row.context.sentAt && row.ids.includes(effect.entry);
      const sent = sameTurn ? row : taskDeliveries?.get(effect.entry);
      if (!sent || (!sameTurn && effect.at <= (sent.context?.sentAt ?? sent.time))) continue;
      attribute(row, sent, effect.entry, effect.effect);
      if (effect.effect === "helped" || effect.effect === "misled" || effect.effect === "irrelevant") {
        const verdict = { helped: "有帮助", misled: "误导", irrelevant: "无关" }[effect.effect];
        const example = `任务 ${row.taskId} · ${effect.entry} · ${verdict} · 用户证据 ${effect.event}${effect.reason ? ` · ${effect.reason}` : ""}`;
        caseText ??= example;
        if (effect.effect === "misled") misleading.set(`${row.taskId}\0${effect.entry}`, example);
        if ((effect.effect === "misled" || effect.effect === "irrelevant") && sent.context?.strategy.version === strategy.version && sent.context.hops[effect.entry] === 2) adverse.add(row.taskId);
      }
    }
    for (const item of row.ids) {
      if (!taskDeliveries) deliveries.set(sequence, taskDeliveries = new Map());
      taskDeliveries.set(item, row);
      if (recent) attribute(row, row, item);
    }
    if (recent) {
      for (const repeat of row.repeats) {
        let failures = knownErrors.get(repeat.entry);
        if (!failures) knownErrors.set(repeat.entry, failures = new Map());
        let outcomes = failures.get(row.taskId);
        if (!outcomes) failures.set(row.taskId, outcomes = new Set());
        outcomes.add(repeat.outcome);
      }
      if (row.usage === undefined) unknownUsage++;
      else knownUsage += row.usage;
      const candidate = row.cost ? baselines.get(row.cost.baselineTurnId ?? costKey(row.cost)) : undefined;
      if (row.ids.length && !row.incomplete && !comparedTasks.has(row.taskId) && row.usage !== undefined && row.cost && candidate?.cost && candidate.usage !== undefined &&
          !compared.has(candidate.turnId) && candidate.taskId !== row.taskId && candidate.cost.model === row.cost.model &&
          candidate.cost.taskClass === row.cost.taskClass && candidate.cost.acceptance === row.cost.acceptance) {
        compared.add(candidate.turnId);
        comparedTasks.add(row.taskId);
        costs++;
        baseline += candidate.usage;
        actual += row.usage;
      }
    }
    if (row.ids.length === 0 && !row.incomplete && row.cost && row.usage !== undefined) {
      baselines.set(row.turnId, row);
      baselines.set(costKey(row.cost), row);
    }
  }
  const result = (group: Map<string, Task>) => {
    let helped = 0, misled = 0, adopted = 0, determined = 0, adoptionUnknown = 0;
    for (const { effects } of group.values()) {
      if (effects.has("helped")) helped++;
      if (effects.has("misled")) misled++;
      if (effects.has("adopted")) adopted++;
      else if (!effects.has("not used")) adoptionUnknown++;
      if (effects.size > Number(effects.has("adopted"))) determined++;
    }
    return `有效记忆命中 ${ratio(helped, determined, group.size - determined)} · 误导 ${misled} · 已送达任务 ${group.size} · 确认采用 ${adopted} · 采用未知 ${adoptionUnknown}`;
  };
  const repeats: string[] = [];
  for (const [entry, failures] of knownErrors) {
    let again = 0, known = 0;
    for (const statuses of failures.values()) {
      if (statuses.has("repeated")) { again++; known++; }
      else if (statuses.has("avoided")) known++;
    }
    repeats.push(`重复犯错 ${entry}：${ratio(again, known, failures.size - known)}`);
  }
  let dreamTokens = 0, missingDream = 0;
  for (const journal of dream) if (journal.time >= start && journal.time < cutoff) {
    if (journal.tokens === undefined) missingDream++;
    else dreamTokens += journal.tokens;
  }
  const suggestion: Suggestion | undefined = strategy.hops === 2 && adverse.size >= 2
    ? { id: `recall-${cutoff}`, prior: strategy, adverse: adverse.size } : undefined;
  return { suggestion, body: [
    `Dream 周评 · [${localDate.format(start)}, ${localDate.format(cutoff)})`,
    result(tasks),
    ...[...versions].map(([version, group]) => `策略 ${version} · ${result(group)}`),
    ...(repeats.length ? repeats : ["重复犯错：暂无可评估样本。"]),
    `实测任务用量 ${knownUsage} Token（缺测 ${unknownUsage} 轮）· 梦境已知用量 ${dreamTokens} Token（缺测 ${missingDream} 批）`,
    costs && !missingDream ? `净 Token 收益估算 ${baseline - actual - dreamTokens}（${costs} 对：基线 ${baseline} − 实际 ${actual} − 梦境 ${dreamTokens}）` : "净 Token 收益不可估算：缺少可比基线或完整用量。",
    ...(caseText ? [`可回查案例：${caseText}`] : ["没有可归因于 Dream 的案例；送达、成功或共享宿主贡献均不单独证明使用或效果。"]),
    ...[...misleading.values()].map(value => `误导记录：${value}`),
    suggestion ? `待确认建议 ${suggestion.id}：两跳 → 一跳（${suggestion.adverse} 个任务明确报告两跳条目误导或无关）。试用 168 小时，观察命中和误导。未确认保留则到期恢复两跳。` : "不建议调整召回策略：缺少支持调整的可归因证据。",
    "可直接报告“更正：Dream 召回 project:<ID> 有帮助/误导/已采用”，请选择实际观察到的一项。",
  ].join("\n") };
}

export async function runWeekly(directory: string, now: number, check: () => void, skillUsage?: (start: number, cutoff: number) => Promise<string>): Promise<void> {
  check();
  const path = join(journals(directory), "weekly.json");
  const prior = await readJson<Weekly>(path);
  if (prior && now < prior.next) return;
  await withLock(join(journals(directory), "weekly.lock"), async () => {
    check();
    let state = await readJson<Weekly>(path);
    if (state && now < state.next) return;
    const turns = await readTurns(directory);
    const feedbackPath = join(journals(directory), "feedback");
    if (!state) {
      const registered = await receipts<Feedback>(feedbackPath);
      const first = registered.reduce((earliest, row) => Math.min(earliest, row.time), Math.min(now, turns[0]?.time ?? now));
      state = { start: first, next: first + WEEK };
      await atomicWrite(path, `${JSON.stringify(state)}\n`, check);
      if (now < state.next) return;
    }
    const cutoff = state.pending ?? state.next + Math.floor((now - state.next) / WEEK) * WEEK;
    if (!state.pending) await atomicWrite(path, `${JSON.stringify({ ...state, pending: cutoff })}\n`, check);
    const { version } = await readStatus({ id: "", directory });
    if (version) await recover(directory, version, check);
    const feedback = await receipts<Feedback>(feedbackPath);
    const recorded = new Set(feedback.map(row => row.turnId));
    for (const turn of turns) {
      if (turn.time >= cutoff || recorded.has(turn.id)) continue;
      // A crash may separate inbox publication and the feedback receipt.
      const sent = turn.meta?.delivery as Delivered | undefined ??
        await readJson<Delivered>(receipt(directory, "sent", [turn.sessionId, turn.userId]));
      feedback.push(await turnFeedback(directory, turn, sent ? delivery(sent.ids, sent.context) : { ids: [] }));
    }
    feedback.sort((a, b) => a.time - b.time || a.turnId.localeCompare(b.turnId));
    const dream = await receipts<Journal>(join(journals(directory), "runs"));
    const snapshot = await readSnapshot(directory);
    const latest = tally(feedback, state.start, cutoff, dream, recallStrategy(snapshot, now));
    const usage = await skillUsage?.(state.start, cutoff);
    if (usage) latest.body += `\n${usage}`;
    await atomicWrite(path, `${JSON.stringify({ start: cutoff, next: cutoff + WEEK, latest } satisfies Weekly)}\n`, check);
  });
}

export async function changeRecallStrategy(directory: string, action: "trial" | "keep", trialId: string, now: number, confirm: (detail: string) => Promise<boolean>, check: () => void): Promise<boolean> {
  const began = performance.now();
  function prepare(snapshot: Snapshot, report: WeeklyReport | undefined, at: number): StrategyState {
    const current = strategyState(snapshot);
    if (action === "keep") {
      if (current.trial?.id !== trialId || at >= current.trial.expiresAt) throw new Error("召回试用不存在或已到期。");
      return { hops: current.hops, version: `kept-${trialId}`, lastTrial: trialId };
    }
    const suggestion = report?.suggestion;
    const effective = recallStrategy(snapshot, at);
    if (suggestion?.id !== trialId || current.lastTrial === trialId || current.trial && at < current.trial.expiresAt ||
        suggestion.prior.version !== effective.version || effective.hops !== 2) throw new Error("召回建议已失效或已试用。");
    return { hops: 1, version: `trial-${trialId}`, lastTrial: trialId, trial: { id: trialId, expiresAt: at + WEEK, prior: effective } };
  }
  check();
  const snapshot = await readSnapshot(directory);
  const path = join(journals(directory), "weekly.json");
  const latest = async () => (await readJson<Weekly>(path))?.latest;
  const proposal = prepare(snapshot, await latest(), now);
  if (!await confirm(action === "trial"
    ? `仅本项目：召回从两跳改为一跳，试用 168 小时。到期未确认保留时恢复两跳。建议 ${trialId}。`
    : `仅本项目：试用 ${trialId} 到期后继续采用一跳召回。`)) return false;
  const saved = await withLock(join(directory, "batch.lock"), async () => {
    check();
    const before = await readSnapshot(directory);
    if (before.version !== snapshot.version) throw new Error("确认期间 Dream 版本已变化，请重新查看报告。");
    const next = prepare(before, await latest(), now + Math.floor(performance.now() - began));
    if (next.version !== proposal.version) throw new Error("确认期间召回建议已变化。");
    await commitSnapshot(directory, before.version, `strategy-${action}-${trialId}`, "weekly", { ...before, meta: { ...before.meta, recallStrategy: next } }, check);
    return true;
  });
  if (saved === undefined) throw new Error("其他窗口正在处理项目批次，未更改召回策略。");
  return saved;
}
