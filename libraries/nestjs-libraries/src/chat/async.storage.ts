import { AsyncLocalStorage } from 'node:async_hooks';
import type { Organization, Role } from '@prisma/client';
import type { SelfHostedInstance } from '@gitroom/nestjs-libraries/chat/mcp.relay.service';
import type { ValidatedApiToken } from '@gitroom/nestjs-libraries/database/prisma/api-tokens/api-token.service';

export type McpContext = {
  requestId: string;
  auth?: Organization & { subscription?: unknown };
  role?: Role;
  tokenScopes?: Pick<
    ValidatedApiToken,
    'permissions' | 'integrationIds'
  > | null;
  // a self-hosted connection: where its tool calls are relayed to
  relay?: SelfHostedInstance & { id: string };
};

const als = new AsyncLocalStorage<McpContext>();

export function runWithContext<T>(ctx: McpContext, fn: () => Promise<T> | T) {
  return als.run(ctx, fn);
}

export function getContext(): McpContext | undefined {
  return als.getStore();
}

export function getAuth<T = McpContext['auth']>(): T | undefined {
  return als.getStore()?.auth as T | undefined;
}

export function getRequestId(): string | undefined {
  return als.getStore()?.requestId;
}

export function getTokenScopes() {
  return als.getStore()?.tokenScopes;
}

export function getRelay(): McpContext['relay'] {
  return als.getStore()?.relay;
}
