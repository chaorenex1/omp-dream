import { createHash, randomUUID } from "node:crypto";
import { join, normalize, relative } from "node:path";
import { logger, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { findScopedSettings, type Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { handleDream } from "./commands.ts";
import type { Gate } from "./contracts.ts";
import { DreamCoordinator, type RecallObservation } from "./dream.ts";
import { ingestTurn, skillPathKey, turnEndEntries } from "./ingest.ts";
import { openProjectMemory, projectMemory, type ProjectMemory } from "./memory.ts";
import { dreamStageSignal, watchDreamPermissions, type DreamPermissions } from "./permissions.ts";

const RECALL = "omp-dream-recall";
const TICK_MS = 60_000;
const LEARN_REVOKED = new Error("Dream 本轮学习许可已撤销。");
const AUTHORITY = {
  cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders,
  approvalRestrictions, approvalTreeSearchKey, resolveApproval, resolveApprovalFromContext,
};

interface Preparation {
  gate: Gate;
  admitted: boolean;
  skillList?: { name: string; pathKey: string; descriptionSha256: string; inPrompt: boolean }[];
  recall?: { id: string; ids: string[]; observation: RecallObservation | undefined };
}

interface Attachment {
  ctx: ExtensionContext;
  id: string;
  cwd: string;
  project: ProjectMemory;
  settings: Settings;
  coordinator: DreamCoordinator;
  permissions: DreamPermissions;
  memoryBoundary: string | undefined;
  learnBoundary: string | undefined;
  preparations: Map<string | null, Preparation>;
  timer: ReturnType<ExtensionContext["setInterval"]> | undefined;
  capture: Promise<void> | undefined;
  branchEpoch: number;
}

function allowed(gate: Gate): boolean {
  try {
    gate.check();
    return true;
  } catch {
    return false;
  }
}

export default function dream(pi: ExtensionAPI) {
  let attachment: Attachment | undefined;
  let coordinator: DreamCoordinator | undefined;
  let epoch = 0;
  let disabledReason = "当前没有已绑定的持久主会话。";

  function detach() {
    epoch++;
    const old = attachment;
    attachment = undefined;
    if (!old) return;
    old.permissions.close();
    if (old.timer !== undefined) old.ctx.clearTimer(old.timer);
    old.coordinator.close();
  }

  function current(ctx: ExtensionContext): Attachment | undefined {
    if (ctx.agent.kind !== "main" || !ctx.sessionManager.getSessionFile()) return undefined;
    const active = attachment;
    if (active && active.id === ctx.sessionManager.getSessionId() && active.cwd === ctx.cwd) return active;
  }

  function manageTimer(active: Attachment, gate: Gate) {
    if (!allowed(gate)) {
      if (active.timer !== undefined) active.ctx.clearTimer(active.timer);
      active.timer = undefined;
    } else if (active.timer === undefined) {
      const { ctx } = active;
      active.timer = ctx.setInterval(() => {
        if (current(ctx) !== active || !allowed(active.permissions.gate)) return;
        active.coordinator.tick(ctx.isIdle() && !ctx.hasPendingMessages());
      }, TICK_MS);
    }
  }

  async function bind(ctx: ExtensionContext, switched: boolean) {
    const eligible = ctx.agent.kind === "main" && ctx.sessionManager.getSessionFile();
    const settings = eligible ? findScopedSettings(ctx.cwd) : undefined;
    const previous = current(ctx);
    if (previous && settings === previous.settings) {
      if (switched) resetBranch(ctx);
      return;
    }
    detach();
    disabledReason = "当前没有已绑定的持久主会话。";
    if (!eligible) return;
    const attempt = epoch;
    const id = ctx.sessionManager.getSessionId();
    try {
      if (!settings || normalize(settings.getCwd()) !== normalize(ctx.cwd)) {
        disabledReason = "无法取得当前会话的宿主设置。";
        return;
      }
      const agentDir = settings.getAgentDir();
      const project = await projectMemory(ctx.cwd, agentDir);
      if (epoch !== attempt || ctx.sessionManager.getSessionId() !== id) return;
      if (!coordinator || coordinator.agentDir !== agentDir) coordinator = new DreamCoordinator(agentDir);
      const boundary = ctx.sessionManager.getLeafId() ?? undefined;
      const managed = join(agentDir, "managed-skills");
      function* foreignSkillNames() {
        for (const skill of ctx.skills) {
          if (relative(join(managed, skill.name, "SKILL.md"), skill.filePath) !== "") yield skill.name;
        }
      }
      const permissions = watchDreamPermissions(settings, ctx.cwd, agentDir, gate => {
        if (attachment !== active) return;
        const previous = liveGate;
        liveGate = gate;
        const leaf = ctx.sessionManager.getLeafId() ?? undefined;
        if (gate.signal !== previous.signal) active.memoryBoundary = leaf;
        if (dreamStageSignal(gate, "learn") !== dreamStageSignal(previous, "learn")) active.learnBoundary = leaf;
        if (allowed(gate) && active.project === project) {
          try {
            active.project = openProjectMemory(project);
          } catch (error) {
            detach();
            disabledReason = error instanceof Error ? error.message : String(error);
            return;
          }
        }
        manageTimer(active, gate);
        active.coordinator.setSession(active.project, gate, { initialize: false, foreignSkillNames });
      }, AUTHORITY);
      let liveGate = permissions.gate;
      const active: Attachment = {
        ctx, id, cwd: ctx.cwd, project, settings, coordinator, permissions, memoryBoundary: boundary, learnBoundary: boundary,
        preparations: new Map(), timer: undefined, capture: undefined, branchEpoch: 0,
      };
      attachment = active;
      if (allowed(liveGate)) active.project = openProjectMemory(project);
      coordinator.setSession(active.project, liveGate, { initialize: !switched, switched, foreignSkillNames });
      manageTimer(active, liveGate);
    } catch (error) {
      if (epoch !== attempt) return;
      detach();
      disabledReason = error instanceof Error ? error.message : String(error);
    }
  }

  function resetBranch(ctx: ExtensionContext) {
    const active = current(ctx);
    if (!active) return;
    const leaf = ctx.sessionManager.getLeafId() ?? undefined;
    active.memoryBoundary = leaf;
    active.learnBoundary = leaf;
    active.branchEpoch++;
    active.preparations.clear();
  }

  pi.on("session_start", async (_event, ctx) => { await bind(ctx, false); });
  pi.on("session_switch", async (_event, ctx) => { await bind(ctx, true); });
  pi.on("session_branch", async (_event, ctx) => { await bind(ctx, true); });
  pi.on("session_tree", (_event, ctx) => resetBranch(ctx));
  pi.on("session_clear", (_event, ctx) => resetBranch(ctx));
  pi.on("session_shutdown", () => { detach(); });

  pi.on("before_agent_start", async (event, ctx) => {
    const active = current(ctx);
    const query = event.prompt.trim();
    if (!active || event.reason !== "prompt" || !query || /^\/dream(?:\s|$)/i.test(query)) return;
    const leaf = ctx.sessionManager.getLeafId();
    let preparation = active.preparations.get(leaf);
    if (!preparation) {
      const gate = active.permissions.gate;
      preparation = { gate, admitted: allowed(gate) };
      active.preparations.set(leaf, preparation);
    }
    // Preserve the original permission at this anchor even when OMP retries prompt preparation.
    if (!preparation.admitted || !allowed(preparation.gate)) return;
    const visible = event.systemPrompt.join("\n");
    if (preparation.gate.learn && !dreamStageSignal(preparation.gate, "learn").aborted) {
      const managed = join(active.coordinator.agentDir, "managed-skills");
      preparation.skillList = ctx.skills.flatMap(skill => {
        if (!skill.description || relative(join(managed, skill.name, "SKILL.md"), skill.filePath) !== "") return [];
        return [{ name: skill.name, pathKey: skillPathKey(skill.filePath),
          descriptionSha256: createHash("sha256").update(skill.description).digest("hex"),
          inPrompt: visible.includes(skill.name) && visible.includes(skill.description) }];
      });
    }
    const recall = await active.coordinator.recall(query, visible);
    if (current(ctx) !== active || active.preparations.get(leaf) !== preparation || !allowed(preparation.gate)) return;
    delete preparation.recall;
    if (!recall.details) return;
    const id = randomUUID();
    preparation.recall = { id, ids: recall.ids, observation: recall.observation };
    return { message: { customType: RECALL, content: recall.details, display: false, attribution: "agent", details: { id } } };
  });

  pi.on("agent_end", async (event, ctx) => {
    const active = current(ctx);
    if (!active || event.willContinue || event.awaitingAsyncWork || !active.preparations.size) return;
    const preparations = active.preparations;
    active.preparations = new Map();
    const gate = active.permissions.gate;
    if (!allowed(gate)) return;

    // event.messages is live context, not input evidence. A branch snapshot owns stable entry IDs.
    const branch = ctx.sessionManager.getBranch();
    const end = turnEndEntries(branch);
    const final = event.messages.findLast(message => message.role === "assistant");
    if (!end || !final || end.answer.timestamp !== final.timestamp || end.answer.model !== final.model || end.answer.provider !== final.provider) return;
    let opening = preparations.get(null);
    for (let i = end.start - 1; i >= 0; i--) {
      const match = preparations.get(branch[i]!.id);
      if (!match) continue;
      opening = match;
      break;
    }
    if (!opening?.admitted || opening.gate.signal !== gate.signal) return;

    const recall = opening.recall;
    const delivered = recall && event.messages.some(message => message.role === "custom" &&
      message.customType === RECALL && (message.details as { id?: string } | undefined)?.id === recall.id)
      ? recall : undefined;
    const branchEpoch = active.branchEpoch;
    const now = Date.now();
    const memoryBoundary = active.memoryBoundary;
    const learnBoundary = active.learnBoundary;
    const preparationGate = opening.gate;
    const learnSignal = dreamStageSignal(preparationGate, "learn");
    const check = () => {
      gate.check();
      if (current(ctx) !== active || active.branchEpoch !== branchEpoch) throw new Error("Dream 会话分支已切换。");
    };
    const ingest = (learn: boolean) => ingestTurn(active.project.directory, branch, {
      sessionId: active.id, learn, now,
      ...(delivered?.observation && delivered.ids.length ? { delivery: { ids: delivered.ids, context: delivered.observation } } : {}),
      ...(learn && opening.skillList?.length ? { skillList: opening.skillList } : {}),
      ...(memoryBoundary === undefined ? {} : { memoryBoundary }),
      ...(learnBoundary === undefined ? {} : { learnBoundary }),
      check() {
        check();
        if (learn && learnSignal.aborted) throw LEARN_REVOKED;
      },
    });
    const capture = async () => {
      try {
        check();
        const learn = preparationGate.learn && gate.learn && !learnSignal.aborted;
        const turn = await ingest(learn).catch(error => {
          if (error !== LEARN_REVOKED) throw error;
          return ingest(false);
        });
        if (turn) {
          check();
          active.coordinator.afterTurn(turn, delivered?.ids ?? [], delivered?.observation);
        }
      } catch (error) {
        if (!gate.signal.aborted && current(ctx) === active && active.branchEpoch === branchEpoch) {
          logger.warn("Dream could not capture a final turn", { error: String(error) });
        }
      }
    };
    const ongoing = active.capture ? active.capture.then(capture) : capture();
    active.capture = ongoing;
    await ongoing;
    if (active.capture === ongoing) active.capture = undefined;
  });

  pi.registerCommand("dream", {
    description: "梦境记忆（/dream status、nap、deep、profile、report、insights、graph、undo、reinstall）",
    async handler(args, ctx) {
      const active = current(ctx);
      if (!active) {
        ctx.ui.notify(`Dream 已停用：${disabledReason}`, "info");
        return;
      }
      await handleDream(args, ctx, active.coordinator);
    },
  });
}
