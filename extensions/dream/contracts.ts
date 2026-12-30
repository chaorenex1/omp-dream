export type Scope = "project" | "global";
export type Stage = "profile" | "light" | "deep" | "learn" | "review" | "weekly";
export type Kind = "candidate" | "fact" | "lesson" | "reflection" | "meta" | "profile";
export type Status = "candidate" | "active" | "disputed" | "superseded" | "archived" | "review";
export type Relation = "related_to" | "depends_on" | "solves" | "contradicts" | "derived_from" | "supersedes";

export interface Evidence {
  id: string;
  source: "user" | "tool" | "snapshot" | "assistant" | "derived";
  taskId: string;
  eventId: string;
  time: number;
  text: string;
  executionId?: string;
  derivedFrom?: string[];
  revoked?: boolean;
  // Explicit capture-time indicators; absence conveys no additional authority.
  correction?: boolean;
  profileOnly?: boolean;
  shareable?: boolean;
}

export interface Turn {
  id: string;
  sessionId: string;
  userId: string;
  assistantId: string;
  time: number;
  learn: boolean;
  evidence: Evidence[];
  incomplete?: boolean;
  meta?: Record<string, unknown>;
}

export interface Link {
  to: string;
  rel: Relation;
  verified: boolean;
  weight?: number;
  evidence?: string[];
}

export interface Entry {
  id: string;
  kind: Kind;
  status: Status;
  title: string;
  body: string;
  evidence: string[];
  conditions?: string;
  tags?: string[];
  links?: Link[];
  updatedAt?: number;
  meta?: Record<string, unknown>;
}

export interface Snapshot {
  version: string | null;
  previous: string | null;
  runId: string | null;
  stage: Stage | null;
  entries: Entry[];
  consumed: Partial<Record<Stage, string[]>>;
  suppressed: string[];
  revisions: Record<string, string>;
  meta: Record<string, unknown>;
}

export interface Inference {
  prompt: string;
  input: unknown;
  schema: Record<string, unknown>;
  identity?: boolean;
}

export interface Completion {
  value: unknown;
  model?: string;
  tokens?: number;
}

export type PythonStep = "draft" | "search" | "prepare" | "evaluate" | "holdout";
export interface BatchInput {
  runId: string;
  projectId: string;
  baseVersion: string | null;
  stages: Stage[];
  seed: number;
  now: number;
  turns: Turn[];
  snapshot: Snapshot;
  data?: Record<string, unknown>;
}

export interface StageProposal {
  stage: Stage;
  value: unknown;
}

export interface WorkerCapabilities {
  model(request: Inference): Promise<Completion>;
  python(step: PythonStep, input: unknown): Promise<unknown>;
  propose(proposal: StageProposal): Promise<Snapshot>;
}

export interface Gate {
  readonly signal: AbortSignal;
  readonly learn: boolean;
  readonly network: boolean;
  check(stage?: Stage): void;
}

export const WEEK = 168 * 60 * 60 * 1000;
export const HALF_HOUR = 30 * 60 * 1000;
