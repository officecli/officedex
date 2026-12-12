export interface DraftBody {
  section: string;
  text: string;
  source?: string;
}

export interface DraftParagraph extends DraftBody {
  id: string;
  revision: number;
  edited: boolean;
  proposal?: DraftBody | null;
}

export interface WordDraft {
  title: string;
  paragraphs: DraftParagraph[];
}
