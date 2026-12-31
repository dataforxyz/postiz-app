#!/usr/bin/env python3
"""Exercise OAuth code consumption on a disposable PostgreSQL database."""

import os
import secrets

from run_juston_http_contract import (
    COMPOSE,
    ROOT,
    published_port,
    run,
    wait_for_tcp_port,
)


def main() -> int:
    project = f"postiz-oauth-code-{secrets.token_hex(5)}"
    compose = ["docker", "compose", "-p", project, "-f", str(COMPOSE)]
    env = {**os.environ, "DATABASE_URL": "", "REDIS_URL": ""}
    try:
        run([*compose, "up", "-d", "--wait", "postgres"], env=env)
        port = published_port(compose, "postgres", 5432, env)
        wait_for_tcp_port(port)
        env["DATABASE_URL"] = (
            f"postgresql://postiz_contract:postiz_contract@127.0.0.1:{port}/postiz_contract"
        )
        run(["pnpm", "run", "prisma-migrate-deploy"], env=env)
        return run(
            [
                "pnpm",
                "exec",
                "jest",
                "--config",
                str(ROOT / "jest.oauth-code.config.cjs"),
                "--runInBand",
            ],
            env=env,
            check=False,
        ).returncode
    finally:
        run([*compose, "down", "--volumes", "--remove-orphans"], env=env, check=False)


if __name__ == "__main__":
    raise SystemExit(main())
