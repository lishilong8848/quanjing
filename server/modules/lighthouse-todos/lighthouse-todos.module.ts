import { LeaveWorkflowModule } from '../leave-workflow/leave-workflow.module';
import { OvertimeWorkflowModule } from '../overtime-workflow/overtime-workflow.module';
import { PurchaseInventoryModule } from '../purchase-inventory/purchase-inventory.module';
import { InventoryOutboundApprovalModule } from '../inventory-outbound-approval/inventory-outbound-approval.module';
import { Module } from '@nestjs/common';
import { AttendanceCorrectionModule } from '../attendance-correction/attendance-correction.module';
import { MeetingManagementModule } from '../meeting-management/meeting.module';
import { SystemMonthlyReportModule } from '../system-monthly-report/system-monthly-report.module';
import { LighthouseTodosController } from './lighthouse-todos.controller';

@Module({
  imports: [SystemMonthlyReportModule, MeetingManagementModule, AttendanceCorrectionModule,
    LeaveWorkflowModule, OvertimeWorkflowModule, PurchaseInventoryModule, InventoryOutboundApprovalModule],
  controllers: [LighthouseTodosController],
})
export class LighthouseTodosModule {}
