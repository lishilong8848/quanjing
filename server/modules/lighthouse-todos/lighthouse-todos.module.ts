import { LeaveWorkflowModule } from '../leave-workflow/leave-workflow.module';
import { OvertimeWorkflowModule } from '../overtime-workflow/overtime-workflow.module';
import { PurchaseInventoryModule } from '../purchase-inventory/purchase-inventory.module';
import { InventoryOutboundApprovalModule } from '../inventory-outbound-approval/inventory-outbound-approval.module';
import { Module } from '@nestjs/common';
import { AttendanceCorrectionModule } from '../attendance-correction/attendance-correction.module';
import { MeetingManagementModule } from '../meeting-management/meeting.module';
import { SystemMonthlyReportModule } from '../system-monthly-report/system-monthly-report.module';
import { LighthouseTodosController } from './lighthouse-todos.controller';
import { HttpModule } from '@nestjs/axios';
import { InventoryManagementModule } from '../inventory-management/inventory-management.module';
import { RepairPartsController } from './repair-parts.controller';
import { RepairPartsAccess } from './repair-parts.access';
import { RepairPartsInventory } from './repair-parts.inventory';
import { RepairPartsPurchase } from './repair-parts.purchase';
import { RepairPartsService } from './repair-parts.service';
import { RepairPartsStore } from './repair-parts.store';

@Module({
  imports: [HttpModule, InventoryManagementModule, SystemMonthlyReportModule, MeetingManagementModule, AttendanceCorrectionModule,
    LeaveWorkflowModule, OvertimeWorkflowModule, PurchaseInventoryModule, InventoryOutboundApprovalModule],
  controllers: [LighthouseTodosController, RepairPartsController],
  providers: [RepairPartsStore, RepairPartsAccess, RepairPartsInventory, RepairPartsPurchase, RepairPartsService],
})
export class LighthouseTodosModule {}
