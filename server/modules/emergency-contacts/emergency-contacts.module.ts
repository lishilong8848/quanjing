import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { EmergencyContactsController } from './emergency-contacts.controller';
import { EmergencyContactsGateway } from './emergency-contacts.gateway';
import { EmergencyContactsService } from './emergency-contacts.service';

@Module({
  imports: [HttpModule],
  controllers: [EmergencyContactsController],
  providers: [EmergencyContactsGateway, EmergencyContactsService],
})
export class EmergencyContactsModule {}
