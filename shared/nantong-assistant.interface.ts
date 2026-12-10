export interface NantongAssistantMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface NantongAssistantContext {
  scope: 'today' | 'monthly';
  start: string;
  end: string;
  total: number;
  pending: number;
  tagAnomalies: number;
  buildings: Array<{ name: string; total: number; anomalies: number }>;
  review: { state: string; reviewed: number; total: number };
}

export interface NantongAssistantChatRequest {
  messages: NantongAssistantMessage[];
  periodHint?: Pick<NantongAssistantContext, 'scope' | 'start' | 'end'>;
  context?: NantongAssistantContext;
  pagePath?: string;
  previousSourceIds?: string[];
}

export interface NantongAssistantSourceResult {
  id: string;
  title: string;
  pagePath: string;
  status: 'ok' | 'partial' | 'denied' | 'unavailable';
  readAt: string;
  note?: string;
}

export interface NantongAssistantBusinessQuery {
  question: string;
  building?: string;
  month?: string;
  year?: number;
  date?: string;
  start?: string;
  end?: string;
  keyword?: string;
  status?: string;
  page?: number;
}

export interface NantongAssistantChatResponse {
  answer: string;
  sources?: NantongAssistantSourceResult[];
}
