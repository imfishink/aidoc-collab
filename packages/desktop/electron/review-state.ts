import type { ReviewDocumentFile, RevisionItem } from "@aidoc-collab/shared";

export function pendingAiSuggestions(review?: ReviewDocumentFile) {
  return review?.activeItems.filter(({ author, status }) => author === "ai" && status === "pending") ?? [];
}

export function submissionCount(reviewingAi: boolean, humanItems: RevisionItem[], rejectedCount: number) {
  return reviewingAi ? 0 : humanItems.length + rejectedCount;
}

export type SubmissionPhase = "idle" | "submitting" | "waiting_ai";

export function updateSubmissionPhase(
  phase: SubmissionPhase,
  { switched, reviewingAi, submitted }: { switched: boolean; reviewingAi: boolean; submitted: boolean },
): SubmissionPhase {
  if (switched || reviewingAi) return "idle";
  return submitted && phase === "submitting" ? "waiting_ai" : phase;
}
