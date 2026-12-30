import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { DreamCoordinator } from "./dream.ts";

const USAGE = "/dream [nap|deep|status|reinstall|profile|report [weekly]|insights|graph [global]|undo]";
const SCOPE_ID = /^(project|global):([A-Za-z0-9][A-Za-z0-9_-]{0,95})$/;

async function openGraph(path: string, signal: AbortSignal) {
  const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  signal.throwIfAborted();
  const child = Bun.spawn([opener, path], { stdout: "ignore", stderr: "ignore", signal });
  const code = await child.exited;
  if (code !== 0 && !(process.platform === "win32" && code === 1)) throw new Error(`浏览器启动命令退出：${code}`);
}

export async function handleDream(args: string, ctx: ExtensionCommandContext, dream: DreamCoordinator): Promise<void> {
  const match = /^(\S+)(?:\s+(.*))?$/s.exec(args.trim());
  const cmd = match?.[1] ?? "deep";
  const rest = match?.[2]?.trim() ?? "";
  const out = (text: string) => ctx.ui.notify(text, "info");
  try {
    switch (cmd) {
      case "status":
        if (rest) break;
        out(await dream.status());
        return;
      case "nap":
      case "deep":
        if (rest) break;
        out(await dream.manual(cmd));
        return;
      case "reinstall":
        if (rest) break;
        out(await dream.reinstall());
        return;
      case "profile": {
        if (!rest) { out(await dream.profile()); return; }
        const change = /^(confirm|edit|forget)\s+(\S+)(?:\s+(.+))?$/s.exec(rest);
        const target = change?.[2] && SCOPE_ID.exec(change[2]);
        const action = change?.[1];
        const scope = target && target[1];
        const id = target && target[2];
        const value = change?.[3]?.trim();
        if ((scope === "project" || scope === "global") && id &&
          (action === "confirm" || action === "edit" || action === "forget") && (Boolean(value) === (action === "edit"))) {
          const saved = await dream.profileChange(scope, id, action, value, detail => ctx.ui.confirm("更改 Dream 画像", detail));
          out(saved ? `已更新 ${scope}:${id}。` : "画像未更改。");
        } else {
          out("用法：/dream profile confirm|forget <project|global>:<id>，或 /dream profile edit <project|global>:<id> <新值>");
        }
        return;
      }
      case "report": {
        if (!rest || rest === "weekly") {
          out(await dream.report(rest === "weekly"));
          return;
        }
        const strategy = /^weekly\s+(trial|keep)\s+([A-Za-z0-9_-]+)$/.exec(rest);
        const action = strategy?.[1];
        const id = strategy?.[2];
        if ((action === "trial" || action === "keep") && id) {
          const changed = await dream.strategy(action, id, detail => ctx.ui.confirm("更改 Dream 召回策略", detail));
          out(changed ? (action === "trial" ? "已开始有期限的试用。" : "已保留试用策略。") : "召回策略未更改。");
          return;
        }
        break;
      }
      case "insights":
        if (rest) break;
        out(await dream.insights());
        return;
      case "graph": {
        if (rest && rest !== "global") break;
        const { path, version } = await dream.graph(rest === "global" ? "global" : "project");
        try {
          await openGraph(path, dream.graphOpenSignal());
          out(`${path}\n来源版本：${version ?? "空库"}`);
        } catch (error) {
          out(`${path}\n来源版本：${version ?? "空库"}\n未能自动打开：${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }
      case "undo":
        if (rest) break;
        out(await dream.undo(detail => ctx.ui.confirm("撤销项目记忆批次", detail)));
        return;
    }
    out(`用法：${USAGE}`);
  } catch (error) {
    ctx.ui.notify(`Dream：${error instanceof Error ? error.message : String(error)}`, "error");
  }
}
