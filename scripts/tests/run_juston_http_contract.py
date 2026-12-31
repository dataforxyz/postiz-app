#!/usr/bin/env python3
"""Run the Postiz HTTP harness against isolated, disposable PostgreSQL/Redis."""

from __future__ import annotations

import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "scripts/tests/juston-http.compose.yaml"
JUSTON_WORKSPACE = Path.home() / "src/fgit.datafor.xyz/juston"


def wait_for_tcp_port(port: int, timeout_seconds: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return
        except OSError:
            time.sleep(0.2)
    raise TimeoutError(
        f"Disposable service did not accept loopback connections on port {port}"
    )


def published_port(
    compose: list[str], service: str, container_port: int, env: dict[str, str]
) -> int:
    output = subprocess.check_output(
        [*compose, "port", service, str(container_port)],
        cwd=ROOT,
        env=env,
        text=True,
    ).strip()
    return int(output.rsplit(":", 1)[1])


def run(
    argv: list[str], *, env: dict[str, str], check: bool = True
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(argv, cwd=ROOT, env=env, text=True, check=check)


def isolated_uv_environment(juston: Path) -> tuple[Path, bool]:
    requested = os.environ.get("UV_PROJECT_ENVIRONMENT")
    if not requested:
        return ROOT / "runtime/juston-http-uv-env", False

    environment = Path(requested).expanduser().resolve()
    allowed_roots = (ROOT.resolve(), JUSTON_WORKSPACE.resolve() / ".agent")
    if not any(environment.is_relative_to(root) for root in allowed_roots):
        raise ValueError(
            "UV_PROJECT_ENVIRONMENT must point inside this feature worktree or "
            "the JustOn workspace .agent scratch directory; refusing to redirect it"
        )
    if environment == juston / ".venv" or environment == juston / "venv":
        raise ValueError(
            "Refusing to install the harness environment in the shared JustOn checkout"
        )
    python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file():
        raise ValueError(
            f"The explicitly selected UV_PROJECT_ENVIRONMENT is not a prepared environment: {environment}"
        )
    return environment, True


def main() -> int:
    juston = Path(os.environ.get("JUSTON_APP_PATH", "")).expanduser().resolve()
    if not juston.is_dir() or not (juston / "pyproject.toml").is_file():
        print(
            "Set JUSTON_APP_PATH to the JustOn app checkout (with pyproject.toml).",
            file=sys.stderr,
        )
        return 2
    for tool in ("docker", "pnpm", "uv"):
        if not shutil.which(tool):
            print(f"Required executable not found: {tool}", file=sys.stderr)
            return 2

    try:
        uv_environment, uv_no_sync = isolated_uv_environment(juston)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    project = f"juston-http-{secrets.token_hex(5)}"
    env = {
        **os.environ,
        "COMPOSE_PROJECT_NAME": project,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTEST_ADDOPTS": "-p no:cacheprovider",
        "NOT_SECURED": "",
        "MCP_ONLY": "",
        "STRIPE_SECRET_KEY": "",
        "DATABASE_URL": "",
        "REDIS_URL": "",
        "INSTANCE_ADMIN_KEY": "juston-http-contract-instance-admin-key",
        "JWT_SECRET": "juston-http-fake-callback-signing-secret",
        "POSTIZ_ENTERPRISE_JWT_SECRET": "juston-http-fake-callback-signing-secret",
        "JUSTON_RETURN_URL_ALLOWLIST_HOSTS": "juston.example",
        "JUSTON_APP_PATH": str(juston),
        "POSTIZ_REPO_PATH": str(ROOT),
        "UV_PROJECT_ENVIRONMENT": str(uv_environment),
        "JUSTON_HTTP_UV_NO_SYNC": "1" if uv_no_sync else "0",
    }
    compose = ["docker", "compose", "-p", project, "-f", str(COMPOSE)]
    started = False
    try:
        started = True
        run([*compose, "up", "-d", "--wait"], env=env)
        postgres_port = published_port(compose, "postgres", 5432, env)
        redis_port = published_port(compose, "redis", 6379, env)
        wait_for_tcp_port(postgres_port)
        wait_for_tcp_port(redis_port)
        env["DATABASE_URL"] = (
            f"postgresql://postiz_contract:postiz_contract@127.0.0.1:{postgres_port}/postiz_contract"
        )
        env["REDIS_URL"] = f"redis://127.0.0.1:{redis_port}"
        run(["pnpm", "run", "prisma-migrate-deploy"], env=env)
        result = run(
            [
                "pnpm",
                "exec",
                "jest",
                "--config",
                "jest.juston-http.config.cjs",
                "--runInBand",
            ],
            env=env,
            check=False,
        )
        return result.returncode
    except subprocess.CalledProcessError as exc:
        print(
            f"Harness prerequisite failed (exit {exc.returncode}): {' '.join(exc.cmd)}",
            file=sys.stderr,
        )
        return exc.returncode or 1
    finally:
        if started:
            run(
                [*compose, "down", "--volumes", "--remove-orphans"],
                env=env,
                check=False,
            )


if __name__ == "__main__":
    raise SystemExit(main())
