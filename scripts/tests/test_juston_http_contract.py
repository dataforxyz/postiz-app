"""HTTP tests that import and exercise JustOn's shipped Postiz callers."""

from __future__ import annotations

import json
import os
import socket
import threading
import time
from datetime import UTC
from urllib.parse import parse_qs, urlparse

import jwt
import pytest
import requests
import uvicorn
from src.clients.postiz import PostizClient
from src.onboarding import postiz_admin

BASE_URL = os.environ["POSTIZ_URL"]
ADMIN_KEY = os.environ["POSTIZ_INSTANCE_ADMIN_KEY"]
ORG_A = "juston-http-org-a"
ORG_B = "juston-http-org-b"
INTEGRATION_A1 = "juston-http-integration-a1"
INTEGRATION_A2 = "juston-http-integration-a2"
INTEGRATION_B1 = "juston-http-integration-b1"


def test_admin_client_creates_membership_and_scoped_token() -> None:
    created = postiz_admin.create_org(
        name="HTTP contract provisioned org",
        owner_email="contract-owner@example.invalid",
        owner_password="fixture-only-password",
    )
    assert created["id"]
    membership = postiz_admin.add_user_to_org(
        postiz_org_id=created["id"],
        email="contract-member@example.invalid",
        role="ADMIN",
        password="fixture-only-password",
    )
    assert membership["userId"] and membership["membershipId"]

    minted = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract read-only A1",
        permissions=["read"],
        integration_ids=[INTEGRATION_A1],
    )
    assert minted["token"].startswith("pst_")
    client = PostizClient(BASE_URL, api_key=minted["token"], _skip_throttle=True)
    readonly_write = client.session.post(
        f"{BASE_URL}/public/v1/posts",
        headers=client._headers(),
        json={},
        timeout=(5.0, 20.0),
    )
    assert readonly_write.status_code == 403
    integrations = client.list_integrations()
    assert [item["id"] for item in integrations] == [INTEGRATION_A1]

    # Empty integration scopes are currently persisted without scope rows and
    # therefore mean unrestricted within the token's organization. Pin this
    # existing behavior until the contract explicitly changes.
    unrestricted = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract empty scope behavior",
        permissions=["read"],
        integration_ids=[],
    )
    all_integrations = PostizClient(
        BASE_URL, api_key=unrestricted["token"], _skip_throttle=True
    ).list_integrations()
    assert {item["id"] for item in all_integrations} == {INTEGRATION_A1, INTEGRATION_A2}

    client.session.headers.update({"x-postiz-org": ORG_B})
    foreign = client.list_integrations()
    client.session.headers.pop("x-postiz-org", None)
    assert {item["id"] for item in foreign} == {INTEGRATION_A1}

    health = client.list_integration_health()
    assert [item["id"] for item in health] == [INTEGRATION_A1]
    assert "canary-secret-A1" not in repr(health)

    with pytest.raises(postiz_admin.PostizAdminError) as wrong_route:
        postiz_admin._request("GET", "/does-not-exist")
    assert wrong_route.value.status_code == 404


def test_real_juston_client_uses_raw_public_token_and_returns_auth_contract() -> None:
    client = PostizClient(BASE_URL, api_key="not-a-token", _skip_throttle=True)
    with pytest.raises(Exception) as unauthenticated:
        client.list_integrations()
    response = getattr(unauthenticated.value, "response", None)
    assert response is not None and response.status_code == 401
    body = response.json()
    assert body.get("error_code") or body.get("error_class") or body.get("msg")

    # An unknown key must remain a structured HTTP authentication error.
    with pytest.raises(Exception) as invalid:
        client.list_integration_health()
    invalid_response = getattr(invalid.value, "response", None)
    assert invalid_response is not None and invalid_response.status_code == 401


def test_admin_auth_requires_bearer_and_admin_route_is_not_public_prefix() -> None:
    import requests

    response = requests.get(f"{BASE_URL}/admin/orgs", timeout=5)
    assert response.status_code == 401
    response = requests.get(
        f"{BASE_URL}/public/v1/admin/orgs",
        headers={"Authorization": f"Bearer {ADMIN_KEY}"},
        timeout=5,
    )
    assert response.status_code == 404


@pytest.mark.parametrize("permissions", [[], ["unknown"]])
def test_admin_caller_rejects_invalid_token_permissions_without_http(
    permissions: list[str],
) -> None:
    with pytest.raises(postiz_admin.PostizAdminError):
        postiz_admin.mint_api_token(
            postiz_org_id="not-used", name="invalid", permissions=permissions
        )


def test_status_history_window_root_ids_and_limits() -> None:
    token = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract history A1",
        permissions=["read"],
        integration_ids=[INTEGRATION_A1],
    )["token"]
    client = PostizClient(BASE_URL, api_key=token, _skip_throttle=True)

    history = client.get_posts_history(
        integration_ids=[INTEGRATION_A1],
        since="2025-01-15",
        until="2025-01-15",
        limit=1,
    )
    assert [item.get("id") for item in history] == ["juston-http-post-a"]
    assert [item.get("integrationId") for item in history] == [INTEGRATION_A1]

    inclusive_history = client.get_posts_history(
        integration_ids=[INTEGRATION_A1],
        since="2025-01-15T00:00:00Z",
        until="2025-01-15T00:01:00Z",
        limit=10,
    )
    assert [item.get("id") for item in inclusive_history] == [
        "juston-http-post-a",
        "juston-http-post-end-boundary",
    ]
    assert all(
        item.get("integrationId") == INTEGRATION_A1 for item in inclusive_history
    )
    limited_history = client.get_posts_history(
        integration_ids=[INTEGRATION_A1],
        since="2025-01-15T00:00:00Z",
        until="2025-01-15T00:01:00Z",
        limit=1,
    )
    assert [item.get("id") for item in limited_history] == ["juston-http-post-a"]

    window = client.get_posts_by_window(
        integration_ids=[INTEGRATION_A1],
        start_date="2025-01-15",
        end_date="2025-01-15",
        states=["PUBLISHED"],
        limit=10,
    )
    assert [item.get("id") for item in window] == ["juston-http-post-a"]
    assert [item.get("integrationId") for item in window] == [INTEGRATION_A1]

    inclusive_window = client.get_posts_by_window(
        integration_ids=[INTEGRATION_A1],
        start_date="2025-01-15T00:00:00Z",
        end_date="2025-01-15T00:01:00Z",
        states=["PUBLISHED"],
        limit=10,
    )
    assert [item.get("id") for item in inclusive_window] == [
        "juston-http-post-a",
        "juston-http-post-end-boundary",
    ]
    assert all(item.get("integrationId") == INTEGRATION_A1 for item in inclusive_window)

    mixed = client.get_posts_by_window(
        integration_ids=[INTEGRATION_A1, INTEGRATION_A2, INTEGRATION_B1],
        start_date="2025-01-15",
        end_date="2025-01-15",
        states=["PUBLISHED"],
        limit=10,
    )
    assert [item.get("id") for item in mixed] == ["juston-http-post-a"]
    foreign_only = client.get_posts_by_window(
        integration_ids=[INTEGRATION_B1],
        start_date="2025-01-15",
        end_date="2025-01-15",
        states=["PUBLISHED"],
        limit=10,
    )
    assert foreign_only == []

    statuses = client.get_posts_status(
        ["juston-http-post-a", "juston-http-post-foreign"]
    )
    assert [item.get("id") for item in statuses] == ["juston-http-post-a"]

    client.session.headers.update({"x-postiz-org": ORG_B})
    header_override = client.get_posts_by_window(
        integration_ids=[INTEGRATION_A1],
        start_date="2025-01-15",
        end_date="2025-01-15",
        states=["PUBLISHED"],
        limit=10,
    )
    client.session.headers.pop("x-postiz-org", None)
    assert [item.get("id") for item in header_override] == ["juston-http-post-a"]

    write_token = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract reject foreign integration writes",
        permissions=["read", "write"],
        integration_ids=[INTEGRATION_A1],
    )["token"]
    write_client = PostizClient(BASE_URL, api_key=write_token, _skip_throttle=True)
    for integration_id in (INTEGRATION_A2, INTEGRATION_B1):
        rejected = write_client.session.post(
            f"{BASE_URL}/public/v1/posts",
            headers=write_client._headers(),
            json={
                "type": "schedule",
                "shortLink": False,
                "date": "2025-01-17T00:00:00Z",
                "tags": [],
                "posts": [
                    {
                        "integration": {"id": integration_id},
                        "settings": {},
                        "value": [{"content": "must not schedule", "image": []}],
                    }
                ],
            },
            timeout=(5.0, 20.0),
        )
        assert rejected.status_code == 400
        assert "not found" in str(rejected.json()).lower()


def test_scoped_pagination_and_date_edits() -> None:
    token = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract paginated A1",
        permissions=["read", "write"],
        integration_ids=[INTEGRATION_A1],
    )["token"]
    client = PostizClient(BASE_URL, api_key=token, _skip_throttle=True)
    url = f"{BASE_URL}/public/v1/posts"
    ids = []
    errors = {}
    for page in (0, 1):
        listed = client.session.get(
            url,
            headers=client._headers(),
            params={
                "startDate": "2025-02-01",
                "endDate": "2025-02-02",
                "includeAttachments": "true",
                "page": page,
            },
            timeout=(5, 20),
        )
        listed.raise_for_status()
        result = listed.json()
        assert result["total"] == 101
        assert result["page"] == page and result["limit"] == 100
        assert result["hasMore"] is (page == 0)
        assert len(result["posts"]) == (100 if page == 0 else 1)
        ids.extend(row["id"] for row in result["posts"])
        for row in result["posts"]:
            errors[row["id"]] = row.get("error")
            assert row["integration"]["id"] == INTEGRATION_A1
            assert "image" not in row
            assert row["attachments"][0]["alt"] == "example"
    assert ids == [f"contract-page-{i}" for i in range(102) if i != 1]
    assert "before posting again" in errors["contract-page-2"]
    assert "needs to be reconnected" in errors["contract-page-3"]
    assert errors["contract-page-4"] == "Please shorten the caption"
    assert errors["contract-page-5"] is None
    assert errors["contract-page-6"] is None
    assert errors["contract-page-7"] == "Legacy rejection"
    assert "internal transport" not in str(errors)
    assert "private provider" not in str(errors)

    for suffix, expected in ((1, 404), (0, 200)):
        edited = client.session.put(
            f"{url}/contract-page-{suffix}/date",
            headers=client._headers(),
            json={"date": "2099-06-01T12:00:00", "timezone": "America/Mexico_City"},
            timeout=(5, 20),
        )
        assert edited.status_code == expected
        if expected == 200:
            assert edited.json()["publishDate"] == "2099-06-01T18:00:00"


def test_actual_juston_client_reconnect_uses_the_row_id_and_stores_state() -> None:
    token = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract OAuth A1 reconnect",
        permissions=["read", "write"],
        integration_ids=[INTEGRATION_A1],
    )["token"]
    client = PostizClient(BASE_URL, api_key=token, _skip_throttle=True)
    url = client.get_social_connect_url(
        "telegram",
        refresh=INTEGRATION_A1,
        return_url="http://127.0.0.1:4567/juston-return?state=caller-state",
        state="caller-state",
    )
    assert url.startswith("http://127.0.0.1:")
    assert parse_qs(urlparse(url).query)["state"] == ["juston-http-oauth-state"]


def test_oauth_completion_posts_verified_callback_to_real_juston_receiver(
    monkeypatch,
) -> None:
    """Drive real HTTP setup, fake provider authorization, completion and callback."""
    app_import_started = time.monotonic()
    print("callback proof: importing production JustOn callback router", flush=True)
    # This test file lives outside JustOn's tests/ tree, so it does not receive
    # conftest's disposable DB and fake-secret setup. Install explicit local
    # settings before importing any JustOn DB/config/route modules.
    monkeypatch.setenv("DATABASE_URL", "sqlite:///:memory:")
    monkeypatch.setenv("AUTO_CREATE_SCHEMA", "1")
    monkeypatch.setenv("DISABLE_AUTO_MIGRATE", "1")
    monkeypatch.setenv("SECRET_KEY", "juston-http-fake-secret-key-for-callback-tests")
    monkeypatch.setenv("ANALYTICS_SECRET_KEY", "juston-http-fake-analytics-secret")
    monkeypatch.setenv("JWT_SECRET", os.environ["JWT_SECRET"])
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv("DEBUG", "1")
    monkeypatch.setenv("POSTIZ_URL", BASE_URL)
    monkeypatch.setenv("POSTIZ_API_KEY", "")
    monkeypatch.setenv(
        "POSTIZ_ENTERPRISE_JWT_SECRET", os.environ["POSTIZ_ENTERPRISE_JWT_SECRET"]
    )
    monkeypatch.setenv("POSTIZ_CALLBACK_REDIS_URL", os.environ["REDIS_URL"])
    import src.db.session as db_session
    from fastapi import FastAPI
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool
    from src.api.v1.onboarding import router as onboarding_router
    from src.crypto import encrypt_secret
    from src.db.models import Base, Org, OrgConfig, OrgPlatformPolicy
    from src.onboarding import postiz_enterprise as enterprise

    print(
        f"callback proof: callback router imports ready in {time.monotonic() - app_import_started:.1f}s",
        flush=True,
    )
    juston_app = FastAPI()
    juston_app.include_router(onboarding_router, prefix="/api/v1")

    api_key = os.environ["POSTIZ_CALLBACK_API_KEY"]
    jwt_secret = os.environ["POSTIZ_ENTERPRISE_JWT_SECRET"]
    monkeypatch.setenv("POSTIZ_URL", BASE_URL)
    monkeypatch.setenv("POSTIZ_ENTERPRISE_JWT_SECRET", jwt_secret)
    monkeypatch.setenv("POSTIZ_CALLBACK_REDIS_URL", os.environ["REDIS_URL"])
    monkeypatch.setenv("ENV", "development")
    enterprise.reset_callback_jti_store_for_tests()
    enterprise.reset_callback_redis_cache_for_tests()
    test_engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    def enable_foreign_keys(connection, _record) -> None:
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    event.listen(test_engine, "connect", enable_foreign_keys)
    Base.metadata.create_all(test_engine)
    test_session_factory = sessionmaker(
        bind=test_engine, autocommit=False, autoflush=False
    )
    monkeypatch.setattr(db_session, "engine", test_engine)
    monkeypatch.setattr(db_session, "SessionLocal", test_session_factory)
    db = test_session_factory()
    org = Org(name="Postiz callback HTTP proof", timezone="UTC")
    db.add(org)
    db.flush()
    db.add(OrgConfig(org_id=org.id, postiz_api_key=encrypt_secret(api_key)))
    db.add(
        OrgPlatformPolicy(
            org_id=org.id,
            platform="telegram",
            max_connected_channels=2,
        )
    )
    db.commit()

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(juston_app, log_level="error"))
    thread = threading.Thread(
        target=server.run, kwargs={"sockets": [sock]}, daemon=True
    )
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started, "JustOn callback HTTP server failed to start"
    print("callback proof: JustOn HTTP listener ready", flush=True)
    callback_url = f"http://127.0.0.1:{port}/api/v1/onboarding/postiz-callback"

    try:
        claims = {
            "apiKey": api_key,
            "provider": "telegram",
            "redirectUrl": "https://juston.example/return?state=caller-state",
            "webhookUrl": callback_url,
        }
        enterprise_params = jwt.encode(
            claims, os.environ["JWT_SECRET"], algorithm="HS256"
        )
        setup = requests.post(
            f"{BASE_URL}/enterprise/url",
            json={"params": enterprise_params},
            timeout=(5, 20),
        )
        setup.raise_for_status()
        enterprise_authorization_url = setup.text
        print("callback proof: enterprise OAuth setup HTTP returned", flush=True)
        assert enterprise_authorization_url.startswith("http://127.0.0.1:")
        enterprise_state = parse_qs(urlparse(enterprise_authorization_url).query)[
            "state"
        ][0]

        # The actual JustOn public client drives the public URL route and
        # reconnects by Postiz row id. It gets a distinct OAuth state from the
        # enterprise flow that registered the callback URL above.
        scoped_key = postiz_admin.mint_api_token(
            postiz_org_id=ORG_A,
            name="contract scoped callback A1",
            permissions=["read", "write"],
            integration_ids=[INTEGRATION_A1],
        )["token"]
        client = PostizClient(BASE_URL, api_key=scoped_key, _skip_throttle=True)
        public_authorization_url = client.get_social_connect_url(
            "telegram",
            refresh=INTEGRATION_A1,
            return_url=claims["redirectUrl"],
            state="caller-state",
        )
        public_state = parse_qs(urlparse(public_authorization_url).query)["state"][0]
        assert enterprise_state != public_state

        public_provider = requests.get(public_authorization_url, timeout=(5, 10))
        public_provider.raise_for_status()
        assert public_provider.json() == {"code": "fake-provider-oauth-code"}
        print("callback proof: fake provider HTTP authorization returned", flush=True)

        needs_consent = requests.post(
            f"{BASE_URL}/integrations/social-connect/telegram",
            json={
                "state": public_state,
                "code": public_provider.json()["code"],
                "timezone": "0",
            },
            timeout=(5, 10),
        )
        assert needs_consent.status_code == 428
        public_completion = requests.post(
            f"{BASE_URL}/integrations/social-connect/telegram",
            json={
                "state": public_state,
                "confirmed": True,
                "code": public_provider.json()["code"],
                "timezone": "0",
                "refresh": INTEGRATION_A1,
            },
            timeout=(5, 30),
        )
        public_completion.raise_for_status()
        public_result = public_completion.json()
        print("callback proof: public reconnect completion HTTP returned", flush=True)
        assert public_result["id"] == INTEGRATION_A1
        assert public_result["internalId"] == "juston-account-a1"
        assert public_result["returnURL"] == claims["redirectUrl"]
        assert "token" not in public_result
        assert "refreshToken" not in public_result
        replay_state = requests.post(
            f"{BASE_URL}/integrations/social-connect/telegram",
            json={
                "state": public_state,
                "code": "fake-provider-oauth-code",
                "timezone": "0",
            },
            timeout=(5, 10),
        )
        assert replay_state.status_code == 400

        # Complete the separately initialized enterprise state. This is the
        # only flow associated with the JustOn callback endpoint.
        enterprise_provider = requests.get(
            enterprise_authorization_url, timeout=(5, 10)
        )
        enterprise_provider.raise_for_status()
        enterprise_completion = requests.post(
            f"{BASE_URL}/integrations/social-connect/telegram",
            json={
                "state": enterprise_state,
                "confirmed": True,
                "code": enterprise_provider.json()["code"],
                "timezone": "0",
            },
            timeout=(5, 30),
        )
        enterprise_completion.raise_for_status()
        enterprise_result = enterprise_completion.json()
        print("callback proof: enterprise completion HTTP returned", flush=True)
        assert enterprise_result["id"] == INTEGRATION_A1
        assert enterprise_result["internalId"] == "juston-account-a1"
        assert enterprise_result["returnURL"] == claims["redirectUrl"]
        assert "token" not in enterprise_result
        assert "refreshToken" not in enterprise_result

        # The completion HTTP handler delivered its signed JWT to the running
        # JustOn application. Replay that same event over HTTP: it is accepted
        # as a duplicate and does not sync a second time.
        import redis

        cache = redis.Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
        callback_body = cache.get("juston-http:callback-body")
        assert callback_body
        callback_payload = json.loads(callback_body)
        callback_claims = jwt.decode(
            callback_payload["params"],
            jwt_secret,
            algorithms=["HS256"],
            issuer="postiz",
            audience="juston",
        )
        assert callback_claims["exp"] - callback_claims["iat"] == 300
        assert callback_claims["jti"]

        # Read the response captured from the real completion handler's
        # originalFetch call. This proves completion itself reached JustOn and
        # was accepted, before any explicit replay request is sent below.
        delivery_evidence = cache.get("juston-http:callback-response")
        assert delivery_evidence
        initial = json.loads(delivery_evidence)
        assert initial["status"] == 200
        initial_body = json.loads(initial["body"])
        assert initial_body["ok"] is True
        assert initial_body.get("duplicate") is not True
        assert initial_body["channels_created"] + initial_body["channels_updated"] >= 1

        replay = requests.post(callback_url, json=callback_payload, timeout=(5, 10))
        replay.raise_for_status()
        assert replay.json()["duplicate"] is True
        assert replay.json()["channels_created"] == 0
        assert replay.json()["channels_updated"] == 0

        # A deployed runtime with no reachable replay store fails closed with
        # HTTP 503 before syncing. This is a separate fresh event.
        monkeypatch.setenv("ENV", "production")
        monkeypatch.delenv("POSTIZ_CALLBACK_REDIS_URL", raising=False)
        monkeypatch.delenv("REDIS_URL", raising=False)
        enterprise.reset_callback_redis_cache_for_tests()
        unavailable_token = jwt.encode(
            {
                "apiKey": api_key,
                "iss": "postiz",
                "aud": "juston",
                "iat": int(time.time()),
                "exp": int(time.time()) + 300,
                "jti": "oauth-complete-redis-unavailable",
            },
            jwt_secret,
            algorithm="HS256",
        )
        unavailable = requests.post(
            callback_url, json={"params": unavailable_token}, timeout=(5, 10)
        )
        assert unavailable.status_code == 503
        assert "replay protection is temporarily unavailable" in unavailable.text
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        sock.close()
        db.close()
        test_engine.dispose()
        enterprise.reset_callback_jti_store_for_tests()
        enterprise.reset_callback_redis_cache_for_tests()


def test_schedule_two_messages_then_cancel_the_whole_group() -> None:
    from datetime import datetime, timedelta

    token = postiz_admin.mint_api_token(
        postiz_org_id=ORG_A,
        name="contract schedule A1",
        permissions=["read", "write"],
        integration_ids=[INTEGRATION_A1],
    )["token"]
    client = PostizClient(BASE_URL, api_key=token, _skip_throttle=True)
    response = client.session.post(
        f"{BASE_URL}/public/v1/posts",
        headers=client._headers(),
        json={
            "type": "schedule",
            "shortLink": False,
            "date": (datetime.now(UTC) + timedelta(days=2)).isoformat(),
            "tags": [],
            "posts": [
                {
                    "integration": {"id": INTEGRATION_A1},
                    "settings": {},
                    "value": [
                        {
                            "content": "JustOn contract schedule part one<script>alert(1)</script>",
                            "image": [],
                        },
                        {"content": "JustOn contract schedule part two", "image": []},
                    ],
                }
            ],
        },
        timeout=(5.0, 30.0),
    )
    response.raise_for_status()
    created = response.json()
    root_id = created[0]["postId"]
    moved = client.session.put(
        f"{BASE_URL}/public/v1/posts/{root_id}/date",
        headers=client._headers(),
        json={"date": "2099-06-01T18:00:00Z"},
        timeout=(5, 20),
    )
    moved.raise_for_status()
    assert moved.json() == {"postId": root_id, "publishDate": "2099-06-01T18:00:00"}

    status = client.session.get(
        f"{BASE_URL}/public/v1/internal/posts/status",
        headers=client._headers(),
        params={"ids": root_id},
        timeout=(5.0, 20.0),
    )
    status.raise_for_status()
    root = status.json()["posts"][0]
    group = root["group"]
    cancelled = client.session.delete(
        f"{BASE_URL}/public/v1/posts/group/{group}",
        headers=client._headers(),
        timeout=(5.0, 20.0),
    )
    cancelled.raise_for_status()
    assert cancelled.status_code != 404

    # Read after the DELETE through the actual HTTP caller. The Nest test also
    # checks both persisted rows' deletedAt values and the unaffected seed row.
    after = client.get_posts_status([root_id])
    assert after == []
