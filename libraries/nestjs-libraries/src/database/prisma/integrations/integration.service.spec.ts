jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: { createStorage: () => ({ isStoredUrl: () => false }) },
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { IntegrationService } from './integration.service';

describe('IntegrationService connect links', () => {
  const originalHosts = process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
  const provider = {
    identifier: 'instagram',
    name: 'Instagram',
    generateAuthUrl: jest.fn(),
  };
  const service = new IntegrationService(
    {} as any,
    {} as any,
    {
      getSocialIntegration: () => provider,
      getAllowedSocialsIntegrations: () => ['instagram'],
      getLinkableSocialsIntegrations: () => ['instagram'],
      isHiddenProvider: () => false,
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS =
      'another.example, JUSTON.example ';
    provider.generateAuthUrl.mockResolvedValue({
      state: 's',
      codeVerifier: 'v',
      url: 'https://instagram.example/login',
    });
  });

  afterEach(() => {
    if (originalHosts === undefined) {
      delete process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
    } else {
      process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS = originalHosts;
    }
  });

  it.each([
    'https://other.example/path',
    'https://juston.example.other.example/',
    'https://user:password@juston.example/return',
    'https://user@localhost:3000/return',
    'https://juston.example/return#fragment',
    'https://juston.example/return#',
    'ftp://juston.example/return',
    'not a URL',
  ])('rejects %s before storing a link', async (redirect) => {
    await expect(
      service.createConnectLink('org', 'instagram', redirect)
    ).rejects.toMatchObject({ status: 400 });
    expect(ioRedis.set).not.toHaveBeenCalled();
  });

  it.each([
    ['https://juston.example/return?state=existing', 'juston.example'],
    ['http://localhost:3000/connect', 'localhost:3000'],
    ['http://127.0.0.1:8080/', '127.0.0.1:8080'],
    ['http://[::1]:3000/', '[::1]:3000'],
  ])('keeps the host and original redirect for %s', async (redirect, host) => {
    if (!redirect.startsWith('https:')) {
      delete process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
    }
    const link = await service.createConnectLink('org', 'instagram', redirect);
    const token = link.url.split('/').pop()!;
    const stored = (ioRedis.set as jest.Mock).mock.calls[0][1];
    expect(ioRedis.set).toHaveBeenCalledWith(
      'connectLink:' + token,
      expect.any(String),
      'EX',
      3600
    );
    (ioRedis.get as jest.Mock).mockResolvedValue(stored);
    await expect(service.getConnectLink(token)).resolves.toEqual({
      identifier: 'instagram',
      name: 'Instagram',
      redirectTo: host,
    });
    await service.startConnectLink(token, 'browser');
    expect(ioRedis.set).toHaveBeenCalledWith(
      'redirect:s',
      redirect,
      'EX',
      3600
    );
    expect(ioRedis.set).toHaveBeenCalledWith('singlePage:s', '1', 'EX', 3600);
  });

  it('still supports links without a redirect or host configuration', async () => {
    delete process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
    await service.createConnectLink('org', 'instagram', undefined, true);
    const stored = (ioRedis.set as jest.Mock).mock.calls[0][1];
    expect(JSON.parse(stored)).toEqual({
      org: 'org',
      integration: 'instagram',
      allowMultiple: true,
    });
    (ioRedis.get as jest.Mock).mockResolvedValue(stored);
    await service.startConnectLink('token', 'browser');
    expect(ioRedis.set).not.toHaveBeenCalledWith(
      'singlePage:s',
      '1',
      'EX',
      3600
    );
  });

  it('rechecks the host before starting a previously created link', async () => {
    (ioRedis.get as jest.Mock).mockResolvedValue(
      JSON.stringify({
        org: 'org',
        integration: 'instagram',
        redirectUrl: 'https://juston.example/return',
        redirectTo: 'juston.example',
      })
    );
    delete process.env.JUSTON_RETURN_URL_ALLOWLIST_HOSTS;
    await expect(
      service.startConnectLink('token', 'browser')
    ).rejects.toMatchObject({
      status: 400,
    });
    expect(provider.generateAuthUrl).not.toHaveBeenCalled();
    expect(ioRedis.set).not.toHaveBeenCalled();
  });
});
