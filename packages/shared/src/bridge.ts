import type {
  HumanSubmissionSummary,
  ReasonGroup,
  ReviewDocumentFile,
  RevisionItem,
} from "./types.js";

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_ROUTES = {
  health: "/health",
  openSession: "/api/session/open",
  pushAi: "/api/session/push-ai",
  state: "/api/session/state",
  submitHuman: "/api/session/submit-human",
  websocket: "/ws",
} as const;

export const BRIDGE_AUTH_SCHEME = "Bearer";

export function electronSandboxArgs(): string[] {
  return process.platform === "linux"
    && (process.env.CI === "true" || process.env.AIDOC_ELECTRON_NO_SANDBOX === "1")
    ? ["--no-sandbox"] : [];
}

export interface BridgeDiscoveryInfo {
  port: number;
  token: string;
  pid: number;
  updatedAt: string;
}

export function getBridgeDiscoveryPath(homeDirectory?: string): string {
  // 在调用时加载 Node 模块，让桌面渲染进程也能从共享入口导入其他成员。
  const path = process.getBuiltinModule("node:path");
  const os = process.getBuiltinModule("node:os");
  return path.join(homeDirectory ?? os.homedir(), ".aidoc-collab", "bridge.json");
}

export interface BridgeHealthResponse {
  ok: true;
}

export interface BridgeOpenSessionRequest {
  filePath: string;
  title?: string;
  waitId?: string;
  t3ThreadId?: string;
  t3ThreadTitle?: string;
}

export interface BridgeOpenSessionResponse {
  ok: true;
  filePath: string;
  waitId?: string;
  t3Bound: boolean | null;
  review: ReviewDocumentFile;
}

export interface BridgePushAiRequest {
  filePath: string;
  requestId?: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
  summary?: string;
}

export interface BridgePushAiResponse {
  ok: true;
  review: ReviewDocumentFile;
}

export interface BridgeStateQuery {
  filePath: string;
}

export interface BridgeStateResponse {
  ok: true;
  review: ReviewDocumentFile;
}

export interface BridgeSubmitHumanRequest {
  filePath: string;
  waitId?: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
  note?: string;
}

export interface BridgeHumanSubmission {
  filePath: string;
  waitId?: string;
  note?: string;
  submission: HumanSubmissionSummary;
}

export interface BridgeSubmitHumanResponse extends BridgeHumanSubmission {
  ok: true;
}

export interface BridgeErrorResponse {
  ok: false;
  error: string;
}

export type BridgeWsEvent =
  | { type: "state_updated"; filePath: string; review: ReviewDocumentFile }
  | ({ type: "human_submitted" } & BridgeHumanSubmission)
  | { type: "session_opened"; filePath: string; waitId?: string }
  | { type: "ping" }
  | { type: "pong" };
