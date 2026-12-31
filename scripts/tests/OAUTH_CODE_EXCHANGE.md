# OAuth code consumption regression

With the locked dependencies installed, run from the feature checkout:

```bash
python3 scripts/tests/run_oauth_code_contract.py
```

The runner starts only a randomly named disposable PostgreSQL service, binds
it to loopback, runs both release migrations, and removes its project and volume
in `finally`. It uses Node 22.24.0 and the repository's installed Prisma/Jest.
No shared database or existing environment file is used.

Both cloud and self-hosted cases use the real OAuth service, repository and
Prisma client. A barrier after the two database lookups forces both exchanges
to read the same valid code before either can consume it. Exactly one request
must succeed. The other must return `invalid_grant`, and the stored token must
remain the successful caller's token. A subsequent replay is also rejected.
The cloud cases also deactivate the workspace, membership, user or OAuth app
between lookup and consumption. Each exchange must return `invalid_grant`
without writing an access token. The tests make no provider or relay network calls.

The configured HubSpot MCP connector is a public client that uses PKCE.
The cloud case verifies refresh without a client secret even if Settings
stores one. Other static apps must present their configured secret and
retain active membership. Unknown clients return `invalid_client`, and
dynamic registrations return `unsupported_grant_type` for refresh.
