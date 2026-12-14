import type {
  BridgeSubmitHumanRequest, RejectedSuggestionFeedback, ReviewDocumentFile, RevisionItem, ReasonGroup, TrustedThreadBinding,
} from "@aidoc-collab/shared";
import type { Theme } from "./theme.js";

export interface DesktopSession {
  review: ReviewDocumentFile;
  title?: string;
  waitId?: string;
  inboxConflicts?: number;
  inboxQueued?: number;
}

export interface DesktopEvent {
  session: DesktopSession | null;
  opened: boolean;
  /** 本窗口发起的保存由 IPC 响应更新。 */
  local?: boolean;
  /** 本窗口发起的提交已写入发件箱与审阅记录。 */
  submitted?: boolean;
}

export interface DraftRequest {
  filePath: string;
  updatedAt: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
  pendingRejections?: Pick<RejectedSuggestionFeedback, "id" | "reason">[];
}

export interface ReviewDecision {
  filePath: string;
  updatedAt: string;
  ids: string[];
  status: "accepted" | "rejected";
  reason?: string;
}

export interface BindingInput {
  threadId: string;
  threadTitle?: string;
  enabled: boolean;
}

export interface BindingState {
  binding: TrustedThreadBinding | null;
  cliAvailable: boolean;
}

export interface BindingEvent {
  filePath: string;
  binding: TrustedThreadBinding | null;
}

export type T3Delivery =
  | { status: "unbound" | "disabled" | "sent" | "queued" | "answered" }
  | { status: "failed" | "uncertain"; reason: string };

export interface DesktopSubmission {
  submissionId: string;
  outboxPath: string;
  delivery: T3Delivery;
}

export interface DesktopApi {
  setTheme(theme: Theme): Promise<void>;
  current(): Promise<DesktopSession | null>;
  openFile(): Promise<DesktopSession | null>;
  saveDraft(request: DraftRequest): Promise<DesktopSession>;
  decide(request: ReviewDecision): Promise<DesktopSession>;
  submit(request: BridgeSubmitHumanRequest & { updatedAt: string }): Promise<DesktopSubmission>;
  getBinding(filePath: string): Promise<BindingState>;
  saveBinding(filePath: string, input: BindingInput | null): Promise<TrustedThreadBinding | null>;
  onBindingChange(listener: (event: BindingEvent) => void): () => void;
  onChange(listener: (event: DesktopEvent) => void): () => void;
}
