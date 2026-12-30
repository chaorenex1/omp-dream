import { join } from "node:path";
import type { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import type { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import type { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { Gate, Stage } from "./contracts.ts";

interface Permissions {
  memory: string | null;
  learning: string | null;
  execution: string | null;
  network: boolean;
}

export interface DreamPermissions {
  readonly gate: Gate;
  close(): void;
}

// Resolve these in the extension entry: OMP's loader can give transitive imports a separate settings registry.
export interface DreamPermissionAuthority {
  cfgMemoryBackend: typeof cfgMemoryBackend;
  cfgAutolearnEnabled: typeof cfgAutolearnEnabled;
  cfgOffline: typeof cfgOffline;
  cfgToolsApproval: typeof cfgToolsApproval;
  cfgToolsApprovalMode: typeof cfgToolsApprovalMode;
  cfgToolsRestrictedFolders: typeof cfgToolsRestrictedFolders;
  resolveApproval: typeof resolveApproval;
  resolveApprovalFromContext: typeof resolveApprovalFromContext;
  approvalRestrictions: typeof approvalRestrictions;
  approvalTreeSearchKey: typeof approvalTreeSearchKey;
}

const learningStage = (stage?: Stage) => stage === "learn" || stage === "review";
const leases = new WeakMap<Gate, { learn: AbortSignal; exec: AbortSignal; assertExec(): void }>();

function readPermissions(settings: Settings, cwd: string, agentDir: string, authority: DreamPermissionAuthority): Permissions {
  const { cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, resolveApproval, resolveApprovalFromContext, approvalRestrictions, approvalTreeSearchKey } = authority;
  const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings });
  const restrictions = approvalRestrictions(settings, cwd);
  const dream = approvalTreeSearchKey(join(agentDir, "dreams"));
  const skills = approvalTreeSearchKey(join(agentDir, "managed-skills"));
  const allows = (name: string, tier: "read" | "write" | "exec", paths: string[]) =>
    resolveApproval({ name, approval: () => ({ tier }), approvalCacheTargets: () => [cwd, ...paths] }, undefined,
      approvalMode, userPolicies, undefined, restrictions).policy === "allow";
  return {
    memory: cfgMemoryBackend.get(settings) === "off" ? "宿主记忆已关闭。"
      : !allows("read", "read", [dream]) || !allows("write", "write", [dream]) || !allows("dream", "write", [dream])
        ? "宿主权限未允许 Dream 读写记忆。" : null,
    learning: !cfgAutolearnEnabled.get(settings) ? "宿主自动学习已关闭。"
      : !allows("manage_skill", "write", [dream, skills]) ? "宿主权限未允许 Dream 技能提炼。" : null,
    execution: !allows("bash", "exec", [dream]) || !allows("eval", "exec", [dream]) || !allows("dream", "exec", [dream])
      ? "宿主权限未允许 Dream 非交互执行子进程。" : null,
    // OMP's offline flag constrains provider selection, not TCP traffic. Dream must not start an inference call here.
    network: !cfgOffline.get(settings),
  };
}

export function watchDreamPermissions(
  settings: Settings, cwd: string, agentDir: string, changed: (gate: Gate) => void, authority: DreamPermissionAuthority,
): DreamPermissions {
  const { cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } = authority;
  let value = readPermissions(settings, cwd, agentDir, authority);
  let memory = new AbortController();
  let learn = new AbortController();
  let exec = new AbortController();
  let skill = AbortSignal.any([memory.signal, learn.signal]);

  const issue = (): Gate => {
    const base = memory.signal;
    const learning = skill;
    const execution = exec.signal;
    const canLearn = value.learning === null;
    const gate: Gate = {
      signal: base,
      learn: canLearn,
      get network() { return value.network && !execution.aborted; },
      check(stage) {
        base.throwIfAborted();
        if (value.memory) throw new Error(value.memory);
        if (learningStage(stage)) {
          learning.throwIfAborted();
          if (value.learning) throw new Error(value.learning);
        }
      },
    };
    leases.set(gate, {
      learn: learning,
      exec: AbortSignal.any([base, execution]),
      assertExec() {
        execution.throwIfAborted();
        if (value.execution) throw new Error(value.execution);
      },
    });
    return gate;
  };

  let gate = issue();
  const unsubscribe = settings.onEffectiveChange([
    cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders,
  ], () => {
    let next: Permissions;
    try {
      next = readPermissions(settings, cwd, agentDir, authority);
    } catch (error) {
      const reason = `无法确认 Dream 宿主权限：${error instanceof Error ? error.message : String(error)}`;
      next = { memory: reason, learning: reason, execution: reason, network: false };
    }
    const previous = value;
    value = next;
    if (previous.memory !== next.memory) {
      memory.abort(new Error(next.memory ?? "Dream 记忆权限已变更。"));
      memory = new AbortController();
    }
    if (previous.learning !== next.learning) {
      learn.abort(new Error(next.learning ?? "Dream 学习权限已变更。"));
      learn = new AbortController();
    }
    if (skill.aborted) skill = AbortSignal.any([memory.signal, learn.signal]);
    if (previous.execution !== next.execution || previous.network !== next.network) {
      exec.abort(new Error(next.execution ?? "Dream 执行或联网权限已变更。"));
      exec = new AbortController();
    }
    if (previous.memory !== next.memory || previous.learning !== next.learning ||
      previous.execution !== next.execution || previous.network !== next.network) changed(gate = issue());
  });

  return {
    get gate() { return gate; },
    close() {
      unsubscribe();
      const reason = new Error("Dream 宿主会话已结束或切换。");
      memory.abort(reason);
      learn.abort(reason);
      exec.abort(reason);
    },
  };
}

export function dreamStageSignal(gate: Gate, stage?: Stage): AbortSignal {
  return learningStage(stage) ? leases.get(gate)?.learn ?? gate.signal : gate.signal;
}

export function assertDreamExecution(gate: Gate, stage?: Stage): AbortSignal {
  gate.check(stage);
  const lease = leases.get(gate);
  if (!lease) throw new Error("无法确认 Dream 宿主执行权限。");
  lease.assertExec();
  return learningStage(stage) ? AbortSignal.any([lease.exec, lease.learn]) : lease.exec;
}
