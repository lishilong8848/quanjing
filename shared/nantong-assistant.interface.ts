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
  /** 交叉互查中仅查看基准月前仍未解决或待整改的问题。 */
  legacy?: boolean;
  crossStatuses?: string[];
  proposer?: string;
  inspectionType?: '演练' | '其他' | '变更';
  /** Ordered periods and buildings explicitly requested by the user. */
  analysis?: { months: string[]; buildings: string[]; byBuilding: boolean; explain: boolean };
  purchaseTrace?: boolean;
  page?: number;
}

export interface NantongAssistantChatResponse {
  answer: string;
  sources?: NantongAssistantSourceResult[];
}
