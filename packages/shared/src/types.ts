export type AuthorRole = "human" | "ai";
export type GroupColorToken = "orange" | "cyan" | "violet" | "amber" | "emerald";
export type RevisionKind = "edit" | "delete" | "insert" | "comment";
export type RevisionStatus = "pending" | "accepted" | "rejected";
export type HumanFeedbackStatus = "accepted" | "modified" | "rejected";
export type ReviewRoundStatus = "open" | "submitted" | "superseded";

export const GROUP_COLOR_PALETTE = {
  orange: "#FF8D24",
  cyan: "#4CC2CC",
  violet: "#BFA1F2",
  amber: "#EAC16A",
  emerald: "#58C9A2",
} as const satisfies Record<GroupColorToken, string>;

export interface QuoteAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  blockIndex?: number;
}

export interface ReasonGroup {
  id: string;
  label: string;
  color: GroupColorToken;
  author: AuthorRole;
  title: string;
  reason: string;
  humanFeedback?: {
    status: HumanFeedbackStatus;
    message: string;
    refItemIds?: string[];
  };
  createdAt: string;
}

export interface RevisionItem {
  id: string;
  groupId?: string;
  author: AuthorRole;
  kind: RevisionKind;
  anchor: QuoteAnchor;
  originalText: string;
  proposedText: string;
  note?: string;
  status: RevisionStatus;
  createdAt: string;
}

export interface VersionSnapshot {
  id: string;
  label: string;
  author: AuthorRole;
  createdAt: string;
  markdown: string;
  summary: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
}

export interface RejectedSuggestionFeedback {
  id: string;
  itemId: string;
  groupId?: string;
  groupTitle?: string;
  originalText: string;
  proposedText: string;
  reason: string;
  rejectedAt: string;
}

export interface ReviewDocumentFile {
  schemaVersion: 1;
  documentPath: string;
  currentVersionId: string;
  updatedAt: string;
  versions: VersionSnapshot[];
  activeGroups: ReasonGroup[];
  activeItems: RevisionItem[];
  sessionId?: string;
  activeRoundId?: string;
  processedRequestIds?: string[];
  submissions?: ReviewSubmissionRecord[];
  latestSubmissionId?: string;
  pendingRejections?: RejectedSuggestionFeedback[];
}

export interface HumanSubmissionItems {
  changes: RevisionItem[];
  comments: RevisionItem[];
}

export interface HumanSubmissionGroup extends HumanSubmissionItems {
  group: ReasonGroup;
}

export interface HumanSubmissionSummary {
  documentPath: string;
  versionId: string;
  markdown: string;
  groups: HumanSubmissionGroup[];
  ungrouped: HumanSubmissionItems;
  rejectedSuggestions?: RejectedSuggestionFeedback[];
}

export interface ReviewSubmissionRecord {
  readonly submissionId: string;
  readonly sessionId: string;
  readonly roundId: string;
  readonly documentPath: string;
  readonly baseVersionId: string;
  readonly baseMarkdownHash: string;
  readonly submittedAt: string;
  readonly note?: string;
  readonly submission: HumanSubmissionSummary;
}
