import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { AccessLoginNamesResponse } from '../../../shared/access-login-names.interface';
import { AccessConfigurationService } from './access-configuration.service';

@Injectable()
export class AccessLoginNamesService {
  constructor(private readonly configuration: AccessConfigurationService = new AccessConfigurationService()) {}

  async read(): Promise<AccessLoginNamesResponse> {
    const { names, snapshotAt } = this.configuration.personnelLoginNames();
    if (snapshotAt === null) throw new ServiceUnavailableException('姓名列表暂不可用，请手动输入姓名');
    return { names, snapshotAt };
  }
}
