export type DocumentReviewLocation =
  | { kind: "word"; paragraph: number }
  | { kind: "slides"; slide: number; shapeId: string; shape: string }
  | { kind: "sheet"; sheet: string; address: string };

export interface DocumentReviewItem {
  id: string;
  location: DocumentReviewLocation;
  before: string;
  after: string;
  beforeVersion: string;
  afterVersion: string;
  status: "pending" | "accepted" | "rejected" | "kept";
  comments: Array<{ id: string; text: string; at: number }>;
}

export interface DocumentReview {
  fileId: string;
  version: string | null;
  items: DocumentReviewItem[];
  conflict?: { itemId: string; text?: string; location?: DocumentReviewLocation; observation?: string };
  fileChanged?: boolean;
}

export type DocumentReviewDecision =
  | { action: "accept" | "reject" | "undo" }
  | { action: "keep-current"; version: string }
  | { action: "apply-proposal"; version: string; observation: string }
  | { action: "comment"; text: string };
