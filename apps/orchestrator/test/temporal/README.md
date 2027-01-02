# Temporal post workflow tests

Use the repository's Node 22 and pnpm versions. From the repository root, after
installing dependencies, run

```bash
pnpm exec jest --config apps/orchestrator/test/temporal/jest.runtime.config.cjs --runInBand
```

The SDK starts a disposable Temporal CLI server on loopback using a free port
and an in-memory database. It downloads and caches the CLI by default. Set
`TEMPORAL_CLI_PATH` to a local CLI executable to run offline. No existing
Temporal namespace, database, or provider account is required.

Separate workers execute the actual workflows with synthetic activities on
the main and provider queues. V105 exercises the fork's deferred error handling
on retry and its legacy webhook lookup by provider ID. V113 checks pending,
ready, finalized, published and note handling and uses the internal post ID
for the webhook. Both histories are generated here and replayed against the
combined bundle.

Two additional V113 runs simulate a lost response after provider acceptance
during publish and finalize. Both real three-minute heartbeat timeouts run
concurrently. Each run must record one mutation attempt, an error and a warning
about the unconfirmed result. The test timeout allows seven minutes overall.
