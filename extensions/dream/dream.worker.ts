import type { BatchInput, Completion, Stage, WorkerCapabilities } from "./contracts.ts";
import { operateMemory } from "./phases.ts";
import type { FromWorker, ToWorker } from "./worker-client.ts";

type Request = Exclude<FromWorker, { type: "done" }>;
type RequestBody<T = Request> = T extends Request ? Omit<T, "runId" | "requestId" | "stage"> : never;
type Reply = Extract<ToWorker, { type: "reply" | "committed" }>;
let runId: string | undefined;
let cancelled = false;
let sequence = 0;
let waiting: {
  stage: Stage;
  requestId: number;
  response: Reply["type"];
  resolve: (message: Reply) => void;
  reject: (error: Error) => void;
} | undefined;

async function exchange(stage: Stage, body: RequestBody): Promise<Reply> {
  if (!runId || cancelled || waiting) throw new Error("Dream Worker 请求不能发送。");
  const requestId = ++sequence;
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  waiting = { requestId, stage, response: body.type === "proposal" ? "committed" : "reply", resolve, reject };
  postMessage({ ...body, runId, requestId, stage } satisfies FromWorker);
  return promise;
}

async function run(batch: BatchInput): Promise<void> {
  let snapshot = batch.snapshot;
  const stages: Stage[] = [];
  try {
    for (const stage of batch.stages) {
      if (cancelled) return;
      const caps: WorkerCapabilities = {
        async model(request) {
          const message = await exchange(stage, { type: "invoke", kind: "model", request });
          if (message.type !== "reply") throw new Error("模型响应类型不符。");
          return message.value as Completion;
        },
        async python(step, input) {
          const message = await exchange(stage, { type: "invoke", kind: "python", step, input });
          if (message.type !== "reply") throw new Error("Python 响应类型不符。");
          return message.value;
        },
        async propose(proposal) {
          if (proposal.stage !== stage) throw new Error("Dream Worker 提案阶段不符。");
          const message = await exchange(stage, { type: "proposal", value: proposal.value });
          if (message.type !== "committed") throw new Error("提案确认类型不符。");
          return message.snapshot;
        },
      };
      // A memory batch must not load the separate skill publication dependency graph.
      if (stage === "learn" || stage === "review") {
        const { operateEvolution } = await import("./evolution.ts");
        await operateEvolution(stage, batch, snapshot, caps);
      } else {
        let value: unknown = null;
        if (stage === "light" || stage === "deep") value = await operateMemory(stage, batch, snapshot, caps.model);
        else if (stage === "profile") {
          const { proposeProfiles } = await import("./profile.ts");
          value = await proposeProfiles(batch, caps.model);
        }
        snapshot = await caps.propose({ stage, value });
      }
      stages.push(stage);
    }
    if (!cancelled) postMessage({ type: "done", runId: batch.runId, stages } satisfies FromWorker);
  } catch (error) {
    if (!cancelled) postMessage({ type: "done", runId: batch.runId, stages, error: error instanceof Error ? error.message : "执行失败" } satisfies FromWorker);
  }
}

addEventListener("message", ({ data: message }: MessageEvent<ToWorker>) => {
  if (message.type === "run") {
    if (runId || message.runId !== message.batch.runId) throw new Error("Dream Worker 只接受一个批次。");
    runId = message.runId;
    void run(message.batch);
    return;
  }
  if (message.runId !== runId) throw new Error("Dream Worker 响应批次 ID 不符。");
  if (message.type === "cancel") {
    cancelled = true;
    waiting?.reject(new Error("Dream 批次已取消。"));
    waiting = undefined;
    return;
  }
  if (cancelled) return;
  const pending = waiting;
  if (!pending || pending.requestId !== message.requestId || pending.stage !== message.stage || pending.response !== message.type) {
    throw new Error("Dream Worker 响应的请求 ID、阶段或类型不符。");
  }
  waiting = undefined;
  pending.resolve(message);
});
