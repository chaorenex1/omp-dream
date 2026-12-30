import type { BatchInput, Inference, PythonStep, Snapshot, Stage, WorkerCapabilities } from "./contracts.ts";

export type ToWorker =
  | { type: "run"; runId: string; batch: BatchInput }
  | { type: "reply"; runId: string; requestId: number; stage: Stage; value: unknown }
  | { type: "committed"; runId: string; requestId: number; stage: Stage; snapshot: Snapshot }
  | { type: "cancel"; runId: string };

export type FromWorker =
  | { type: "invoke"; runId: string; requestId: number; stage: Stage; kind: "model"; request: Inference }
  | { type: "invoke"; runId: string; requestId: number; stage: Stage; kind: "python"; step: PythonStep; input: unknown }
  | { type: "proposal"; runId: string; requestId: number; stage: Stage; value: unknown }
  | { type: "done"; runId: string; stages: Stage[]; error?: string };

type Request = Exclude<FromWorker, { type: "done" }>;
type Response = Extract<ToWorker, { type: "reply" | "committed" }>;
const MODEL_BUDGET: Record<Stage, number> = { profile: 1, light: 1, deep: 2, learn: 0, review: 0, weekly: 0 };
const BATCH_MS = 900_000;
const PLAN: Record<string, true> = { profile: true, light: true, deep: true, "light,deep": true, learn: true, review: true, weekly: true };

export async function runWorker(batch: BatchInput, caps: WorkerCapabilities, signal: AbortSignal, abortBatch?: (reason: Error) => void): Promise<void> {
  signal.throwIfAborted();
  if (!batch.runId || batch.baseVersion !== batch.snapshot.version || !Object.hasOwn(PLAN, batch.stages.join(","))) throw new Error("无效的 Dream 批次计划。");
  const worker = new Worker(new URL("./dream.worker.ts", import.meta.url), { name: `dream:${batch.runId}` });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const seen = new Map<number, { signature: string; result: Promise<Response> }>();
  const steps = new Set<PythonStep>();
  let pending: Promise<Response> | undefined;
  let closing = false;
  let cursor = 0;
  let models = 0;
  let review: "initial" | "planned" | "sealed" = "initial";
  let sequence = 0;
  const timer = setTimeout(() => fail(new Error("Dream 批次超时。")), BATCH_MS);

  function close(): void {
    closing = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    worker.terminate();
  }

  function fail(reason: unknown): void {
    if (closing) return;
    const error = reason instanceof Error ? reason : new Error("Dream 批次已取消或 Worker 异常退出。");
    const active = pending;
    closing = true;
    try {
      worker.postMessage({ type: "cancel", runId: batch.runId } satisfies ToWorker);
    } catch {
      // A worker that already exited cannot receive the notification.
    }
    close();
    abortBatch?.(error);
    if (active) void active.then(() => reject(error), () => reject(error));
    else reject(error);
  }

  const abort = () => fail(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  worker.addEventListener("error", event => {
    event.preventDefault();
    fail(new Error(`Dream Worker 异常：${event.message || "未收到错误详情"}`));
  });
  worker.addEventListener("messageerror", () => fail(new Error("Dream Worker 消息无法解码。")));
  worker.addEventListener("close", () => fail(new Error("Dream Worker 未发送 Done 就退出。")));

  async function dispatch(message: Request, stage: Stage): Promise<Response> {
    signal.throwIfAborted();
    if (closing) throw new Error("Dream 批次已关闭。");
    const address = { runId: message.runId, requestId: message.requestId, stage };
    if (message.type === "proposal") {
      const value = message.value;
      const kind = stage === "review" && value && typeof value === "object" && "kind" in value ? value.kind : undefined;
      if (stage === "review") {
        const allowed = review === "sealed" ? kind === "audit" && steps.has("holdout")
          : kind === "decision" || (kind === "plan" && review === "initial" && !steps.has("evaluate"));
        if (!allowed) throw new Error("技能整理提案不在已获准的阶段。");
      }
      const snapshot = await caps.propose({ stage, value });
      signal.throwIfAborted();
      if (kind === "plan") {
        review = "planned";
      } else if (kind === "decision" && snapshot.meta.evolutionHoldout != null) {
        review = "sealed";
      } else {
        cursor += 1;
        models = 0;
      }
      return { type: "committed", ...address, snapshot };
    }
    if (message.kind === "model") {
      if (++models > MODEL_BUDGET[stage]) throw new Error("本阶段模型调用预算已用尽或调用类型不符。");
      return { type: "reply", ...address, value: await caps.model(message.request) };
    }
    if (message.kind !== "python") throw new Error("Dream Worker 调用类型无效。");
    const { step } = message;
    const allowed = stage === "learn" ? step === "draft" || (steps.has("draft") && (step === "search" || (step === "prepare" && !steps.has("search"))))
      : stage === "review" && (review === "sealed" ? step === "holdout" :
        step === "evaluate" || (review === "initial" && step === "prepare" && !steps.has("evaluate")));
    if (!allowed || steps.has(step)) throw new Error("不允许当前阶段执行该 Python 步骤。");
    steps.add(step);
    return { type: "reply", ...address, value: await caps.python(step, message.input) };
  }

  function reply(response: Response): void {
    if (!closing && !signal.aborted) worker.postMessage(response);
  }

  worker.addEventListener("message", ({ data: message }: MessageEvent<FromWorker>) => {
    if (closing) return;
    try {
      signal.throwIfAborted();
      if (!message || message.runId !== batch.runId) throw new Error("Dream Worker 批次 ID 不匹配。");
      if (message.type === "done") {
        if (message.error !== undefined) throw new Error(`Dream Worker：${message.error}`);
        if (pending || cursor !== batch.stages.length || message.stages.join(",") !== batch.stages.join(",")) {
          throw new Error("Dream Worker 未完成全部阶段和提交确认。");
        }
        close();
        resolve();
        return;
      }
      if ((message.type !== "invoke" && message.type !== "proposal") || !Number.isSafeInteger(message.requestId) || message.requestId <= 0) throw new Error("Dream Worker 请求无效。");
      const signature = JSON.stringify(message);
      const previous = seen.get(message.requestId);
      if (previous) {
        if (previous.signature !== signature) throw new Error("Dream Worker 重用了请求 ID，但请求内容不同。");
        if (!pending) void previous.result.then(reply).catch(fail);
        return;
      }
      const stage = batch.stages[cursor];
      if (pending || !stage || message.stage !== stage || message.requestId !== sequence + 1) throw new Error("Dream Worker 请求的阶段或顺序不匹配。");
      sequence = message.requestId;
      const result = Promise.resolve().then(() => dispatch(message, stage));
      pending = result;
      seen.set(message.requestId, { signature, result });
      void result.then(response => {
        pending = undefined;
        reply(response);
      }).catch(fail);
    } catch (error) {
      fail(error);
    }
  });

  try {
    signal.throwIfAborted();
    worker.postMessage({ type: "run", runId: batch.runId, batch } satisfies ToWorker);
  } catch (error) {
    fail(error);
  }
  await promise;
}
