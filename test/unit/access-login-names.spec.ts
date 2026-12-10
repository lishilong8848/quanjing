import { AccessLoginNamesService } from '../../server/common/access/access-login-names.service';
import { UnifiedAccessController } from '../../server/common/access/unified-access.controller';
import { PublicAccessMetadataKey } from '../../server/common/access/unified-access.decorators';

describe('login name suggestions', () => {
  it('uses verified name credential eligibility and exposes only the name and sync time', async () => {
    const configuration = { personnelLoginNames: jest.fn().mockReturnValue({ names: ['验收甲'], snapshotAt: 123, hash: 'never-return' }) };
    expect(await new AccessLoginNamesService(configuration as never).read()).toEqual({ names: ['验收甲'], snapshotAt: 123 });
    expect(configuration.personnelLoginNames).toHaveBeenCalledTimes(1);
  });
  it('fails explicitly when the synchronized snapshot is missing', async () => {
    const configuration = { personnelLoginNames: () => ({ names: [], snapshotAt: null }) };
    await expect(new AccessLoginNamesService(configuration as never).read()).rejects.toThrow('请手动输入姓名');
  });
  it('provides only the directory response before login and disables intermediary caching', async () => {
    const directory = { read: jest.fn().mockResolvedValue({ names: ['验收甲'], snapshotAt: 123 }) };
    const response = { setHeader: jest.fn() };
    const controller = new UnifiedAccessController({} as never, {} as never, directory as never);
    expect(Reflect.getMetadata(PublicAccessMetadataKey, controller.names)).toBe(true);
    expect(await controller.names(response as never)).toEqual({ names: ['验收甲'], snapshotAt: 123 });
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});
