import {
  buildIntegrationAuthHealth,
  classifyPostizAuthError,
  enrichHttpExceptionBody,
  enrichPostErrorField,
  isPlatformOAuthMessage,
} from './postiz-auth-contract';

describe('postiz-auth-contract', () => {
  it('classifies LinkedIn revoked token as platform_oauth', () => {
    const result = classifyPostizAuthError({
      message: '{"serviceErrorCode":65601,"message":"REVOKED_ACCESS_TOKEN"}',
      httpStatus: 401,
      integrationId: 'int-1',
    });
    expect(result?.error_class).toBe('platform_oauth');
    expect(result?.error_code).toBe('REVOKED_ACCESS_TOKEN');
    expect(result?.integration_id).toBe('int-1');
  });

  it('does not enrich generic post errors as transient', () => {
    expect(enrichPostErrorField('media file too large', 'int-1')).toBe(
      'media file too large'
    );
  });

  const invalidMedia = JSON.stringify({
    error: { type: 'OAuthException', code: 100, message: 'Invalid media' },
  });

  it.each([
    invalidMedia,
    '[bad_body] ' + invalidMedia,
    '[bad_body] OAuthException code 100 Invalid media',
    JSON.stringify({
      cause: {
        type: 'bad_body',
        details: [{ identifier: 'instagram', json: invalidMedia }],
      },
    }),
  ])(
    'keeps a Meta validation failure as the original post error (%s)',
    (message) => {
      expect(isPlatformOAuthMessage(message)).toBe(false);
      expect(enrichPostErrorField(message, 'int-1')).toBe(message);
      expect(classifyPostizAuthError({ message, httpStatus: 400 })).toBeNull();
      expect(enrichHttpExceptionBody({ msg: message }, 400, 'int-1')).toEqual({
        msg: message,
        http_status: 400,
      });
    }
  );

  it.each([
    '{"error":{"type":"OAuthException","code":190,"error_subcode":100}}',
    '{"error":{"type":"OAuthException","code":100,"message":"Error validating access token"}}',
    JSON.stringify({
      type: 'refresh_token',
      details: [{ json: invalidMedia }],
    }),
  ])('preserves explicit authorization failures (%s)', (message) => {
    expect(enrichPostErrorField(message, 'int-1')).toEqual(
      expect.objectContaining({
        raw: message,
        error_class: 'platform_oauth',
        error_code: expect.any(String),
        message,
        msg: message,
        http_status: 401,
        integration_id: 'int-1',
      })
    );
  });

  it('keeps the existing code for an expired Meta session', () => {
    const message =
      '{"error":{"type":"OAuthException","code":190,"error_subcode":463}}';
    expect(classifyPostizAuthError({ message, httpStatus: 400 })).toMatchObject(
      {
        error_code: 'META_TOKEN_EXPIRED',
        error_class: 'platform_oauth',
      }
    );
  });

  it('classifies bare 401 as org_api_key', () => {
    const result = classifyPostizAuthError({
      message: 'Invalid API key',
      httpStatus: 401,
    });
    expect(result?.error_class).toBe('org_api_key');
    expect(result?.error_code).toBe('INVALID_ORG_API_KEY');
  });

  it('enriches exception bodies with structured fields', () => {
    const body = enrichHttpExceptionBody(
      { msg: 'REVOKED_ACCESS_TOKEN' },
      401,
      'int-x'
    );
    expect(body.error_class).toBe('platform_oauth');
    expect(body.msg).toBeTruthy();
    expect(body.http_status).toBe(401);
  });

  it('marks refreshNeeded integrations as needs_reconnect', () => {
    const health = buildIntegrationAuthHealth({
      id: 'i1',
      providerIdentifier: 'linkedin',
      token: 'tok',
      refreshNeeded: true,
      inBetweenSteps: false,
      disabled: false,
      tokenExpiration: new Date('2030-01-01'),
      updatedAt: new Date('2026-05-01'),
    });
    expect(health.status).toBe('needs_reconnect');
    expect(health.needs_reconnect).toBe(true);
    expect(health.last_error_code).toBe('REFRESH_TOKEN_FAILED');
  });

  it('marks telegram as non_oauth_provider when reconnect needed', () => {
    const health = buildIntegrationAuthHealth({
      id: 't1',
      providerIdentifier: 'telegram',
      token: '',
      refreshNeeded: false,
      inBetweenSteps: false,
      disabled: false,
    });
    expect(health.needs_reconnect).toBe(true);
    expect(health.reconnect_reason).toBe('non_oauth_provider');
  });

  it('detects oauth markers in nested JSON', () => {
    expect(
      isPlatformOAuthMessage('{"failure":{"message":"refresh_token failed"}}')
    ).toBe(true);
  });

  it('does not mark connected instagram/facebook page tokens as expiring_soon from stale step-1 dates', () => {
    for (const providerIdentifier of ['instagram', 'facebook']) {
      const health = buildIntegrationAuthHealth({
        id: `${providerIdentifier}-1`,
        providerIdentifier,
        token: 'page-token___user-token',
        refreshNeeded: false,
        inBetweenSteps: false,
        disabled: false,
        tokenExpiration: new Date('2026-02-28T22:12:41.574Z'),
      });
      expect(health.status).toBe('connected');
      expect(health.needs_reconnect).toBe(false);
      expect(health.token_expires_at).toBeNull();
    }

    const standalone = buildIntegrationAuthHealth({
      id: 'ig-standalone-1',
      providerIdentifier: 'instagram-standalone',
      token: 'ig-token',
      refreshNeeded: false,
      inBetweenSteps: false,
      disabled: false,
      tokenExpiration: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    });
    expect(standalone.status).toBe('expiring_soon');
    expect(standalone.token_expires_at).not.toBeNull();
  });

  describe('Meta OAuthException', () => {
    // Postiz stores the Graph body as a JSON string inside the failure details.
    const stored = (error: Record<string, unknown>) =>
      JSON.stringify({
        cause: {
          type: 'bad_body',
          details: [{ json: JSON.stringify({ error }) }],
        },
      });

    it('leaves a media fetch failure as a plain post error', () => {
      const raw = stored({
        message: 'Only photo or video can be accepted as media type.',
        code: 9004,
        type: 'OAuthException',
        error_subcode: 2207052,
      });
      expect(isPlatformOAuthMessage(raw)).toBe(false);
      expect(enrichPostErrorField(raw, 'int-1')).toBe(raw);
    });

    it.each([10, 102, 104, 190, 200, 299, 2500])(
      'treats code %i as a login problem',
      (code) => {
        expect(
          isPlatformOAuthMessage(stored({ code, type: 'OAuthException' }))
        ).toBe(true);
      }
    );

    it.each([
      'OAuthException: code=190',
      'OAuthException: (#200) Requires permission to publish',
      "{'error': {'type': 'OAuthException', 'code': 190}}",
      '{"error":{"type":"OAuthException","code":"190"}}',
      'Invalid OAuth access token - Cannot parse access token',
      '{"error":{"type":"OAuthException","error_data":{"details":"x"},"code":200}}',
      'Graph failed: {"error":{"type":"OAuthException","code":190}}',
    ])('recognises the login problem in %s', (raw) => {
      expect(isPlatformOAuthMessage(raw)).toBe(true);
    });

    it.each([
      '{"error":{"type":"OAuthException","code":9004},"response":{"code":200}}',
      '{"error":{"type":"OAuthException","code":9004,"status_code":200}}',
      'OAuthException: (#9004) Media could not be fetched',
      '{"error":{"message":"https://a.example/i?code=200","type":"OAuthException","code":9004}}',
      '{"error":{"message":"(#200) quoted","type":"OAuthException","code":9004}}',
      'Graph failed: {"message":"code: 200","type":"OAuthException","code":9004}',
      'OAuthException: status code: 200, code 9004',
    ])('does not borrow an unrelated code in %s', (raw) => {
      expect(isPlatformOAuthMessage(raw)).toBe(false);
    });
  });
});
