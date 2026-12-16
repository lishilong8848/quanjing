import type { InventoryMovementOptionItem, InventoryNewItemInput } from './inventory-management.interface';
import type { PurchaseApplicationItemInput, PurchaseApplicationSharedInput } from './purchase-application.interface';

export const REPAIR_PARTS_SCOPES = ['A', 'B', 'C', 'D', 'E', 'H', '110'] as const;
export type RepairPartsScope = typeof REPAIR_PARTS_SCOPES[number];
export type RepairPartsSource = 'stock' | 'borrow' | 'purchase';
export type RepairPartsDocument = 'outbound' | 'inbound' | 'borrow' | 'purchase';

// Only render the actions returned for this user. Never infer permissions from status.
export type RepairPartsOp =
  | 'accept' | 'bind' | 'outbound' | 'approve-outbound' | 'reject-outbound' | 'confirm-outbound' | 'inbound'
  | 'borrow' | 'report-return' | 'extend' | 'confirm-receipt' | 'cancel-borrow'
  | 'purchase' | 'approve-purchase' | 'reject-purchase' | 'start-purchase' | 'order' | 'receive'
  | 'prepare-category' | 'purchase-inbound';

export interface RepairPartLineInput {
  source: RepairPartsSource;
  quantity: number;
  sourceScope?: RepairPartsScope; // 借出楼栋
  assignee?: string; // options.assignees[].id
  inventoryRecordId?: string;
  catalogRecordId?: string;
}

export interface RepairPartLine extends RepairPartLineInput {
  id: string;
  assigneeName?: string;
  recordId?: string;
  taskId?: string;
  status: string;
  actions: RepairPartsOp[];
  used: number;
  documents?: Partial<Record<RepairPartsDocument, string>>;
  revision?: string; // 归还或撤销版本
  cancelRevision?: string;
  preparedCatalogRecordId?: string;
  generatedSku?: string;
  responsibilityGeneration?: number;
  purchaseQuantity?: number;
  /** Purchase choice from the original application. Missing means unverified. Follow actions for the A-building exception. */
  immediateOutbound?: boolean;
  message?: string;
}

export interface RepairPart {
  id: string;
  repairId: string;
  followupId: string;
  scope: RepairPartsScope;
  specialty: string;
  name: string;
  specification: string;
  sku: string;
  unit: string;
  quantity: number;
  used: number;
  version: number;
  status: string;
  lines: RepairPartLine[];
}

export interface RepairPartsContext {
  scope: RepairPartsScope;
  repairId?: string;
  followupId?: string;
}

// Raw Base64 only, no data URL. Applies to both browser POST routes and the signed relay.
export const REPAIR_PARTS_FILE_LIMITS = {
  perGroup: 5, perFileBytes: 20 * 1024 * 1024, inboundPhotoBytes: 8 * 1024 * 1024,
  totalBytes: 40 * 1024 * 1024, jsonBytes: 56 * 1024 * 1024,
} as const;
export interface RepairPartsFile { name: string; mimeType: string; base64: string }
export interface RepairPartsPayload {
  // bind uses a candidate's kind + recordId. The server allocates the line quantity.
  kind?: RepairPartsDocument;
  recordId?: string;
  catalogRecordId?: string;
  inventoryRecordId?: string;
  occurredAt?: string;
  reason?: string;
  requiresReturn?: boolean;
  expectedReturnAt?: string;
  returnedAt?: string;
  revision?: string;
  newItem?: InventoryNewItemInput;
  preparedCatalogRecordId?: string;
  generatedSku?: string;
  responsibilityGeneration?: number;
  // purchase uses the normal single-item application. Identity and quantity are server-owned.
  shared?: Partial<PurchaseApplicationSharedInput>;
  item?: Partial<PurchaseApplicationItemInput>;
  purchaseMethod?: '综合采购' | '需求自采' | '需求自采（楼内）';
  actualQuantity?: number;
  actualAmount?: number;
  note?: string;
  receiptTime?: number;
  inboundPhotos?: RepairPartsFile[];
  paymentAttachments?: RepairPartsFile[];
  receiptPhotos?: RepairPartsFile[];
  invoices?: RepairPartsFile[];
  comparisonAttachments?: RepairPartsFile[];
}

export type RepairPartsCommand = RepairPartsContext & (
  | { action: 'list'; ifRevision?: string }
  | { action: 'todos'; scopes?: RepairPartsScope[] } // Omitted means [scope]. Include scope in any explicit subset.
  | { action: 'options'; source: RepairPartsSource; query?: string; sourceScope?: RepairPartsScope;
      specialty?: string; lineId?: string; partId?: string }
  | { action: 'create'; repairId: string; followupId: string; specialty: string; name: string;
      specification: string; sku: string; unit: string; quantity: number; lines: RepairPartLineInput[]; mutationId: string }
  | { action: 'act'; partId: string; lineId: string; version: number; op: RepairPartsOp;
      payload: RepairPartsPayload; mutationId: string }
  | { action: 'candidates'; partId: string; lineId: string; query?: string; kind?: RepairPartsDocument }
);

export interface RepairPartsEnvelope {
  tableId: string;
  recordId: string;
  scopes: RepairPartsScope[];
  timestamp: number;
  nonce: string;
  command: RepairPartsCommand;
}

export interface RepairPartsList {
  revision: string;
  items: RepairPart[];
  permissions: string[];
  /** Only true for a matching ifRevision. Keep the previous items in that case. */
  unchanged?: true;
}
export interface RepairPartsOptions {
  items: InventoryMovementOptionItem[];
  assignees: { id: string; name: string }[];
  locations?: { recordId: string; name: string }[];
}
export interface RepairPartsCandidate {
  kind: RepairPartsDocument;
  recordId: string;
  label: string;
  availableQuantity: number;
}
export type RepairPartsTodo = Pick<RepairPart, 'id' | 'scope' | 'name' | 'repairId' | 'followupId' | 'specialty' | 'version'> & {
  count: number; // Number of lines this person can accept, not the material quantity.
};
export interface RepairPartsResults {
  todos: {
    items: RepairPartsTodo[];
    revision: string;
    /** Native Panorama only. Opaque change signal for visible business rows, independent of pending assignments. */
    changeRevision?: string;
  };
  list: RepairPartsList;
  options: RepairPartsOptions;
  create: { item: RepairPart };
  act: { item: RepairPart };
  candidates: { items: RepairPartsCandidate[] };
}
export type RepairPartsResponse<A extends keyof RepairPartsResults = keyof RepairPartsResults> =
  { ok: true; data: RepairPartsResults[A] };
