/** Lifecycle state for one task submitted through the Harness Web service. */
export type RunStatus = "running" | "succeeded" | "failed" | "cancelled";

/** Lifecycle state for a local Harness Web service. */
export type ServiceStatus = "starting" | "running" | "stopped" | "failed";

/** Public state of one local Harness Web service. */
export interface ServiceSnapshot {
  serviceId: string;
  workspace: string;
  status: ServiceStatus;
  webUrl: string | null;
  browserOpened: boolean;
  browserError: string | null;
  startedAt: string;
  stoppedAt: string | null;
  processId: number | null;
  logTail: string;
}

/** Public state returned to MCP clients for one visible Web session task. */
export interface RunSnapshot {
  runId: string;
  serviceId: string;
  sessionId: string;
  sessionReused: boolean;
  task: string;
  workspace: string;
  webUrl: string;
  status: RunStatus;
  cancelRequested: boolean;
  startedAt: string;
  finishedAt: string | null;
  assistantText: string;
  lastEventSeq: number;
  error: string | null;
  sessionDeleted: boolean;
  deleteError: string | null;
  sessionArchived: boolean;
  /** 归档或后续工作区清理失败的原因，不改变任务成功状态。 */
  archiveError: string | null;
}

/** Inputs needed to start a visible Harness task. */
export interface StartRunInput {
  task: string;
  workspace: string;
  sessionId?: string | undefined;
  openBrowser?: boolean | undefined;
}

/** Inputs needed to start or reuse a local Harness Web service. */
export interface StartServiceInput {
  workspace: string;
  openBrowser?: boolean | undefined;
}
