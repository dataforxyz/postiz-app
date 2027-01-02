import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequestTokenScopes } from '../token-scopes';
import {
  RequiresOrgWideToken,
  RequiresTokenPermission,
  ScopeGuard,
} from './scope.guard';

class Routes {
  @RequiresTokenPermission('read')
  read() {}

  @RequiresTokenPermission('write')
  write() {}

  @RequiresOrgWideToken()
  @RequiresTokenPermission('read')
  listMedia() {}

  @RequiresOrgWideToken()
  orgWide() {}
}

describe('ScopeGuard', () => {
  const guard = new ScopeGuard(new Reflector());
  const canActivate = (method: keyof Routes, tokenScopes: RequestTokenScopes) =>
    guard.canActivate({
      getHandler: () => Routes.prototype[method],
      getClass: () => Routes,
      switchToHttp: () => ({ getRequest: () => ({ tokenScopes }) }),
    } as any);
  const restricted: RequestTokenScopes = {
    permissions: ['read'],
    integrationIds: ['integration-a'],
  };

  it('allows legacy keys with no scopes', () => {
    expect(canActivate('write', null)).toBe(true);
    expect(canActivate('listMedia', null)).toBe(true);
  });

  it('rejects writes for read-only scoped tokens', () => {
    expect(() => canActivate('write', restricted)).toThrow(ForbiddenException);
  });

  it('denies an empty intersection even when the permission matches', () => {
    expect(() =>
      canActivate('read', { permissions: ['read'], integrationIds: [] })
    ).toThrow(ForbiddenException);
  });

  it('allows reads for read-only scoped tokens', () => {
    expect(canActivate('read', restricted)).toBe(true);
  });

  it('denies restricted tokens on organization-wide routes even without a permission annotation', () => {
    expect(() => canActivate('listMedia', restricted)).toThrow(
      ForbiddenException
    );
    expect(() => canActivate('orgWide', restricted)).toThrow(
      ForbiddenException
    );
  });

  it('requires the declared permission on organization-wide tokens', () => {
    expect(
      canActivate('listMedia', { permissions: ['read'], integrationIds: null })
    ).toBe(true);
    expect(() =>
      canActivate('listMedia', { permissions: ['write'], integrationIds: null })
    ).toThrow(ForbiddenException);
  });
});
