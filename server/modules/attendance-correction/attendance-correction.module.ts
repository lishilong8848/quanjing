import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AttendanceCorrectionCardActions } from './attendance-correction.card-actions';
import { AttendanceCorrectionController } from './attendance-correction.controller';
import { AttendanceCorrectionFeishu } from './attendance-correction.feishu';
import { AttendanceCorrectionService } from './attendance-correction.service';
import { AttendanceCorrectionStore } from './attendance-correction.store';
import { DingTalkCorrectionGateway } from './dingtalk-correction.gateway';

@Module({
  imports: [HttpModule.register({ timeout: 7_000, maxRedirects: 0 })],
  controllers: [AttendanceCorrectionController],
  providers: [AttendanceCorrectionStore, AttendanceCorrectionService, AttendanceCorrectionFeishu, AttendanceCorrectionCardActions, DingTalkCorrectionGateway],
  exports: [AttendanceCorrectionCardActions, AttendanceCorrectionService],
})
export class AttendanceCorrectionModule {}
