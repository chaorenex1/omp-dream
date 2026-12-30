import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { WEEK, type BatchInput, type Evidence, type PythonStep, type Snapshot, type StageProposal, type Turn, type WorkerCapabilities } from "./contracts.ts";
import { atomicWrite, readJson, withLock } from "./disk.ts";
import { learningTurn, skillPathKey } from "./ingest.ts";
import { runScriptCase, scriptSource, type ScriptCase } from "./skill-scripts.ts";
import { SkillPackages, skillPackageDigest, type SkillPackageBatch, type SkillPackageChanges, type SkillPackageRevision } from "./skill-packages.ts";

type EvolutionStage = "learn" | "review";
type Role = "search" | "validation" | "selection" | "regression" | "holdout";
type Files = Record<string, string>;
type PythonResults = ReadonlyMap<PythonStep, unknown>;
type Package = { id: string; name: string; files: Files };
type Arm = { id: string; packages: Package[]; history?: string[] };
type Group = { id: string; role: Role; turns: Turn[]; prior?: Task };
type GroupRecord = { role: Role; firstAt: number; aliases: string[]; requestTerms: string[]; assigned: boolean; mixed?: boolean; assessment?: string };
type DraftInput = { turn: Turn; current: Package[]; candidates: Package[]; seed: number };
type LearnWork = { mode: "learn"; draft: DraftInput; groups: Group[]; bases: Record<string, string>; bindings: Record<string, string>; occupied: string[] };
type Candidate = { id: string; name: string; files: Files; digest: string; turn: string; time: number; parents: string[]; evidenceIds: string[]; reason: string; shareable: boolean; bases: Record<string, string | null>; kind: "draft" | "variant" };
type Feedback = { at: number; reason: string; candidateIds: string[]; bindings?: Record<string, string>; calls?: unknown; versions?: unknown; search?: unknown };
type State = { firstAt: number | null; nextAt: number | null; active: string | null; latest: string | null; groups: Record<string, GroupRecord>; turnGroups: Record<string, string>; feedback: Record<string, Feedback>; candidateIds: string[]; reviewedIds: string[]; publications: string[] };
type Inventory = { entries: SkillPackageRevision[]; batches: SkillPackageBatch[]; conflicts: string[]; pending: string | null };
type Assertion = { field: string; op: "equals" | "contains" | "notContains"; value: string };
type Rule = {
  id: string; revision: number; scope: "capability" | "project" | "task"; from: number;
  replaces?: number; disputed?: string;
};
type Criterion = {
  id: string; revision: number; criterion: string; evidenceIds: string[]; required: boolean;
  method?: "execution" | "text"; assertion?: Assertion | null; script?: ScriptCase; rule: Rule;
};
type Task = { id: string; groupId: string; role: Role; input: { request: string; context: string }; checks: Criterion[] };
type Outcome = { taskId: string; armId: string; items: Record<string, boolean | null>; model: string | null; judgeModels?: (string | null)[]; disagreements?: string[]; tokens?: number | null; reason?: string };
type Choice = { arm: string; action: SkillPackageChanges["action"]; changes: SkillPackageChanges["targets"]; evidenceIds: string[]; rollbackOf?: string; size: number; draft: boolean };
type Decision = { arm: string; reason: string; comparison: unknown; changes?: SkillPackageChanges; published?: string; conflict?: string };
type Period = {
  id: string; start: number; cutoff: number; seed: number; candidateIds: string[]; baseline: Record<string, string>;
  groups: Group[]; arms: Arm[]; choices: Choice[]; notes: string[]; tasks?: Task[]; preparation?: unknown;
  decision?: Decision; audit?: unknown; finished?: true;
};
type ReviewWork = { mode: "review"; periodId: string; phase: "compare" | "resume"; seed: number; groups?: Group[]; arms?: Arm[]; tasks?: Task[] };
type Work = LearnWork | ReviewWork;
type Draft = { name: string; files: Files; parentIds: string[]; evidenceIds: string[]; reason: string; focus: string };
type Variant = { id: string; parentIds: string[]; packages: Package[] };

const roles: Role[] = ["search", "selection", "regression", "holdout", "validation", "search"];
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sensitive = /\[(?:redacted|path)\]|(?:^|[\s"'`(=])(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp|private|mnt|etc|var|opt)\/)|\b(?:password|api[_ -]?key|access[_ -]?token|cookie|secret)\s*[:=]\s*[^\s`"']+|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/im;
const emptyState = (): State => ({ firstAt: null, nextAt: null, active: null, latest: null, groups: {}, turnGroups: {}, feedback: {}, candidateIds: [], reviewedIds: [], publications: [] });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const seedOf = (id: string) => parseInt(hash(id).slice(0, 8), 16) & 0x7fffffff;
const byTurn = (a: Turn, b: Turn) => a.time - b.time || a.id.localeCompare(b.id);
const baselineArm = "current";
const emptyArm = "empty";
const historyArm = "history";

function invalid(reason: string): never {
  throw new Error(`Dream skill evolution: ${reason}`);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("invalid structured result");
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid("invalid result list");
  return value;
}

function text(value: unknown, limit: number, blank = false): string {
  if (typeof value !== "string" || value.length > limit || (!blank && !value.trim())) invalid("invalid result text");
  return value;
}

function ids(value: unknown): string[] {
  const values = list(value).map(id => text(id, 256));
  if (values.length > 64 || new Set(values).size !== values.length) invalid("duplicate or oversized provenance");
  return values;
}

function safeNote(value: unknown): string {
  const note = text(value, 4096, true);
  return sensitive.test(note) ? "Feedback contained private details; only provenance was retained." : note;
}

function readFiles(value: unknown): Files {
  const entries = Object.entries(object(value));
  if (!entries.length || entries.length > 48) invalid("invalid complete package");
  let bytes = 0;
  for (const [path, contents] of entries) {
    if (path !== "SKILL.md" && !/^(?:assets|references|scripts)\/[A-Za-z0-9_./ -]+$/.test(path) ||
        path.split("/").some(part => !part || part.startsWith(".") || /[. ]$/.test(part))) invalid("invalid package path");
    bytes += Buffer.byteLength(text(contents, 128_000, true));
  }
  const files = Object.fromEntries(entries) as Files;
  if (!files["SKILL.md"]?.trim() || bytes > 256_000 || new Set(entries.map(([path]) => path.toLowerCase())).size !== entries.length) invalid("invalid complete package");
  return files;
}

function eligibleFiles(name: string, files: Files): boolean {
  const header = files["SKILL.md"]?.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!namePattern.test(name) || !header) return false;
  const lines = header.split(/\r?\n/).filter(line => line.trim());
  const names = lines.filter(line => /^name:\s/.test(line));
  const descriptions = lines.filter(line => /^description:\s+\S/.test(line));
  if (lines.length !== 2 || names.length !== 1 || descriptions.length !== 1 || names[0]!.slice(5).trim().replace(/^(?:"([^"]+)"|'([^']+)')$/, "$1$2") !== name) return false;
  return Object.entries(files).every(([path, body]) => (path === "SKILL.md" || /^(?:assets|references)\/.+\.(?:md|txt|csv|tsv|json|ya?ml)$/i.test(path) ||
    (files["SKILL.md"]!.includes(path) && scriptSource(path, body))) &&
    !sensitive.test(body) && !sensitive.test(path) && !/<\s*(?:script|iframe|object|embed|svg)\b|\]\(\s*javascript:/i.test(body));
}

function originals(turn: Turn): Evidence[] {
  return (learningTurn(turn)?.evidence ?? []).filter(item => !item.derivedFrom?.length);
}

function shareableInput(turn: Turn): boolean {
  return turn.evidence.some(source => source.source === "user" && source.shareable === true) &&
    turn.evidence.every(source => source.shareable === true);
}

function safeTurn(turn: Turn): Turn {
  const { meta: _meta, ...input } = turn;
  return { ...input, evidence: originals(turn) };
}

function distinctEvidence(turn: Turn, group: string, known: Map<string, Set<string>>) {
  let seen = known.get(group);
  if (!seen) known.set(group, seen = new Set());
  turn.evidence = turn.evidence.filter(item => {
    const key = item.executionId ?? hash([item.source, item.text.normalize("NFKC").replace(/\s+/g, " ").trim()]);
    if (seen!.has(key)) return false;
    seen!.add(key);
    return true;
  });
}

function units(turn: Turn): { aliases: string[]; requestTerms: string[] } {
  const evidence = originals(turn);
  const requests = evidence.filter(item => item.source === "user");
  const terms = (value: string) => (value.normalize("NFKC").toLowerCase().match(/[\p{Letter}\p{Number}]{2,}/gu) ?? [])
    .flatMap(word => /\p{Script=Han}/u.test(word) ? Array.from(word.matchAll(/(?=(..))/gu), match => match[1]!) : [word]);
  const aliases = new Set<string>([`u:${turn.userId}`]);
  for (const item of evidence) {
    aliases.add(`t:${item.taskId}`);
    aliases.add(`e:${item.id}`);
    if (item.executionId) aliases.add(`x:${item.executionId}`);
  }
  for (const req of requests) {
    const words = terms(req.text);
    if (words.length >= 5) aliases.add(`r:${hash(words)}`);
  }
  const requestTerms = [...new Set(requests.flatMap(req => terms(req.text).map(term => hash(term).slice(0, 16))))];
  return { aliases: [...aliases], requestTerms };
}

function near(a: string[], b: string[]): boolean {
  if (Math.min(a.length, b.length) < 8) return false;
  const common = a.filter(term => b.includes(term)).length;
  return common / (a.length + b.length - common) >= 0.82;
}

function register(state: State, turns: Turn[]): boolean {
  let changed = false;
  const counts = Object.values(state.groups).reduce((sum, group) => sum + Number(group.assigned), 0);
  let ordinal = counts;
  for (const turn of turns) {
    if (Object.hasOwn(state.turnGroups, turn.id)) continue;
    const unit = units(turn);
    const peers = Object.entries(state.groups).filter(([, g]) => g.aliases.some(alias => unit.aliases.includes(alias)) || near(g.requestTerms, unit.requestTerms));
    const root = peers[0];
    const rid = root?.[0] ?? `g-${hash([turn.userId, turn.id])}`;
    const usable = !turn.incomplete && originals(turn).length > 0;
    if (!root) {
      state.groups[rid] = { ...unit, role: usable ? roles[ordinal++ % roles.length]! : "search", firstAt: turn.time, assigned: usable };
    } else {
      const group = root[1];
      if (!group.assigned && usable) {
        group.role = roles[ordinal++ % roles.length]!;
        group.assigned = true;
      }
      group.aliases = [...new Set([...group.aliases, ...unit.aliases])];
      group.requestTerms = [...new Set([...group.requestTerms, ...unit.requestTerms])];
      if (peers.length > 1) for (const [, other] of peers) other.mixed = true;
    }
    state.turnGroups[turn.id] = rid;
    changed = true;
  }
  return changed;
}

function groupTurns(state: State, turns: Turn[], accept: (group: GroupRecord) => boolean): Group[] {
  const groups = new Map<string, Group>();
  const known = new Map<string, Set<string>>();
  for (const turn of turns) {
    if (turn.incomplete || !Object.hasOwn(state.turnGroups, turn.id)) continue;
    const id = state.turnGroups[turn.id]!;
    const g = state.groups[id]!;
    if (g.mixed || !accept(g)) continue;
    const safe = safeTurn(turn);
    if (!safe.evidence.length) continue;
    let group = groups.get(id);
    if (!group) groups.set(id, group = { id, role: g.role, turns: [] });
    distinctEvidence(safe, id, known);
    if (safe.evidence.length) {
      group.turns.push(safe);
      if (group.turns.length > 6) group.turns.splice(1, 1);
    }
  }
  return [...groups.values()];
}

function readDrafts(value: unknown, work: LearnWork): Draft[] {
  const rows = list(object(value).drafts);
  if (rows.length > 8) invalid("too many drafts");
  const names = new Set<string>();
  const sources = new Set(work.draft.turn.evidence.map(e => e.id));
  const parents = new Map([...work.draft.current, ...work.draft.candidates].map(pkg => [pkg.id, pkg]));
  return rows.map(item => {
    const row = object(item);
    let name = text(row.name, 64);
    if (!namePattern.test(name) || names.has(name)) invalid("duplicate or invalid draft name");
    const files = readFiles(row.files);
    const parentIds = ids(row.parentIds);
    if (!parentIds.length && !Object.hasOwn(work.bases, name) && work.occupied.includes(hash(name))) {
      const base = name.slice(0, 49);
      const old = name;
      for (let index = 1; index <= 100; index++) {
        name = `${base}-dream-${index}`;
        if (!names.has(name) && !Object.hasOwn(work.bases, name) && !work.occupied.includes(hash(name))) break;
        if (index === 100) invalid("cannot reserve a free skill name");
      }
      files["SKILL.md"] = files["SKILL.md"]!.replace(/^name:[ \t]+['"]?([a-z0-9-]+)['"]?[ \t]*$/m,
        (line, declared) => declared === old ? `name: ${name}` : line);
    }
    names.add(name);
    const evidenceIds = ids(row.evidenceIds);
    const ancestors = parentIds.map(id => parents.get(id) ?? invalid("draft invented a parent"));
    if (!evidenceIds.length || evidenceIds.some(id => !sources.has(id))) invalid("draft cited excluded evidence");
    const same = ancestors.filter(parent => parent.name === name);
    if (same.length > 1 || (!same.length && Object.hasOwn(work.bases, name))) invalid("draft did not retain its current lineage");
    const focus = text(row.focus, 4096, true);
    return { name, files, parentIds, evidenceIds, reason: safeNote(row.reason), focus: sensitive.test(focus) ? "" : focus };
  });
}

function readTasks(value: unknown, groups: Group[]): Task[] {
  const allowed = new Map(groups.map(group => [group.id, group]));
  const seen = new Set<string>();
  return list(object(value).tasks).map(item => {
    const row = object(item);
    const id = text(row.id, 256);
    const groupId = text(row.groupId, 256);
    const group = allowed.get(groupId);
    if (!group || id !== groupId || row.role !== group.role || seen.has(id)) invalid("task changed its original group or role");
    seen.add(id);
    const initial = object(row.input);
    const input = { request: text(initial.request, 8000), context: text(initial.context, 12_000, true) };
    const evidence = new Map(group.turns.flatMap(turn => turn.evidence.map(source => [source.id, source] as const)));
    if (sensitive.test(input.request) || sensitive.test(input.context) || group.turns.slice(1).some(turn => turn.evidence.some(source => source.correction && source.text.trim().length >= 16 && `${input.request}\n${input.context}`.includes(source.text.trim())))) invalid("evaluation task exposed a correction or excluded input");
    const checkIds = new Set<string>();
    const checks = list(row.checks).map((item): Task["checks"][number] => {
      const check = object(item);
      const checkId = text(check.id, 128);
      const criterion = text(check.criterion, 4096);
      const evidenceIds = ids(check.evidenceIds);
      if (checkIds.has(checkId) || !evidenceIds.length || evidenceIds.some(id => !evidence.has(id)) || typeof check.required !== "boolean" || sensitive.test(criterion)) invalid("invalid task assessment criterion");
      checkIds.add(checkId);
      const method = check.method;
      if (method !== undefined && method !== "text" && method !== "execution") invalid("invalid task assessment method");
      let assertion: Assertion | null = null;
      if (check.assertion != null) {
        const raw = object(check.assertion);
        const field = text(raw.field, 200), value = text(raw.value, 4096, true);
        if ((raw.op !== "equals" && raw.op !== "contains" && raw.op !== "notContains") || sensitive.test(value)) invalid("invalid executable assertion");
        assertion = { field, op: raw.op, value };
      }
      const previous = group.prior?.checks.find(item => item.id === checkId);
      const sources = evidenceIds.map(key => evidence.get(key)!);
      let script: ScriptCase | undefined;
      if (check.script != null) {
        const raw = object(check.script);
        const path = text(raw.path, 64), sample = text(raw.input, 512), expected = text(raw.expected, 512);
        const cited = sources.map(source => source.text).join("\n");
        if (method !== "execution" || assertion || !/^scripts\/[a-z0-9][a-z0-9-]{0,47}\.mjs$/.test(path) ||
            ![path, sample, expected].every(literal => cited.includes(literal) && !sensitive.test(literal)) ||
            !/(?:reject|error|fail|拒绝|报错).{0,30}(?:empty|blank|空白|空输入)|(?:empty|blank|空白|空输入).{0,30}(?:reject|error|fail|拒绝|报错)/iu.test(cited)) {
          invalid("script probe lacks a cited input, output or error contract");
        }
        script = { path, input: sample, expected };
      }
      const statements = sources.filter(source => source.source === "user" && !/[?？]\s*$/.test(source.text));
      const correction = statements.find(source => source.correction && !previous?.evidenceIds.includes(source.id));
      const exception = statements.some(source => /\b(?:only this time|this task only|just this once)\b|仅本次|仅这次|只(?:在|有)本次/i.test(source.text));
      const scope = exception ? "task" : check.scope ?? previous?.rule.scope ?? "task";
      if (scope !== "capability" && scope !== "project" && scope !== "task") invalid("unexpected agreement scope");
      const changed = previous && (previous.criterion !== criterion || previous.required !== check.required ||
        !isDeepStrictEqual(previous.assertion, assertion) || !isDeepStrictEqual(previous.script, script) || previous.method !== method || previous.rule.scope !== scope);
      if (previous && !changed && !previous.rule.disputed && !check.disputed) return previous;
      const rule: Rule = {
        id: previous?.rule.id ?? `rule-${hash([groupId, checkId])}`, scope, revision: previous?.rule.revision ?? 1,
        from: previous?.rule.from ?? Math.min(...sources.map(source => source.time)),
      };
      if (check.disputed || (!statements.length && sources.every(source => source.source === "user"))) {
        rule.disputed = "Question or unresolved evidence cannot establish a requirement.";
      } else if (previous) {
        if (!correction || scope !== previous.rule.scope || exception) {
          rule.disputed = "No explicit same-scope correction; prior requirement remains protected.";
        } else {
          rule.replaces = previous.rule.revision;
          rule.revision++;
          rule.from = correction.time;
        }
      }
      return { id: checkId, criterion, evidenceIds, required: previous?.required || check.required, ...(method ? { method } : {}),
        assertion, ...(script ? { script } : {}), rule, revision: (previous?.revision ?? 0) + 1 };
    });
    for (const prior of group.prior?.checks ?? []) {
      if (!checkIds.has(prior.id)) checks.push(prior);
    }
    if (!checks.some(check => check.required) || checks.length > 24) invalid("unbounded or missing required task criteria");
    return { id, groupId, role: group.role, input: group.prior?.input ?? input, checks };
  });
}

async function readOutcomes(value: unknown, arms: Arm[], tasks: Task[], permitted: () => void): Promise<Outcome[]> {
  const armIds = new Set(arms.map(arm => arm.id));
  const taskMap = new Map(tasks.map(task => [task.id, task]));
  const visited = new Set<string>();
  const rows = list(object(value).outcomes).map(item => {
    const row = object(item);
    const armId = text(row.armId, 256), taskId = text(row.taskId, 256);
    const key = JSON.stringify([taskId, armId]);
    const task = taskMap.get(taskId);
    if (visited.has(key) || !armIds.has(armId) || !task) invalid("assessment does not match frozen arms or tasks");
    visited.add(key);
    const values = Object.entries(object(row.items));
    if (values.length !== task.checks.length || task.checks.some(check => !Object.hasOwn(object(row.items), check.id))) invalid("assessment is missing a frozen check");
    const items: Outcome["items"] = {};
    for (const [id, verdict] of values) {
      if (verdict !== null && typeof verdict !== "boolean") invalid("invalid verdict");
      const check = task.checks.find(check => check.id === id);
      items[id] = check?.method === "execution" || check?.rule.disputed ? null : verdict;
    }
    const model = row.model == null ? null : text(row.model, 256);
    const judgeModels = row.judgeModels == null ? undefined : list(row.judgeModels).map(id => id == null ? null : text(id, 256));
    for (const check of task.checks) if (!check.assertion && (judgeModels?.length !== 2 || judgeModels.some(judge => !judge || judge !== model))) items[check.id] = null;
    const disagreements = row.disagreements === undefined ? undefined : ids(row.disagreements);
    for (const id of disagreements ?? []) if (Object.hasOwn(items, id)) items[id] = null;
    const tokens = typeof row.tokens === "number" && Number.isSafeInteger(row.tokens) && row.tokens >= 0 ? row.tokens : null;
    return { armId, taskId, items, model, ...(judgeModels ? { judgeModels } : {}), ...(disagreements ? { disagreements } : {}), tokens, ...(row.reason ? { reason: safeNote(row.reason) } : {}) };
  });
  if (rows.length !== tasks.length * arms.length) invalid("assessment is missing frozen arm comparisons");
  for (const row of rows) {
    const checks = taskMap.get(row.taskId)!.checks;
    for (const check of checks) {
      if (!check.script || check.rule.disputed) continue;
      const path = check.script.path;
      const packages = arms.find(arm => arm.id === row.armId)!.packages.filter(pkg => Object.hasOwn(pkg.files, path));
      permitted();
      row.items[check.id] = packages.length === 1 ? await runScriptCase(packages[0]!.files, check.script) : packages.length ? null : false;
      permitted();
    }
    if (Object.values(row.items).every(item => item !== null)) delete row.reason;
  }
  for (const taskId of new Set(rows.map(row => row.taskId))) {
    const group = rows.filter(row => row.taskId === taskId);
    if (!group[0]?.model || group.some(row => row.model !== group[0]!.model)) {
      for (const row of group) {
        for (const id of Object.keys(row.items)) row.items[id] = null;
        row.reason = "Actual model identity missing or different across compared arms.";
      }
    }
  }
  return rows;
}

function revisionKey(item: Pick<SkillPackageRevision, "id" | "version">): string {
  return `pkg-${hash([item.id, item.version])}`;
}

function toPackage(item: SkillPackageRevision | Candidate): Package {
  return { id: "version" in item ? revisionKey(item) : item.id, name: item.name, files: item.files };
}

function searchInput(work: LearnWork, drafts: Draft[], tasks: Task[]) {
  return {
    tasks, seed: work.draft.seed, focus: drafts.map(draft => draft.focus).filter(Boolean).join("\n"), maxCalls: 20,
    baseline: { id: baselineArm, packages: work.draft.current.filter(pkg => drafts.some(draft => draft.name === pkg.name || draft.parentIds.includes(pkg.id))) },
    draft: { id: "initial", packages: drafts.map(draft => ({ id: `initial:${draft.name}`, name: draft.name, files: draft.files })) },
  };
}

function shouldPrepareSearch(work: LearnWork, drafts: Draft[]): boolean {
  return drafts.some(draft => draft.focus.trim()) && work.groups.some(group => group.role === "search") && work.groups.some(group => group.role === "validation");
}

function hasRolePair(tasks: Task[]): boolean {
  return tasks.some(task => task.role === "search") && tasks.some(task => task.role === "validation");
}

function payload(batch: BatchInput): Work {
  const result = batch.data?.evolution as Work | undefined;
  if (result?.mode !== "learn" && result?.mode !== "review") invalid("batch has no frozen skill input");
  return result;
}

export async function operateEvolution(stage: EvolutionStage, batch: BatchInput, _snapshot: Snapshot, caps: WorkerCapabilities): Promise<void> {
  const work = payload(batch);
  if (work.mode !== stage) invalid("batch and worker stage do not match");
  if (work.mode === "learn") {
    const draft = await caps.python("draft", work.draft);
    const drafts = readDrafts(draft, work);
    if (shouldPrepareSearch(work, drafts)) {
      const tasks = readTasks(await caps.python("prepare", { groups: work.groups, seed: work.draft.seed }), work.groups);
      if (hasRolePair(tasks)) await caps.python("search", searchInput(work, drafts, tasks));
    }
    await caps.propose({ stage, value: { kind: "learn" } });
    return;
  }
  let ack: Snapshot;
  if (work.phase === "resume") {
    ack = await caps.propose({ stage, value: { kind: "decision" } });
  } else {
    const groups = work.groups ?? [];
    let tasks = work.tasks;
    if (!tasks) {
      tasks = groups.length ? readTasks(await caps.python("prepare", { groups, seed: work.seed }), groups) : [];
      await caps.propose({ stage, value: { kind: "plan" } });
    }
    if (tasks.some(task => task.role === "selection")) await caps.python("evaluate", { arms: work.arms, tasks, seed: work.seed });
    ack = await caps.propose({ stage, value: { kind: "decision" } });
  }
  if (ack.meta.evolutionHoldout !== undefined) {
    await caps.python("holdout", ack.meta.evolutionHoldout);
    await caps.propose({ stage, value: { kind: "audit" } });
  }
}

export function assertEvolutionPythonInput(batch: BatchInput, step: PythonStep, input: unknown, results: PythonResults): void {
  const work = payload(batch);
  let expected: unknown;
  if (work.mode === "learn") {
    if (step === "draft") expected = work.draft;
    else if (step === "prepare") {
      const drafts = readDrafts(results.get("draft"), work);
      if (shouldPrepareSearch(work, drafts)) expected = { groups: work.groups, seed: work.draft.seed };
    } else if (step === "search") {
      const drafts = readDrafts(results.get("draft"), work);
      const tasks = readTasks(results.get("prepare"), work.groups);
      if (shouldPrepareSearch(work, drafts) && hasRolePair(tasks)) expected = searchInput(work, drafts, tasks);
    }
  } else if (work.phase === "compare") {
    if (step === "prepare" && work.tasks === undefined && work.groups?.length) expected = { groups: work.groups, seed: work.seed };
    if (step === "evaluate") {
      const tasks = work.tasks ?? readTasks(results.get("prepare"), work.groups ?? []);
      if (tasks.some(task => task.role === "selection")) expected = { arms: work.arms, tasks, seed: work.seed };
    }
  }
  if (expected === undefined || !isDeepStrictEqual(expected, input)) invalid("Python request differed from authorized frozen inputs");
}

function stats(value: unknown): { calls?: unknown; versions?: unknown } {
  if (value === undefined) return {};
  const row = object(value);
  const calls = list(row.calls).map(item => {
    const call = object(item);
    return Object.fromEntries(["id", "purpose", "model", "tokens", "elapsedMs", "taskId", "armId"].filter(key => Object.hasOwn(call, key)).map(key => [key, call[key]]));
  });
  return { calls, versions: object(row.versions) };
}

function sameBase(candidate: Candidate, bases: Record<string, string>): boolean {
  return Object.entries(candidate.bases).every(([name, prior]) => (bases[name] ?? null) === prior);
}

function packageCost(outcomes: Outcome[], id: string): number {
  const rows = outcomes.filter(outcome => outcome.armId === id);
  return rows.every(row => row.tokens != null) ? rows.reduce((sum, row) => sum + row.tokens!, 0) : Infinity;
}

function pick(period: Period, outcomes: Outcome[]): Decision {
  const tasks = period.tasks ?? [];
  const selection = tasks.filter(task => task.role === "selection");
  const regression = tasks.filter(task => task.role === "regression");
  const current = Object.keys(period.baseline).length ? baselineArm : emptyArm;
  const index = new Map(outcomes.map(row => [JSON.stringify([row.taskId, row.armId]), row]));
  const values = (task: Task, arm: string) => task.checks.filter(check => check.required).map(check => index.get(JSON.stringify([task.id, arm]))?.items[check.id]);
  const scores = period.choices.map(choice => {
    const blocked: string[] = [], gained: string[] = [], lost: string[] = [];
    for (const task of tasks) {
      const old = values(task, current), proposed = values(task, choice.arm);
      const empty = values(task, emptyArm);
      if ([...old, ...proposed, ...empty].some(item => item == null)) {
        blocked.push(task.id);
        continue;
      }
      if (old.some((item, index) => item === true && proposed[index] === false) || empty.some((item, index) => item === true && proposed[index] === false)) lost.push(task.id);
      if (task.role === "selection" && !old.every(Boolean) && proposed.every(Boolean)) gained.push(task.id);
    }
    const proposed = period.arms.find(arm => arm.id === choice.arm)!;
    const baseline = period.arms.find(arm => arm.id === current)!;
    const paths = new Set(proposed.packages.flatMap(pkg => Object.keys(pkg.files)));
    for (const pkg of baseline.packages) {
      for (const path of Object.keys(pkg.files)) {
        if (path.startsWith("scripts/") && !paths.has(path) && !tasks.some(task =>
            task.checks.some(check => check.required && check.script?.path === path))) {
          blocked.push(`unassessed script removal: ${pkg.name}/${path}`);
        }
      }
    }
    for (const pkg of proposed.packages) {
      for (const path of Object.keys(pkg.files).filter(path => path.startsWith("scripts/"))) {
        const probes = tasks.flatMap(task => task.checks.filter(check => check.required && check.script?.path === path)
          .map(check => index.get(JSON.stringify([task.id, choice.arm]))?.items[check.id]));
        if (!probes.length || !probes.every(item => item === true)) blocked.push(`unverified script: ${pkg.name}/${path}`);
      }
    }
    if (!selection.length) blocked.push("no independent selection task");
    for (const group of period.groups) {
      if (group.role === "regression" && !tasks.some(task => task.groupId === group.id)) blocked.push(`unassessed regression: ${group.id}`);
    }
    if (current === baselineArm && (!regression.length || !regression.some(task => values(task, current).some(value => value === true)))) blocked.push("no verified regression item for the current version");
    return { choice, blocked, gained, lost, tokens: packageCost(outcomes, choice.arm) };
  });
  const ordered = scores.filter(row => row.gained.length && !row.blocked.length && !row.lost.length).sort((a, b) =>
    b.gained.length - a.gained.length || a.choice.size - b.choice.size || a.tokens - b.tokens || Number(b.choice.draft) - Number(a.choice.draft) || a.choice.arm.localeCompare(b.choice.arm));
  const winner = ordered[0]?.choice.arm ?? current;
  const omissions = tasks.flatMap(task => {
    const original = index.get(JSON.stringify([task.id, historyArm]));
    const chosen = index.get(JSON.stringify([task.id, winner]));
    return task.checks.filter(check => original?.items[check.id] === true && chosen?.items[check.id] === false)
      .map(check => ({ taskId: task.id, checkId: check.id, evidenceIds: check.evidenceIds }));
  });
  if (omissions.length) period.notes.push("历史原文保留了所选版遗漏的条件。按来源在项目内复核，不把原文复制到共享技能。");
  const comparison = { outcomes, omissions, criteria: scores.map(({ choice, ...row }) => ({ id: choice.arm, ...row, ...(Number.isFinite(row.tokens) ? {} : { tokens: null }) })) };
  const selected = ordered[0]?.choice;
  if (!selected) return { arm: current, reason: !selection.length ? "No independent selection tasks; retained current version." : "No candidate improved the frozen target without regression, model mismatch or missing evidence.", comparison };
  const changes: SkillPackageChanges = {
    batchId: period.id, action: selected.action, reason: "Independent skill selection improved the frozen goal without losing a protected result.",
    evidenceIds: selected.evidenceIds, targets: selected.changes, ...(selected.rollbackOf ? { rollbackOf: selected.rollbackOf } : {}),
  };
  return { arm: selected.arm, reason: changes.reason, comparison, changes };
}

export class Evolution {
  private readonly directory: string;
  private readonly packages: SkillPackages;
  private readonly projectDirectory: string;
  private readonly hostRoot: string;
  private readonly foreignNames: () => Iterable<string>;

  constructor(agentDir: string, projectDirectory: string, foreignNames: () => Iterable<string> = () => []) {
    this.projectDirectory = projectDirectory;
    this.directory = join(projectDirectory, "evolution");
    this.hostRoot = join(agentDir, "managed-skills");
    this.packages = new SkillPackages(agentDir);
    this.foreignNames = foreignNames;
  }

  private state() { return readJson<State>(join(this.directory, "state.json")); }
  private period(id: string) { return readJson<Period>(join(this.directory, "reviews", id, "review.json")); }
  private sealed(id: string) { return readJson<Group[]>(join(this.directory, "reviews", id, "sealed.json")); }
  private candidate(id: string) { return readJson<Candidate>(join(this.directory, "candidates", id, "candidate.json")); }
  private saveState(state: State, check: () => void) { return atomicWrite(join(this.directory, "state.json"), JSON.stringify(state), check); }
  private savePeriod(period: Period, check: () => void) { return atomicWrite(join(this.directory, "reviews", period.id, "review.json"), JSON.stringify(period), check); }
  private async candidates(state: State) {
    return Promise.all(state.candidateIds.filter(id => !state.reviewedIds.includes(id)).map(async id => await this.candidate(id) ?? invalid("candidate record missing")));
  }
  private locked<T>(fn: () => Promise<T>) { return withLock(join(this.directory, "control.lock"), fn); }

  private async inventory(check: () => void, recover: boolean) {
    check();
    let inventory = await this.packages.inspect();
    if (inventory.pending && recover) {
      await this.packages.recover(check, this.foreignNames);
      inventory = await this.packages.inspect();
    }
    check();
    if (inventory.pending) invalid("another profile skill transaction is pending");
    return inventory;
  }

  private async bindings(turn: Turn, inventory: Inventory): Promise<Record<string, string>> {
    const reads = Array.isArray(turn.meta?.skillReads) ? turn.meta.skillReads : [];
    const listed = Array.isArray(turn.meta?.skillList) ? turn.meta.skillList : [];
    const matched: Record<string, string> = {};
    const known = new Set(inventory.batches.flatMap(batch => batch.targets.map(item => item.name)));
    for (const item of listed) {
      if (!known.has(item.name) || item.pathKey !== skillPathKey(join(this.hostRoot, item.name, "SKILL.md"))) continue;
      matched[`${item.inPrompt ? "visible" : "registered"}:${item.name}`] = "unknown";
    }
    const names = new Set<string>();
    for (const witness of reads) {
      if (!witness || typeof witness.eventId !== "string") continue;
      matched[witness.eventId] = "unknown";
      if (witness.kind === "read" && witness.contentSha256 && witness.name) names.add(witness.name);
    }
    for (const item of listed) if (known.has(item.name)) names.add(item.name);
    for (const name of names) {
      if (inventory.conflicts.includes(name)) continue;
      const witnesses = reads.filter(item => item?.kind === "read" && item.name === name && item.contentSha256);
      const revisions = inventory.batches.flatMap(batch => batch.targets.flatMap(target =>
        target.name === name && target.after ? [target.after] : []));
      const possible = new Map<string, string[]>();
      for (const revision of revisions) {
        const files = inventory.entries.find(pkg => pkg.digest === revision.digest)?.files ?? await this.packages.historicalFiles(revision);
        const observed = new Set<string>();
        const listing = listed.find(item => item.name === name && item.pathKey === skillPathKey(join(this.hostRoot, name, "SKILL.md")));
        if (listing) {
          const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(files["SKILL.md"]!)?.[1];
          const description = header && object(Bun.YAML.parse(header)).description;
          if (typeof description === "string" && createHash("sha256").update(description).digest("hex") === listing.descriptionSha256) {
            observed.add(`${listing.inPrompt ? "visible" : "registered"}:${name}`);
          }
        }
        for (const [path, contents] of Object.entries(files)) {
          const key = skillPathKey(join(this.hostRoot, name, path));
          const sha = createHash("sha256").update(contents).digest("hex");
          for (const item of witnesses) if (item.pathKey === key && item.contentSha256 === sha) observed.add(item.eventId);
        }
        for (const id of observed) {
          const versions = possible.get(id) ?? [];
          versions.push(revision.version);
          possible.set(id, versions);
        }
      }
      for (const [event, versions] of possible) if (versions.length === 1) matched[event] = versions[0]!;
    }
    return matched;
  }

  async prepare(stage: EvolutionStage, turns: Turn[], now: number, check: () => void = () => {}): Promise<Record<string, unknown> | null> {
    return await this.locked(async () => {
      check();
      const authorized = turns.filter(turn => turn.learn && Number.isFinite(turn.time) && turn.time <= now).sort(byTurn);
      const state = await this.state() ?? emptyState();
      if (state.firstAt === null && !authorized.length) return null;
      let changed = false;
      if (state.firstAt === null) {
        state.firstAt = authorized[0]!.time;
        state.nextAt = state.firstAt + WEEK;
        changed = true;
      }
      changed = register(state, authorized) || changed;
      if (stage === "learn") {
        let inventory: Inventory | undefined;
        const known = new Map<string, Set<string>>();
        for (const turn of authorized) {
          const groupId = state.turnGroups[turn.id]!;
          const group = state.groups[groupId]!;
          const input = safeTurn(turn);
          if (!input.incomplete) distinctEvidence(input, groupId, known);
          const prior = Object.hasOwn(state.feedback, turn.id) ? state.feedback[turn.id] : undefined;
          if (prior) {
            const originCandidates = await Promise.all(prior.candidateIds.filter(id => !state.reviewedIds.includes(id)).map(id => this.candidate(id)));
            if (!originCandidates.length) continue;
            inventory ??= await this.inventory(check, false);
            const bases = Object.fromEntries(inventory.entries.map(pkg => [pkg.name, pkg.version]));
            if (originCandidates.some(candidate => candidate && sameBase(candidate, bases))) continue;
          }
          if (input.incomplete || !input.evidence.length || group.mixed || group.role !== "search") {
            if (prior) continue;
            const bindings = turn.meta?.skillReads || turn.meta?.skillList ? await this.bindings(turn, inventory ??= await this.inventory(check, false)) : {};
            state.feedback[turn.id] = { at: turn.time, reason: input.incomplete ? "Incomplete observation; no outcome inferred." : !input.evidence.length ? "No permitted original procedural evidence." : group.mixed ? "Overlapping task groups; not used for learning or assessment." : `Reserved independent ${group.role} group; no drafting input released.`, candidateIds: [], bindings };
            changed = true;
            continue;
          }
          if (changed) await this.saveState(state, check);
          const available = inventory ??= await this.inventory(check, false);
          const current = available.entries.filter(pkg => !available.conflicts.includes(pkg.name));
          const bases = Object.fromEntries(current.map(pkg => [pkg.name, pkg.version]));
          const sharing = shareableInput(input);
          const candidates = (await this.candidates(state)).filter(candidate => sameBase(candidate, bases) &&
            (!sharing || (candidate.shareable && eligibleFiles(candidate.name, candidate.files)))).slice(-8);
          const eligible = authorized.filter(item => item.time <= turn.time);
          const search = groupTurns(state, eligible, g => g.role === "search").find(g => g.id === state.turnGroups[turn.id]);
          const validation = groupTurns(state, eligible, g => g.role === "validation").at(-1);
          const draft: DraftInput = { turn: input, current: current.map(toPackage), candidates: candidates.map(toPackage), seed: seedOf(turn.id) };
          const occupied = [...this.foreignNames(), ...available.conflicts].map(name => hash(name.toLowerCase()));
          const work: LearnWork = { mode: "learn", draft, groups: [search, validation].filter((g): g is Group => g !== undefined), bases, bindings: await this.bindings(turn, available), occupied };
          return { evolution: work };
        }
        if (changed) await this.saveState(state, check);
        return null;
      }
      if (changed) await this.saveState(state, check);
      if (state.active) {
        const period = await this.period(state.active) ?? invalid("frozen review missing");
        if (period.finished) {
          await this.finish(state, period, check);
          return null;
        }
        return this.work(period);
      }
      if (state.nextAt === null || now < state.nextAt) return null;
      const start = state.nextAt - WEEK;
      const cutoff = state.nextAt + Math.floor((now - state.nextAt) / WEEK) * WEEK;
      const id = `skill-${hash([this.projectDirectory, start, cutoff])}`;
      const existing = await this.period(id);
      if (existing) {
        state.active = id;
        await this.saveState(state, check);
        if (existing.finished) {
          await this.finish(state, existing, check);
          return null;
        }
        return this.work(existing);
      }
      const ready = (await this.candidates(state)).filter(candidate => candidate.time < cutoff);
      const groups = groupTurns(state, authorized.filter(turn => turn.time < cutoff), group =>
        group.role === "regression" || (group.firstAt >= start && (group.role === "selection" || group.role === "holdout")));
      const selection = groups.filter(group => group.role === "selection").slice(0, 3);
      const regression = groups.filter(group => group.role === "regression");
      for (const group of regression) {
        const previous = state.groups[group.id]!.assessment;
        if (!previous) continue;
        const prior = (await this.period(previous))?.tasks?.find(task => task.groupId === group.id);
        if (!prior) invalid("regression checklist missing from prior review");
        group.prior = prior;
      }
      const holdout = groups.filter(group => group.role === "holdout").slice(0, 2);
      const arms: Arm[] = [{ id: emptyArm, packages: [] }];
      const period: Period = { id, start, cutoff, seed: seedOf(id), candidateIds: [], baseline: {}, groups: [...selection, ...regression], arms, choices: [], notes: [] };
      if (ready.length || groups.length) {
        const inventory = await this.inventory(check, true);
        const previous = await Promise.all(state.publications.slice(-8).map(id => this.period(id)));
        // One shared history arm must be valid even for the earliest frozen task.
        const historyUntil = [...period.groups, ...holdout].reduce((before, group) =>
          Math.min(before, state.groups[group.id]!.firstAt), cutoff);
        const history = authorized.filter(turn => {
          const group = state.groups[state.turnGroups[turn.id]!]!;
          return turn.time < historyUntil && group.role === "search" && !group.mixed && !turn.incomplete;
        });
        this.freeze(period, ready, inventory, history, previous.filter((item): item is Period => item !== null));
      }
      if ((!period.choices.length || !selection.length) && !holdout.length) {
        period.decision = { arm: period.arms.some(arm => arm.id === baselineArm) ? baselineArm : emptyArm, reason: "No eligible package change or independent selection, and no sealed holdout sample; no model called.", comparison: [] };
        period.audit = { reason: "Transfer not verified; no sealed holdout evaluation." };
        await this.finish(state, period, check);
        return null;
      }
      await atomicWrite(join(this.directory, "reviews", id, "sealed.json"), JSON.stringify(holdout), check);
      if (!period.choices.length || !selection.length) period.decision = { arm: period.arms.some(arm => arm.id === baselineArm) ? baselineArm : emptyArm, reason: "No eligible package change or independent selection; retained current version.", comparison: [] };
      await this.savePeriod(period, check);
      state.active = id;
      await this.saveState(state, check);
      return this.work(period);
    }) ?? null;
  }

  private freeze(period: Period, ready: Candidate[], inventory: Inventory, older: Turn[], previous: Period[]) {
    const current = new Map(inventory.entries.map(pkg => [pkg.name, pkg]));
    const foreign = new Set(this.foreignNames());
    const bases = Object.fromEntries(inventory.entries.map(pkg => [pkg.name, pkg.version]));
    const blocked = (name: string) => foreign.has(name) || inventory.conflicts.includes(name);
    const options = ready.filter(candidate => {
      if (!sameBase(candidate, bases)) { period.notes.push(`${candidate.id}: stale baseline; re-draft required.`); return false; }
      if (!candidate.shareable) { period.notes.push(`${candidate.id}: project-only; sharing not authorized.`); return false; }
      if (!eligibleFiles(candidate.name, candidate.files)) { period.notes.push(`${candidate.id}: unsupported script, private material or invalid package.`); return false; }
      if (blocked(candidate.name)) { period.notes.push(`${candidate.id}: name occupied or package modified outside Dream.`); return false; }
      return true;
    });
    const seen = new Set<string>();
    const valid = options.filter(candidate => {
      const key = `${candidate.name}:${candidate.digest}`;
      if (seen.has(key) || current.get(candidate.name)?.digest === candidate.digest) return false;
      seen.add(key);
      return true;
    });
    const drafts = valid.slice(0, 4);
    const localBatches = new Set(previous.flatMap(review => review.decision?.published ?? []));
    const priorBatches = inventory.batches.filter(batch => localBatches.has(batch.batchId));
    const ownedHere = new Set(priorBatches.flatMap(batch => batch.targets.map(target => target.name)));
    const relevant = new Set(drafts.flatMap(candidate => [candidate.name, ...Object.keys(candidate.bases)]));
    for (const name of ownedHere) relevant.add(name);
    for (const name of relevant) if (blocked(name)) relevant.delete(name);
    const active = [...current.values()].filter(pkg => relevant.has(pkg.name));
    period.baseline = Object.fromEntries(active.map(pkg => [pkg.name, pkg.version]));
    if (active.length) period.arms.push({ id: baselineArm, packages: active.map(toPackage) });
    const byName = new Map<string, Candidate>();
    for (const candidate of drafts) if (!byName.has(candidate.name)) byName.set(candidate.name, candidate);
    const combinations = drafts.map(candidate => [candidate]);
    if (byName.size > 1) combinations.push([...byName.values()]);
    for (const candidates of combinations) {
      if (candidates.some(candidate => Object.keys(candidate.bases).some(blocked))) continue;
      const replace = new Map(candidates.map(candidate => [candidate.name, candidate]));
      const targets: SkillPackageChanges["targets"] = candidates.map(candidate => ({ name: candidate.name,
        family: current.get(candidate.name)?.family ?? `family-${hash(candidate.name).slice(0, 32)}`, expected: current.get(candidate.name)?.version ?? null,
        after: { files: candidate.files, digest: candidate.digest, shareable: true },
      }));
      let action: Choice["action"] = "publish";
      const priorNames = (candidate: Candidate) => [...current.values()].filter(pkg => candidate.parents.includes(revisionKey(pkg))).map(pkg => pkg.name);
      const mergedNames = candidates.length === 1 && !current.has(candidates[0]!.name) ? priorNames(candidates[0]!) : [];
      const splitParents = candidates.length >= 2 && candidates.every(candidate => !current.has(candidate.name)) ? candidates.map(priorNames) : [];
      const splitName = splitParents[0]?.length === 1 && splitParents.every(names => names.length === 1 && names[0] === splitParents[0]![0]) ? splitParents[0]![0] : undefined;
      const removed = mergedNames.length >= 2 ? mergedNames : splitName ? [splitName] : [];
      if (removed.some(name => blocked(name) || !eligibleFiles(name, current.get(name)!.files))) continue;
      if (removed.length) action = splitName ? "split" : "merge";
      for (const name of removed) {
        const item = current.get(name)!;
        targets.push({ name, family: item.family, expected: item.version, after: null });
      }
      const arm = `candidate-${hash(candidates.map(candidate => candidate.id))}`;
      const evidenceIds = [...new Set(candidates.flatMap(candidate => candidate.evidenceIds))];
      const packages = [...active.filter(pkg => !replace.has(pkg.name) && !removed.includes(pkg.name)).map(toPackage), ...candidates.map(toPackage)];
      period.arms.push({ id: arm, packages });
      period.choices.push({ arm, action, changes: targets, evidenceIds, size: candidates.reduce((count, candidate) => count + Object.keys(candidate.files).filter(path => candidate.files[path] !== current.get(candidate.name)?.files[path]).length, removed.length), draft: candidates.every(candidate => candidate.kind === "draft") });
    }
    period.candidateIds = drafts.map(candidate => candidate.id);
    const witnessed = new Set(period.groups.filter(group => group.role === "selection").flatMap(group => group.turns.flatMap(turn => turn.evidence.map(source => source.id))));
    if (active.length && active.every(pkg => ownedHere.has(pkg.name) && eligibleFiles(pkg.name, pkg.files)) && witnessed.size) {
      period.choices.push({ arm: emptyArm, action: "archive", changes: active.map(pkg => ({ name: pkg.name, family: pkg.family, expected: pkg.version, after: null })), evidenceIds: [...witnessed].slice(0, 32), size: active.length, draft: false });
    }
    for (const batch of priorBatches.slice().reverse()) {
      const review = previous.find(item => item.decision?.published === batch.batchId);
      const frozenBaseline = new Map(review?.arms.find(arm => arm.id === baselineArm)?.packages.map(pkg => [pkg.name, pkg]));
      if (!batch.targets.some(target => target.before) ||
          batch.targets.some(target => blocked(target.name) || (current.get(target.name)?.version ?? null) !== (target.after?.version ?? null))) continue;
      const restored: Package[] = [];
      for (const target of batch.targets) {
        if (!target.before) continue;
        const pkg = frozenBaseline.get(target.name);
        if (pkg?.id === revisionKey(target.before) && eligibleFiles(pkg.name, pkg.files) && skillPackageDigest(pkg.files) === target.before.digest) restored.push(pkg);
      }
      if (restored.length !== batch.targets.filter(target => target.before).length) continue;
      const names = new Set(batch.targets.map(target => target.name));
      const arm = `restore-${batch.batchId}`;
      period.arms.push({ id: arm, packages: [...active.filter(pkg => !names.has(pkg.name)).map(toPackage), ...restored] });
      period.choices.push({ arm, action: "rollback", changes: [], rollbackOf: batch.batchId, evidenceIds: [...witnessed].slice(0, 32), size: names.size, draft: false });
      break;
    }
    const history = older.flatMap(turn => originals(turn).filter(source => source.source === "user" && source.shareable && !sensitive.test(source.text)).map(source => source.text)).slice(-3);
    if (history.length) period.arms.push({ id: historyArm, packages: [], history });
    if (!period.choices.length) period.notes.push("No shareable, conflict-free complete candidate available.");
  }

  private work(period: Period): Record<string, unknown> {
    const work: ReviewWork = period.decision ? { mode: "review", periodId: period.id, phase: "resume", seed: period.seed }
      : { mode: "review", periodId: period.id, phase: "compare", seed: period.seed, arms: period.arms, groups: period.groups, ...(period.tasks ? { tasks: period.tasks } : {}) };
    return { evolution: work };
  }

  async commit(proposal: StageProposal, batch: BatchInput, snapshot: Snapshot, check: () => void, results: PythonResults = new Map()): Promise<Snapshot> {
    const work = payload(batch);
    if (work.mode !== proposal.stage || !batch.stages.includes(proposal.stage)) invalid("unexpected stage proposal");
    const committed = await this.locked(async () => {
      check();
      const state = await this.state() ?? invalid("skill clock was never initialized");
      const kind = object(proposal.value).kind;
      if (work.mode === "learn") {
        if (kind !== "learn") invalid("unexpected learning proposal");
        await this.commitLearn(state, work, results, check);
        return this.ack(snapshot);
      }
      if (state.active !== work.periodId) invalid("review is not the active frozen period");
      const period = await this.period(work.periodId) ?? invalid("frozen review missing");
      const sealed = await this.sealed(period.id) ?? invalid("sealed review record missing");
      if (kind === "plan") {
        if (period.tasks || period.decision || work.phase !== "compare") invalid("review assessment is already frozen");
        const prepared = results.get("prepare");
        period.tasks = period.groups.length ? readTasks(prepared, period.groups) : [];
        period.preparation = prepared === undefined ? undefined : { ...stats(prepared), unavailable: object(prepared).unavailable };
        await this.savePeriod(period, check);
        return this.ack(snapshot);
      }
      if (kind === "decision") {
        const overlaps = (group: Group) => state.groups[group.id]?.mixed;
        if (!period.decision) {
          if (!period.tasks) invalid("review tasks were not frozen before the decision");
          const selection = period.tasks.some(task => task.role === "selection");
          const evaluation = results.get("evaluate");
          const rows = selection ? await readOutcomes(evaluation, period.arms, period.tasks, check) : [];
          period.decision = pick(period, rows);
          if (period.groups.some(overlaps)) {
            period.decision = { arm: Object.keys(period.baseline).length ? baselineArm : emptyArm, reason: "A later overlapping input invalidated group independence; did not publish.", comparison: { discarded: rows }, conflict: "Overlapping original source groups." };
          }
          period.decision.comparison = { results: period.decision.comparison, ...stats(evaluation) };
          await this.savePeriod(period, check);
        }
        await this.publish(period, check);
        if (!sealed.length || period.decision.conflict || sealed.some(overlaps)) {
          period.audit = { reason: !sealed.length ? "Transfer not verified; no sealed holdout sample." : "Transfer not verified; version or group independence no longer matches the frozen holdout." };
          await this.finish(state, period, check);
          return this.ack(snapshot);
        }
        return this.ack(snapshot, this.holdout(period, sealed));
      }
      if (kind !== "audit" || !period.decision || (period.decision.changes && !period.decision.published && !period.decision.conflict) || !sealed.length) invalid("audit attempted before final version decision");
      const audit = results.get("holdout");
      const tasks = readTasks(audit, sealed);
      const outcomes = await readOutcomes(audit, this.holdout(period, sealed).arms, tasks, check);
      period.audit = { outcomes, ...stats(audit), unavailable: object(audit).unavailable, reason: outcomes.length ? "Audit only; the selected version was not recomputed." : "Transfer not verified; no judgeable sealed tasks." };
      await this.finish(state, period, check);
      return this.ack(snapshot);
    });
    return committed ?? invalid("another window is committing evolution state");
  }

  private ack(snapshot: Snapshot, holdout?: unknown): Snapshot {
    const { evolutionHoldout: _sealed, ...meta } = snapshot.meta;
    return { ...snapshot, meta: holdout === undefined ? meta : { ...meta, evolutionHoldout: holdout } };
  }

  private holdout(period: Period, sealed: Group[]) {
    const id = period.decision!.arm;
    return { groups: sealed, arms: period.arms.filter(arm => arm.id === emptyArm || arm.id === historyArm || arm.id === id), seed: period.seed };
  }

  private async publish(period: Period, check: () => void) {
    const decision = period.decision!;
    const changes = decision.changes;
    if (!changes || decision.published || decision.conflict) return;
    const inventory = await this.inventory(check, true);
    if (inventory.batches.some(batch => batch.batchId === changes.batchId)) {
      decision.published = changes.batchId;
    } else {
      const versions = new Map(inventory.entries.map(pkg => [pkg.name, pkg.version]));
      const names = new Set(this.foreignNames());
      if (Object.entries(period.baseline).some(([name, version]) => versions.get(name) !== version || inventory.conflicts.includes(name)) ||
          changes.targets.some(target => names.has(target.name) || inventory.conflicts.includes(target.name) || (versions.get(target.name) ?? null) !== target.expected)) {
        decision.conflict = "Frozen baseline or target ownership changed; did not publish.";
        decision.arm = Object.keys(period.baseline).length ? baselineArm : emptyArm;
      } else {
        try {
          const receipt = await this.packages.publish({ ...changes, foreignNames: this.foreignNames }, check);
          decision.published = receipt.batchId;
        } catch (error) {
          // These are pre-cutover refusals from SkillPackages. Any other error may
          // be an interrupted publication; the next run must consult its ledger.
          if (!(error instanceof Error) || !/^Skill (?:name occupied by another source|ownership or baseline conflict|rollback baseline conflict|baseline content conflict): /.test(error.message)) throw error;
          decision.conflict = error.message;
          decision.arm = Object.keys(period.baseline).length ? baselineArm : emptyArm;
        }
      }
    }
    await this.savePeriod(period, check);
  }

  private async finish(state: State, period: Period, check: () => void) {
    period.finished = true;
    await this.savePeriod(period, check);
    state.active = null;
    state.latest = period.id;
    state.nextAt = period.cutoff + WEEK;
    for (const task of period.tasks ?? []) if (task.role === "regression") state.groups[task.groupId]!.assessment = period.id;
    if (period.tasks?.some(task => task.role === "selection") && !period.decision?.conflict) state.reviewedIds.push(...period.candidateIds.filter(id => !state.reviewedIds.includes(id)));
    if (period.decision?.published && !state.publications.includes(period.id)) state.publications.push(period.id);
    await this.saveState(state, check);
  }

  private async commitLearn(state: State, work: LearnWork, results: PythonResults, check: () => void) {
    const turn = work.draft.turn;
    const current = await this.inventory(check, false);
    const knownBases = Object.fromEntries(current.entries.filter(pkg => !current.conflicts.includes(pkg.name)).map(pkg => [pkg.name, pkg.version]));
    if (!isDeepStrictEqual(knownBases, work.bases)) invalid("package baseline changed during learning; will re-draft");
    const draft = results.get("draft");
    const drafted = readDrafts(draft, work);
    const saved: Candidate[] = [];
    const group = state.groups[state.turnGroups[turn.id]!] ?? invalid("unregistered source turn");
    if (group.mixed || group.role !== "search") invalid("turn is not authorized for candidate authoring");
    const priorCandidates = new Map((await this.candidates(state)).map(candidate => [candidate.id, candidate]));
    const parents = new Map(work.draft.current.map(pkg => [pkg.id, pkg.name]));
    const bind = (item: Draft, kind: Candidate["kind"], inherited?: Candidate): Candidate => {
      const evidence = turn.evidence.filter(source => item.evidenceIds.includes(source.id));
      const users = evidence.filter(source => source.source === "user");
      const lineage = item.parentIds.flatMap(id => priorCandidates.get(id) ?? []);
      const relevant = new Set([item.name, ...item.parentIds.flatMap(id => parents.get(id) ?? []), ...lineage.flatMap(candidate => Object.keys(candidate.bases))]);
      const bases = inherited?.bases ?? Object.fromEntries([...relevant].map(name => [name, work.bases[name] ?? null]));
      const digest = skillPackageDigest(item.files);
      const id = `c-${hash([turn.id, item.name, bases, digest, kind, item.parentIds])}`;
      const shareable = (inherited?.shareable ?? (users.length > 0 && shareableInput(turn))) && lineage.every(parent => parent.shareable);
      return { id, name: item.name, files: item.files, digest, turn: turn.id, time: turn.time, parents: item.parentIds, evidenceIds: item.evidenceIds, reason: item.reason, shareable, bases, kind };
    };
    for (const item of drafted) saved.push(bind(item, "draft"));
    let search: unknown = { reason: "No focused eligible search with distinct validation tasks." };
    const preparation = results.get("prepare");
    if (shouldPrepareSearch(work, drafted)) {
      const tasks = readTasks(preparation, work.groups);
      if (hasRolePair(tasks)) {
        const searched = results.get("search");
        const value = object(searched);
        const searchEvidence = [...new Set(work.groups.flatMap(group => group.turns.flatMap(item => item.evidence.map(source => source.id))))];
        const priorVariants = new Map<string, Map<string, Candidate | Package>>([
          ["initial", new Map(saved.map(candidate => [candidate.name, candidate]))],
          [baselineArm, new Map(work.draft.current.map(pkg => [pkg.name, pkg]))],
        ]);
        for (const entry of list(value.variants)) {
          const row = object(entry);
          const variant = { id: text(row.id, 256), parentIds: ids(row.parentIds), packages: list(row.packages).map(item => {
            const pkg = object(item);
            return { id: text(pkg.id, 256), name: text(pkg.name, 64), files: readFiles(pkg.files) };
          }) } satisfies Variant;
          if (priorVariants.has(variant.id) || !variant.parentIds.length || variant.parentIds.some(parent => !priorVariants.has(parent)) || variant.packages.length !== drafted.length || new Set(variant.packages.map(pkg => pkg.name)).size !== drafted.length) invalid("invalid search variant lineage");
          const mapped = new Map<string, Candidate | Package>();
          for (const pkg of variant.packages) {
            const original = saved.find(item => item.kind === "draft" && item.name === pkg.name) ?? invalid("search changed package identity");
            const parents = variant.parentIds.map(id => priorVariants.get(id)!.get(pkg.name) ?? invalid("search variant lost parent package"));
            const digest = skillPackageDigest(pkg.files);
            const unchanged = parents.find(parent => ("digest" in parent ? parent.digest : skillPackageDigest(parent.files)) === digest);
            if (unchanged) {
              mapped.set(pkg.name, unchanged);
              continue;
            }
            const candidate = bind({ name: pkg.name, files: pkg.files, reason: safeNote(row.reason ?? value.reason), focus: "", parentIds: parents.map(parent => parent.id), evidenceIds: original.evidenceIds }, "variant", original);
            candidate.evidenceIds = [...new Set([...candidate.evidenceIds, ...searchEvidence])];
            candidate.shareable &&= work.groups.every(group => group.turns.every(shareableInput));
            saved.push(candidate);
            mapped.set(pkg.name, candidate);
          }
          priorVariants.set(variant.id, mapped);
        }
        const summarize = (rows: unknown) => list(rows).map(entry => {
          const row = object(entry);
          return { taskId: row.taskId, armId: row.armId, model: row.model, items: row.items, tokens: row.tokens };
        });
        search = { ...stats(searched), reason: safeNote(value.reason), variants: [...priorVariants.keys()].slice(2), preparation: stats(preparation),
          baseline: summarize(value.baseline), initial: summarize(value.initial),
          candidates: value.searchMetrics == null ? [] : object(value.searchMetrics).candidates,
        };
      } else search = { reason: "No judgeable separated search and validation pair.", preparation: stats(preparation) };
    }
    for (const candidate of saved) {
      if (!state.candidateIds.includes(candidate.id)) {
        await atomicWrite(join(this.directory, "candidates", candidate.id, "candidate.json"), JSON.stringify(candidate), check);
        state.candidateIds.push(candidate.id);
      }
    }
    state.feedback[turn.id] = { at: turn.time, reason: safeNote(object(draft).feedback), candidateIds: saved.map(item => item.id), bindings: work.bindings, search, ...stats(draft) };
    await this.saveState(state, check);
  }

  async weeklyUsage(start: number, cutoff: number): Promise<string> {
    const state = await this.state();
    if (!state) return "";
    const groups = new Map<string, Set<string>>();
    for (const [turnId, item] of Object.entries(state.feedback)) {
      if (item.at < start || item.at >= cutoff) continue;
      for (const [event, version] of Object.entries(item.bindings ?? {})) {
        if (/^(?:visible|registered):/.test(event)) continue;
        const tasks = groups.get(version) ?? new Set<string>();
        tasks.add(state.turnGroups[turnId]!);
        groups.set(version, tasks);
      }
    }
    return [...groups].map(([version, tasks]) =>
      `技能版本 ${version}：${tasks.size} 个任务有读取或注入记录；未证实采用和贡献。`).join("\n");
  }

  async status(): Promise<string> {
    const state = await this.state();
    if (!state) return "技能：等待首个获准轮末。";
    const last = Object.values(state.feedback).reduce((time, row) => Math.max(time, row.at), -Infinity);
    const pending = state.candidateIds.filter(id => !state.reviewedIds.includes(id)).length;
    const inventory = await this.packages.inspect();
    return [
      `技能：已记录 ${Object.keys(state.feedback).length} 轮、待审候选 ${pending}。`,
      `最近轮末：${Number.isFinite(last) ? new Date(last).toISOString() : "未完成提炼"}。`,
      `下次七日整理：${state.nextAt === null ? "未安排" : new Date(state.nextAt).toISOString()}${state.active ? "（有封存期次待完成）" : ""}。`,
      ...(inventory.pending ? [`受管技能写入待恢复：${inventory.pending}。`] : []),
      ...(inventory.conflicts.length ? [`受管技能冲突：${inventory.conflicts.join("、")}。`] : []),
    ].join("\n");
  }

  async insights(): Promise<string> {
    const state = await this.state();
    if (!state) return "尚无技能提炼记录。";
    const recent = Object.entries(state.feedback).sort(([, a], [, b]) => b.at - a.at).slice(0, 8);
    const candidates = await this.candidates(state);
    const periodId = state.active ?? state.latest;
    const period = periodId ? await this.period(periodId) : null;
    const details = period ? {
      period: period.id, start: period.start, cutoff: period.cutoff, notes: period.notes,
      taskCriteria: period.tasks?.map(task => ({ id: task.id, role: task.role, checks: task.checks.map(({ criterion: _criterion, assertion: _answer, script, ...check }) => ({ ...check, ...(script ? { path: script.path } : {}) })) })),
      decision: period.decision && { arm: period.decision.arm, reason: period.decision.reason, conflict: period.decision.conflict, comparison: period.decision.comparison, published: period.decision.published },
      holdoutAudit: period.audit ?? { reason: "未运行；期间不开放留出材料。" },
    } : null;
    return JSON.stringify({ recent, candidates: candidates.slice(-12).map(({ files, bases: _bases, ...candidate }) => ({ ...candidate, fileNames: Object.keys(files) })), review: details }, null, 2);
  }
}
