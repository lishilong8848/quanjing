import type { LedgerAsset } from './equipment-ledger.interface';

export interface EquipmentRepairInspection {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string;
}

export interface EquipmentRepairHistory {
  id: string;
  repairNumber: string;
  status: string;
  faultAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  fault: string;
  cause: string;
  result: string;
  parts: string;
  actions: string;
  inspectionIds?: string[];
  inspections?: EquipmentRepairInspection[];
  needsClosure?: boolean;
}

export interface EquipmentRepairInspectionCandidate extends EquipmentRepairInspection {
  building: string;
  equipment?: string;
  cause: string;
  result: string;
  linked: boolean;
  suggested: boolean;
}

export interface EquipmentRepairInspectionPage {
  items: EquipmentRepairInspectionCandidate[];
  page: number;
  totalPages: number;
  total: number;
  repairUrl: string;
}

export interface EquipmentRepairInspectionResult {
  repair: EquipmentRepairHistory;
  repairUrl: string;
  alreadyLinked: boolean;
  fieldsWritten: string[];
}

export interface EquipmentUnboundRepair {
  id: string;
  repairNumber: string;
  status: string;
  faultAt: string | null;
  deviceName: string;
  deviceCode: string;
  building: string;
  fault: string;
  needsClosure?: boolean;
}

export interface EquipmentUnboundRepairPage {
  items: EquipmentUnboundRepair[];
  page: number;
  total: number;
  totalPages: number;
}

export interface EquipmentRepairAssetCandidate {
  id: string;
  building: string;
  name: string;
  code: string;
  model: string;
  location?: string;
  serial?: string;
  suggested: boolean;
}

export interface EquipmentRepairAssetCandidatePage {
  items: EquipmentRepairAssetCandidate[];
  page: number;
  total: number;
  totalPages: number;
}

export const EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT = 50;

export type EquipmentRepairAssetBindingRequest = { repairId: string } & (
  { assetId: string; assetIds?: never } | { assetIds: string[]; assetId?: never }
);

export interface EquipmentRepairAssetBindingResult {
  repair: EquipmentRepairHistory;
  alreadyLinked: boolean;
  assetIds?: string[];
}

export interface EquipmentHistoryDevice {
  asset: LedgerAsset;
  count: number;
  completed: number;
  pending: number;
  needsClosure?: number;
  lastFaultAt: string | null;
  latestFault: string;
}

export interface EquipmentRepairCounts {
  completed: number;
  pending: number;
  needsClosure?: number;
}

export interface EquipmentHistoryDevicesState {
  status: 'loading' | 'ready' | 'error';
  refreshing: boolean;
  stale: boolean;
  updatedAt: string | null;
  devices: EquipmentHistoryDevice[];
  repairCounts?: {
    all: EquipmentRepairCounts;
    byBuilding: Record<string, EquipmentRepairCounts>;
  };
  associationIssues?: { total: number; byReason: Record<string, number> };
  error: string;
}

export interface EquipmentHistoryState {
  assetId: string;
  status: 'loading' | 'ready' | 'error';
  refreshing: boolean;
  stale: boolean;
  updatedAt: string | null;
  items: EquipmentRepairHistory[];
  error: string;
}
