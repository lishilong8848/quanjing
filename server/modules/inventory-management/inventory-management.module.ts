import { HttpModule } from '@nestjs/axios';
import { InventoryLedgerDeletionController } from './inventory-ledger-deletion.controller';
import { InventoryLedgerDeletionService } from './inventory-ledger-deletion.service';
import { InventoryLedgerDeletionStore } from './inventory-ledger-deletion.store';
import { Module } from '@nestjs/common';
import { PurchaseInventoryModule } from '../purchase-inventory/purchase-inventory.module';
import { InventoryManagementController } from './inventory-management.controller';
import { InventoryRecordEditController } from './inventory-record-edit.controller';
import { InventoryRecordEditService } from './inventory-record-edit.service';
import { InventoryManagementService } from './inventory-management.service';
import { InventoryInboundTaskLedgerStore } from './inventory-inbound-task-ledger.store';
import { InventoryInboundTaskService } from './inventory-inbound-task.service';
import { InventoryInboundNameApprovalService } from './inventory-inbound-name-approval.service';
import { InventoryInboundPhotoService } from './inventory-inbound-photo.service';
import { InventoryMovementCommandService } from './inventory-movement-command.service';
import { InventoryBorrowService } from './inventory-borrow.service';
import { InventoryBorrowReturnService } from './inventory-borrow-return.service';
import { InventoryBorrowCancellationService } from './inventory-borrow-cancellation.service';
import { InventoryBorrowStore } from './inventory-borrow.store';
import { InventoryBorrowNoticeService } from './inventory-borrow-notice.service';
import { InventoryMovementDeletionService } from './inventory-movement-deletion.service';
import { InventoryMovementDeletionTaskLedgerStore } from './inventory-movement-deletion-task-ledger.store';
import { InventoryMovementOperationCoordinator } from './inventory-movement-operation-coordinator';
import { InventoryOutboundWorkflowService } from './inventory-outbound-workflow.service';
import { InventoryOutboundTaskLedgerStore } from './inventory-outbound-task-ledger.store';
import { InventoryWorkflowGateway } from './inventory-workflow.gateway';
import { InventoryWorkflowScheduler } from './inventory-workflow.scheduler';
import { InventoryWorkflowService } from './inventory-workflow.service';
import { InventoryWorkflowStore } from './inventory-workflow.store';
import { PurchaseInboundConfirmationService } from './purchase-inbound-confirmation.service';
import { PurchaseInboundCategoryTaskLedgerStore } from './purchase-inbound-category-task-ledger.store';
import { PurchaseInboundCategoryTaskService } from './purchase-inbound-category-task.service';
import { InventoryStorageLocationService } from './inventory-storage-location.service';
import { InventoryOutboundApprovalModule } from '../inventory-outbound-approval/inventory-outbound-approval.module';
import { InventoryInboundHandoverAdapter } from './inventory-inbound-handover.adapter';
import { InventoryFullPersonnelHandoverAdapter } from './inventory-full-personnel-handover.adapter';
import { PERSONNEL_PREVIEW_READERS } from '../../common/access/personnel-preview.ports';

@Module({
  imports: [
    HttpModule.register({ timeout: 60_000, maxRedirects: 5 }),
    PurchaseInventoryModule,
    InventoryOutboundApprovalModule,
  ],
  // Stocktake generation, result sync and reminders belong to Lighthouse.
  controllers: [InventoryManagementController, InventoryLedgerDeletionController, InventoryRecordEditController],
  providers: [
    InventoryManagementService,
    InventoryRecordEditService,
    InventoryLedgerDeletionService,
    InventoryLedgerDeletionStore,
    InventoryInboundTaskLedgerStore,
    InventoryInboundHandoverAdapter,
    InventoryFullPersonnelHandoverAdapter,
    { provide: PERSONNEL_PREVIEW_READERS.inventory, useExisting: InventoryFullPersonnelHandoverAdapter },
    InventoryInboundTaskService,
    InventoryInboundNameApprovalService,
    InventoryInboundPhotoService,
    InventoryMovementCommandService,
    InventoryBorrowStore,
    InventoryBorrowService,
    InventoryBorrowReturnService,
    InventoryBorrowCancellationService,
    InventoryBorrowNoticeService,
    InventoryMovementDeletionTaskLedgerStore,
    InventoryMovementOperationCoordinator,
    InventoryMovementDeletionService,
    InventoryOutboundTaskLedgerStore,
    InventoryOutboundWorkflowService,
    InventoryStorageLocationService,
    PurchaseInboundConfirmationService,
    PurchaseInboundCategoryTaskLedgerStore,
    PurchaseInboundCategoryTaskService,
    InventoryWorkflowGateway,
    InventoryWorkflowStore,
    InventoryWorkflowService,
    InventoryWorkflowScheduler,
  ],
  exports: [
    InventoryManagementService, InventoryMovementCommandService, InventoryBorrowService, InventoryBorrowStore,
    InventoryBorrowReturnService, InventoryBorrowCancellationService, InventoryInboundPhotoService,
    InventoryInboundTaskService, InventoryInboundTaskLedgerStore, InventoryOutboundWorkflowService,
    InventoryOutboundTaskLedgerStore, PurchaseInboundConfirmationService, PurchaseInboundCategoryTaskService,
    PurchaseInboundCategoryTaskLedgerStore, InventoryStorageLocationService,
  ],
})
export class InventoryManagementModule {}
