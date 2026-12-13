import type { ReviewDocumentFile, RevisionItem } from "@aidoc-collab/shared";

export function pendingAiSuggestions(review?: ReviewDocumentFile) {
  return review?.activeItems.filter(({ author, status }) => author === "ai" && status === "pending") ?? [];
}

export function submissionCount(reviewingAi: boolean, humanItems: RevisionItem[], rejectedCount: number) {
  return reviewingAi ? 0 : humanItems.length + rejectedCount;
}
