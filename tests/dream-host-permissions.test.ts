import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { assertDreamExecution, dreamStageSignal, watchDreamPermissions } from "../extensions/dream/permissions.ts";

const cwd = join(tmpdir(), "omp-dream-fixture-workspace");
const agentDir = join(tmpdir(), "omp-dream-fixture-agent");
const authority = {
  cfgMemoryBackend, cfgAutolearnEnabled, cfgOffline, cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders,
  approvalRestrictions, approvalTreeSearchKey, resolveApproval, resolveApprovalFromContext,
};

function settings() {
  return Settings.isolated({ "memory.backend": "local", "autolearn.enabled": true, "tools.approvalMode": "yolo" });
}

test("learning revocation is synchronous and does not revoke unrelated memory or its execution", () => {
  const native = settings();
  const permissions = watchDreamPermissions(native, cwd, agentDir, () => {}, authority);
  try {
    const first = permissions.gate;
    const model = assertDreamExecution(first);
    const skill = assertDreamExecution(first, "learn");
    cfgMemoryBackend.override(native, "hindsight");
    expect(first.signal.aborted).toBe(false);
    cfgAutolearnEnabled.override(native, false);
    expect(skill.aborted).toBe(true);
    expect(model.aborted).toBe(false);
    first.check("deep");
    expect(() => first.check("learn")).toThrow();
    expect(permissions.gate.learn).toBe(false);
    cfgAutolearnEnabled.override(native, true);
    permissions.gate.check("learn");
    expect(() => first.check("learn")).toThrow();

    const reopened = permissions.gate;
    cfgMemoryBackend.override(native, "off");
    expect(model.aborted).toBe(true);
    expect(() => permissions.gate.check()).toThrow(/记忆已关闭/);
    cfgMemoryBackend.override(native, "local");
    permissions.gate.check();
    expect(() => reopened.check()).toThrow();
  } finally {
    permissions.close();
  }
});

test("native approval policies and offline mode independently revoke process permissions", () => {
  const native = settings();
  const permissions = watchDreamPermissions(native, cwd, agentDir, () => {}, authority);
  try {
    const open = permissions.gate;
    const skill = dreamStageSignal(open, "learn");
    const process = assertDreamExecution(open);
    cfgToolsApprovalMode.override(native, "write");
    expect(process.aborted).toBe(true);
    expect(dreamStageSignal(permissions.gate, "learn")).toBe(skill);
    permissions.gate.check("weekly");
    expect(() => assertDreamExecution(permissions.gate)).toThrow(/非交互执行/);

    cfgToolsApprovalMode.override(native, "yolo");
    cfgToolsApproval.override(native, { bash: "deny" });
    expect(() => assertDreamExecution(permissions.gate)).toThrow(/非交互执行/);
    cfgToolsApproval.override(native, {});
    const network = assertDreamExecution(permissions.gate);
    cfgOffline.override(native, true);
    expect(network.aborted).toBe(true);
    expect(open.network).toBe(false);
    expect(permissions.gate.network).toBe(false);
    expect(assertDreamExecution(permissions.gate, "learn").aborted).toBe(false);
    expect(dreamStageSignal(permissions.gate, "learn")).toBe(skill);
    cfgOffline.override(native, false);
    expect(permissions.gate.network).toBe(true);
    expect(network.aborted).toBe(true);
  } finally {
    permissions.close();
  }
});

test("native restricted folders, explicit denies and shutdown fail closed without granting again", () => {
  const native = settings();
  let changed = 0;
  const permissions = watchDreamPermissions(native, cwd, agentDir, () => { changed++; }, authority);
  try {
    const first = permissions.gate;
    const process = assertDreamExecution(first, "learn");
    cfgToolsRestrictedFolders.override(native, [join(agentDir, "managed-skills")]);
    expect(process.aborted).toBe(true);
    permissions.gate.check("deep");
    expect(() => permissions.gate.check("learn")).toThrow(/技能提炼/);
    cfgToolsRestrictedFolders.override(native, [join(agentDir, "dreams", "projects", "restricted")]);
    expect(() => permissions.gate.check()).toThrow(/读写记忆/);
    cfgToolsRestrictedFolders.override(native, []);
    cfgToolsApproval.override(native, { write: "prompt" });
    expect(() => permissions.gate.check()).toThrow(/读写记忆/);
    cfgToolsApproval.override(native, {});
    const live = permissions.gate;
    const running = assertDreamExecution(live);
    permissions.close();
    expect(running.aborted).toBe(true);
    expect(() => live.check()).toThrow(/会话已结束/);
    const before = changed;
    cfgMemoryBackend.override(native, "off");
    expect(changed).toBe(before);
  } finally {
    permissions.close();
  }
});
