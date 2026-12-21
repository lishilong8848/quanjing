export type RiskSourceStatus = 'fresh' | 'stale';

export type AliRiskLevel = 'ultra-low' | 'low' | 'medium' | 'high' | 'unknown';

export type AliRiskStatus =
  | 'suspended'
  | 'rectifying'
  | 'completed'
  | 'unknown';

export interface RiskDistributionItem {
  key: string;
  label: string;
  value: number;
}

export interface AliMonthlyQualityEvidence {
  name: string;
  size: number | null;
  mimeType: string;
  url: string;
}

export interface AliMonthlyQualityPersonReference {
  recordId: string;
  name: string;
}

export interface AliMonthlyQualityIssue {
  id: string;
  specialty?: string;
  /** 楼栋列可能有多个值，展示分组仅使用首个楼栋。 */
  permissionBuildings?: string[];
  month: string;
  building: string;
  item: string;
  issue: string;
  supplemental: string;
  attachments: AliMonthlyQualityEvidence[];
  images: AliMonthlyQualityEvidence[];
  responsiblePersons: AliMonthlyQualityPersonReference[];
  personMatchStatus: 'matched' | 'none' | 'ambiguous';
}

export type AliMonthlyQualitySourceStatus = 'fresh' | 'stale' | 'error';

export interface AliMonthlyQualityRating {
  id: string;
  year: string;
  month: string;
  building: string;
  grade: string;
  cumulativeAPlus: number | null;
  recent: boolean;
}

export interface AliMonthlyQualitySourceState {
  status: AliMonthlyQualitySourceStatus;
  sourceUpdatedAt: string | null;
  warning: string;
}

export interface AliMonthlyQualityDataset {
  issues: AliMonthlyQualityIssue[];
  ratings: AliMonthlyQualityRating[];
  options: {
    years: string[];
    months: string[];
    buildings: string[];
    items: string[];
  };
  sources: {
    issues: AliMonthlyQualitySourceState;
    ratings: AliMonthlyQualitySourceState;
  };
  sourceUpdatedAt: string | null;
  syncedAt: string | null;
  sourceStatus: RiskSourceStatus;
  warnings: string[];
}

export interface AliRiskIssue {
  id: string;
  canEdit?: boolean;
  building: string;
  specialty: string;
  level: AliRiskLevel;
  levelLabel: string;
  description: string;
  discoveredAt: string | null;
  dueAt: string | null;
  closedAt: string | null;
  owner: string;
  status: AliRiskStatus;
  statusLabel: string;
  overdueDays: number;
  recordedInArk: boolean;
}

export interface AliRiskInspectionDashboard {
  month: string;
  trendMonth?: string;
  summary: {
    historyTotal: number;
    unrecorded: number;
    monthlyAdded: number;
    rectificationRate: number;
    monthlyClosed: number;
  };
  severityDistribution: RiskDistributionItem[];
  statusDistribution: RiskDistributionItem[];
  issues: AliRiskIssue[];
  unresolvedIssues: AliRiskIssue[];
  overdueIssues: AliRiskIssue[];
  completionTrend: Array<{ label: string; value: number }>;
  categoryDistribution: Array<{
    label: string;
    normal: number;
    overdue: number;
  }>;
  options: {
    specialties: string[];
    levels: AliRiskLevel[];
    statuses: AliRiskStatus[];
  };
  sourceUpdatedAt: string | null;
  syncedAt: string | null;
  sourceStatus: RiskSourceStatus;
  warnings: string[];
}

export type CrossRectificationStatus =
  | 'closed'
  | 'pending'
  | 'unresolved'
  | 'verification'
  | 'unknown';

export interface CrossInspectionIssue {
  id: string;
  sourceKind?: CrossIssueKind;
  canEdit?: boolean;
  canDraftRectification?: boolean;
  inspectionItem?: string;
  issueLevel?: string;
  rectificationComplete?: boolean;
  rectificationReviewed?: boolean;
  specialty?: string;
  building: string;
  month: string;
  tag: string;
  type: string;
  description: string;
  owner: string;
  rectification: string;
  status: CrossRectificationStatus;
  createdAt: string | null;
}

export interface CrossBuildingRectification {
  building: string;
  issueCount: number;
  completedCount: number;
  unknownCount?: number;
  rate: number | null;
}

export interface CrossInspectionDashboard {
  canManageIssues?: boolean;
  selectedMonth: string;
  summary: {
    historyTotal: number;
    monthlyTotal: number;
    legacyTotal: number;
    closureRate: number | null;
  };
  buildingRectification: CrossBuildingRectification[];
  legacyIssues: CrossInspectionIssue[];
  issues: CrossInspectionIssue[];
  options: {
    buildings: string[];
    months: string[];
    types: string[];
  };
  sourceUpdatedAt: string | null;
  syncedAt: string | null;
  sourceStatus: RiskSourceStatus;
  warnings: string[];
}

export type CrossIssueKind = 'drill' | 'other' | 'change';
export type CrossIssueFieldValue = string | string[] | number | boolean | null;

export interface CrossIssueEditField {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select' | 'multiselect' | 'number' | 'date' | 'person' | 'checkbox';
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
}

export interface CrossIssueEditor {
  kind: CrossIssueKind;
  recordId?: string;
  fields: CrossIssueEditField[];
  values: Record<string, CrossIssueFieldValue>;
  revision?: string;
  warning?: string;
}

export interface CrossIssueSaveInput {
  values: Record<string, CrossIssueFieldValue>;
  revision?: string;
  targetKind?: CrossIssueKind;
  clientMutationId: string;
}

export interface AliRiskIssueEditor {
  recordId: string;
  fields: CrossIssueEditField[];
  values: Record<string, CrossIssueFieldValue>;
  revision: string;
}

export interface AliRiskIssueSaveInput {
  values: Record<string, CrossIssueFieldValue>;
  revision: string;
  clientMutationId: string;
}

export type CrossInspectionGuideSource = 'system' | 'ali' | 'environment';

export interface CrossInspectionGuide {
  id: string;
  source: CrossInspectionGuideSource;
  code: string;
  category: string;
  subcategory: string;
  item: string;
  standard: string;
  method: string;
  level: string;
  cycle: string;
  applicability: string;
}

export interface CrossInspectionGuidePage {
  items: CrossInspectionGuide[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  sourceStatus: RiskSourceStatus;
  syncedAt: string;
  warnings: string[];
}
