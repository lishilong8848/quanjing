import { Module } from '@nestjs/common';
import { ImmersiveSandboxController } from './immersive-sandbox.controller';
import { ImmersiveSandboxService } from './immersive-sandbox.service';

@Module({
  controllers: [ImmersiveSandboxController],
  providers: [ImmersiveSandboxService],
})
export class ImmersiveSandboxModule {}
