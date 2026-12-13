import type { BridgeSubmitHumanRequest, ReviewDocumentFile, RevisionItem, ReasonGroup } from "@aidoc-collab/shared";

export interface DesktopSession {
  review: ReviewDocumentFile;
  title?: string;
  waitId?: string;
}

export interface DesktopEvent {
  session: DesktopSession | null;
  opened: boolean;
  /** 本窗口发起的保存由 IPC 响应更新。 */
  local?: boolean;
}

export interface DraftRequest {
  filePath: string;
  updatedAt: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
}

export interface ReviewDecision {
  filePath: string;
  updatedAt: string;
  ids: string[];
  status: "accepted" | "rejected";
}

export interface DesktopApi {
  current(): Promise<DesktopSession | null>;
  openFile(): Promise<DesktopSession | null>;
  saveDraft(request: DraftRequest): Promise<DesktopSession>;
  decide(request: ReviewDecision): Promise<DesktopSession>;
  submit(request: BridgeSubmitHumanRequest & { updatedAt: string }): Promise<DesktopSession>;
  onChange(listener: (event: DesktopEvent) => void): () => void;
}
