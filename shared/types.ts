export type Health = { ok: true };
export type ArticleStatus = 'generating' | 'complete' | 'failed';
export type TranscriptSource = 'youtube' | 'sample';
export type AccessPolicy = {
  configured: boolean;
  generationEnabled: boolean;
  limits: { articlePerMinute: number; summaryPerMinute: number; articlesPerDay: number; summariesPerDay: number };
};
export type Section = { id: string; title: string; markdown: string };
export type Summary = Record<'Who' | 'What' | 'When' | 'Where' | 'Why' | 'How', string>;
export type Article = ArticleListItem & {
  requirements: string;
  model: string;
  markdown: string;
  intro: string;
  sections: Section[];
  summaries: Record<string, Summary>;
  error: string | null;
};
export type ArticleInput = {
  source: TranscriptSource;
  url: string;
  requirements: string;
  model: string;
};
export type StreamEvent =
  | { type: 'created'; id: string }
  | { type: 'status'; message: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; article: Article }
  | { type: 'error'; message: string };

export type ArticleListItem = {
  id: string;
  url: string;
  source: TranscriptSource;
  title: string;
  status: ArticleStatus;
  createdAt: string;
};
