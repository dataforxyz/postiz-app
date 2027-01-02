import { EventEmitter } from 'node:events';
import { getContext } from './async.storage';
import { startMcp } from './start.mcp';

// Exercise the registered handlers and OAuth middleware without a listener,
// database, model or remote relay. The transport observes the dispatch context.
jest.mock('@mastra/mcp', () => ({
  MCPServer: class {
    constructor(readonly config: any) {}
    async startHTTP({ res }: any) {
      await Promise.resolve();
      res.dispatch(this);
    }
    async startSSE({ res }: any) {
      res.dispatch(this);
    }
    getSseTransport() {
      return { sessionId: 'stream' };
    }
  },
}));
jest.mock('@gitroom/nestjs-libraries/chat/mastra.service', () => ({
  MastraService: 'mastra',
}));
jest.mock('@gitroom/nestjs-libraries/chat/load.tools.service', () => ({
  LoadToolsService: 'tools',
}));
jest.mock('@gitroom/nestjs-libraries/chat/mcp.relay.service', () => ({
  McpRelayService: 'relay',
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: 'integrations',
}));
jest.mock('@gitroom/nestjs-libraries/upload/upload.factory', () => ({
  UploadFactory: {
    createStorage: () => ({ publicUrl: () => 'https://media.example.test' }),
    clippingEnabled: () => false,
  },
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: 'organizations' })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service',
  () => ({ ApiTokenService: 'tokens' })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service',
  () => ({
    OAuthService: 'oauth',
    selfHostedRelayEnabled: () => true,
  })
);

const platform = { identifier: 'test', name: 'Test', providers: ['test'] };
const org = { id: 'org-a', deletedAt: null };
const scopes = { permissions: ['read'], integrationIds: ['channel-a'] };

async function setup() {
  const tokens = {
    validateToken: jest.fn().mockResolvedValue({ orgId: org.id, ...scopes }),
  };
  const organizations = {
    getOrgById: jest.fn().mockResolvedValue(org),
    getOrgByApiKey: jest.fn().mockResolvedValue(null),
  };
  const oauth = {
    getOrgByOAuthToken: jest.fn(),
    getSelfHostedByAccessToken: jest.fn(),
  };
  const services = {
    mastra: {
      mastra: () => ({ getAgent: () => ({ listTools: () => ({}) }) }),
    },
    tools: { loadTools: () => ({}) },
    relay: { tools: () => ({}) },
    integrations: { getPlatforms: () => [platform] },
    organizations,
    tokens,
    oauth,
  };
  type Route = (req: any, res: any, next: () => void) => unknown;
  const routes = new Map<string, Route>();
  await startMcp({
    get: (name: keyof typeof services) => services[name],
    use: (paths: string | string[], handler: Route) => {
      for (const path of [paths].flat()) routes.set(path, handler);
    },
  } as any);

  async function call(path: string, token = 'pst_test', query = '') {
    const req = {
      method: path === '/sse/:id' ? 'GET' : 'POST',
      baseUrl: path,
      originalUrl: path.replace(':id', token) + query,
      path: '/',
      params: { id: token },
      rawHeaders: [],
      headers: {
        authorization: path === '/mcp' ? token : 'Bearer ' + token,
        'x-postiz-org': 'unrelated-org',
      },
    };
    const res = Object.assign(new EventEmitter(), {
      setHeader: jest.fn(),
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      writeHead: jest.fn(),
      end: jest.fn(),
      dispatch: jest.fn((_server: unknown) => getContext()),
    });
    await routes.get(path)!(req, res, jest.fn());
    return res;
  }
  return { call, tokens, organizations, oauth };
}

describe('MCP authentication', () => {
  const env = process.env;

  beforeEach(() => {
    process.env = {
      ...env,
      FRONTEND_URL: 'https://app.example.test',
      NEXT_PUBLIC_BACKEND_URL: 'https://api.example.test',
    };
    delete process.env.STRIPE_SECRET_KEY;
  });

  afterEach(() => {
    process.env = env;
  });

  it.each([
    '/mcp',
    '/mcp/:id',
    '/mcp-oauth',
    '/mcp-oauth-chatgpt',
    '/mcp-oauth-claude',
    '/mcp-oauth-dynamic',
    '/mcp-oauth-claude-test',
    '/mcp-oauth-dynamic-test',
  ])('keeps the token organization and scopes on %s', async (path) => {
    const { call, tokens, organizations } = await setup();
    const res = await call(path);
    expect(tokens.validateToken).toHaveBeenCalledTimes(1);
    expect(tokens.validateToken).toHaveBeenCalledWith('pst_test');
    expect(organizations.getOrgById).toHaveBeenCalledWith(org.id);
    expect(organizations.getOrgByApiKey).not.toHaveBeenCalled();
    expect(res.dispatch.mock.results[0].value).toMatchObject({
      auth: org,
      tokenScopes: scopes,
    });
    expect(getContext()).toBeUndefined();
  });

  it('accepts optional Bearer syntax on the direct endpoint and preserves organization keys', async () => {
    const { call, tokens, organizations } = await setup();
    tokens.validateToken.mockResolvedValue(null);
    organizations.getOrgByApiKey.mockResolvedValue(org);
    const res = await call('/mcp', 'bEaReR  organization-key ');
    expect(organizations.getOrgByApiKey).toHaveBeenCalledWith(
      'organization-key'
    );
    expect(res.dispatch.mock.results[0].value).toMatchObject({
      auth: org,
      tokenScopes: null,
    });
  });

  it('isolates concurrent requests on the same OAuth endpoint', async () => {
    const { call, tokens, organizations } = await setup();
    tokens.validateToken.mockImplementation(async (id: string) => ({
      orgId: id,
      permissions: ['read'],
      integrationIds: [id + '-channel'],
    }));
    organizations.getOrgById.mockImplementation(async (id: string) => ({ id }));
    const ids = ['pst_first', 'pst_second'];
    const responses = await Promise.all(
      ids.map((id) => call('/mcp-oauth', id))
    );
    responses.forEach((res, index) => {
      expect(res.dispatch.mock.results[0].value).toMatchObject({
        auth: { id: ids[index] },
        tokenScopes: { integrationIds: [ids[index] + '-channel'] },
      });
    });
    expect(getContext()).toBeUndefined();
  });

  it('passes the platform and the authorizing membership role through OAuth', async () => {
    const { call, oauth, tokens } = await setup();
    oauth.getOrgByOAuthToken.mockResolvedValueOnce({
      organization: org,
      role: 'USER',
    });
    const res = await call('/mcp-oauth-dynamic-test', 'pos_example');
    expect(oauth.getOrgByOAuthToken).toHaveBeenCalledWith(
      'pos_example',
      'test'
    );
    expect(res.dispatch.mock.results[0].value).toMatchObject({
      auth: org,
      role: 'USER',
      tokenScopes: null,
    });
    expect(tokens.validateToken).not.toHaveBeenCalled();

    // An authorization that no longer has an active membership must not
    // fall back to an organization credential.
    const revoked = await call('/mcp-oauth', 'pos_example');
    expect(revoked.writeHead).toHaveBeenCalledWith(401, expect.anything());
    expect(revoked.dispatch).not.toHaveBeenCalled();
    expect(tokens.validateToken).not.toHaveBeenCalled();
  });

  it('rejects deleted organizations and does not fall back to the organization key', async () => {
    const { call, organizations } = await setup();
    organizations.getOrgById.mockResolvedValue({
      ...org,
      deletedAt: new Date(),
    });
    const res = await call('/mcp');
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.dispatch).not.toHaveBeenCalled();
    expect(organizations.getOrgByApiKey).not.toHaveBeenCalled();
  });

  it.each(['/mcp', '/mcp-oauth-dynamic'])(
    'checks the subscription on %s when billing is enabled',
    async (path) => {
      process.env.STRIPE_SECRET_KEY = 'test';
      const { call } = await setup();
      const res = await call(path);
      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.dispatch).not.toHaveBeenCalled();
    }
  );

  it('keeps relay credentials out of local and platform tools', async () => {
    const { call, oauth, tokens } = await setup();
    const relay = { id: 'remote', mcpUrl: 'https://remote.example.test/mcp' };
    oauth.getSelfHostedByAccessToken.mockResolvedValue(relay);
    const res = await call('/mcp-oauth', 'psh_test');
    const context = res.dispatch.mock.results[0].value;
    expect(context.relay).toEqual(relay);
    expect(context.auth).toBeUndefined();

    const denied = await call('/mcp-oauth-dynamic-test', 'psh_test');
    expect(denied.writeHead).toHaveBeenCalledWith(401, expect.anything());
    expect(denied.dispatch).not.toHaveBeenCalled();
    expect(oauth.getSelfHostedByAccessToken).toHaveBeenCalledTimes(1);
    expect(tokens.validateToken).not.toHaveBeenCalled();
  });

  it('rechecks SSE permissions for each message and releases closed streams', async () => {
    const { call, tokens } = await setup();
    const stream = await call('/sse/:id');
    const send = () => call('/message/:id', 'pst_test', '?sessionId=stream');
    tokens.validateToken.mockResolvedValue({
      orgId: org.id,
      ...scopes,
      permissions: ['write'],
    });
    const message = await send();
    expect(message.dispatch.mock.calls[0][0]).toBe(
      stream.dispatch.mock.calls[0][0]
    );
    expect(
      message.dispatch.mock.results[0].value.tokenScopes.permissions
    ).toEqual(['write']);
    expect(tokens.validateToken).toHaveBeenCalledTimes(2);
    const other = await call('/message/:id', 'pst_other', '?sessionId=stream');
    expect(other.dispatch).not.toHaveBeenCalled();
    stream.emit('close');
    expect((await send()).dispatch).not.toHaveBeenCalled();
  });
});
