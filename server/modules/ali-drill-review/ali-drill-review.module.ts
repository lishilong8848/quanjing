import { HttpModule } from '@nestjs/axios';
import { Controller, Get, Header, Module, Query, Req } from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { ProfessionalScoped } from '../../common/access/unified-access.decorators';
import { AliDrillReviewService } from './ali-drill-review.service';

@Controller('api/risk-inspection/ali-drill-review')
export class AliDrillReviewController {
  constructor(private readonly service: AliDrillReviewService) {}

  @Get()
  @ProfessionalScoped()
  @Header('Cache-Control', 'private, no-store')
  read(@Req() request: { accessPrincipal?: AccessPrincipal }, @Query('refresh') refresh?: string) {
    return this.service.read(request.accessPrincipal, refresh === '1');
  }
}

@Module({
  imports: [HttpModule.register({ timeout: 7_500, maxRedirects: 0, maxContentLength: 5 * 1024 * 1024 })],
  controllers: [AliDrillReviewController],
  providers: [AliDrillReviewService],
})
export class AliDrillReviewModule {}
