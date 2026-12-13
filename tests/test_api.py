"""API-level tests for the Vercel function, run through the local Vercel stand-in (tests/dev-server.mjs)
with fakes for Upstash Redis, Vercel Blob (tests/mock-blob.mjs) and the Anthropic API
(tests/mock_anthropic.py). No real API is ever called.

    pip install pytest httpx fastapi uvicorn
    python -m pytest -q tests/test_api.py
"""
import base64
import contextlib
import hashlib
import hmac
import json
import os
import socket
import subprocess
import sys
import time

import httpx
import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BLOB_PORT, ANTH_PORT = 8795, 8799
BLOB_TOKEN = "vercel_blob_rw_teststore_secretvalue"
PASSWORD = "plant-pass-123"
SECRET = "s" * 48
FAKE_KEY = "test-anthropic-key-not-real"


def _wait(port, t=15):
    end = time.time() + t
    while time.time() < end:
        with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", port), 0.3):
            return
        time.sleep(0.1)
    raise RuntimeError(f"port {port} did not open")


@pytest.fixture(scope="session", autouse=True)
def fakes():
    procs = [subprocess.Popen([sys.executable, "-m", "uvicorn", "mock_anthropic:app", "--port", str(ANTH_PORT)], cwd=HERE,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL),
             subprocess.Popen(["node", "mock-blob.mjs"], cwd=HERE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              env={**os.environ, "MOCK_BLOB_PORT": str(BLOB_PORT), "MOCK_BLOB_TOKEN": BLOB_TOKEN})]
    _wait(ANTH_PORT); _wait(BLOB_PORT)
    yield
    for p in procs:
        p.terminate()


_port = [8810]


@contextlib.contextmanager
def app(**overrides):
    """Start the function behind the Vercel stand-in. Pass a key=None to leave a variable unset."""
    base = {"APP_PASSWORD": PASSWORD, "SECRET_KEY": SECRET, "ANTHROPIC_API_KEY": FAKE_KEY,
            "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{ANTH_PORT}", "BLOB_READ_WRITE_TOKEN": BLOB_TOKEN,
            "VERCEL_BLOB_API_URL": f"http://127.0.0.1:{BLOB_PORT}"}
    base.update(overrides)
    env = {k: v for k, v in os.environ.items() if k not in base and not k.startswith(("KV_", "UPSTASH_", "BLOB_"))}
    env.update({k: v for k, v in base.items() if v is not None})
    _port[0] += 2
    port = _port[0]
    env["PORT"] = str(port)
    p = subprocess.Popen(["node", "dev-server.mjs"], cwd=HERE, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        _wait(port)
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", follow_redirects=False, timeout=30) as c:
            yield c
    finally:
        p.terminate()
        p.wait(5)


def login(c, name="Ali", pw=PASSWORD):
    r = c.post("/api/login", data={"name": name, "password": pw})
    return r


def blob_mode(mode):
    httpx.post(f"http://127.0.0.1:{BLOB_PORT}/__mode", json={"mode": mode})


def blob_log():
    return httpx.get(f"http://127.0.0.1:{BLOB_PORT}/__log").json()


JPEG = base64.b64decode("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP////////////////////////////////////////////////////////////"
                        "//////////////////////////2wBDAf//////////////////////////////////////////////////////////////"
                        "////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAA"
                        "AAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAA/9k=")


# ------------------------------------------------------------------ 3. required security settings
@pytest.mark.parametrize("missing", ["APP_PASSWORD", "SECRET_KEY"])
def test_missing_security_variable_refuses_login_and_data(missing):
    with app(**{missing: None}) as c:
        h = c.get("/api/health").json()
        assert h["security"] is False and h["ok"] is False
        assert any(missing in p for p in h["problems"])
        r = login(c)
        assert r.status_code == 303 and r.headers["location"].endswith("e=config")
        assert "set-cookie" not in r.headers
        r = c.get("/api/me")
        assert r.status_code == 503 and r.json()["code"] == "server_not_configured"
        assert c.get("/api/db/version").status_code == 503
        assert c.post("/api/sample", json={"prompt": "x", "images": []}).status_code == 503


def test_short_secrets_are_rejected():
    with app(SECRET_KEY="too-short") as c:
        assert c.get("/api/health").json()["security"] is False
        assert login(c).headers["location"].endswith("e=config")
    with app(APP_PASSWORD="1234") as c:
        assert c.get("/api/health").json()["security"] is False


def test_forged_and_stale_sessions_are_rejected():
    with app() as c:
        assert login(c, pw="wrong").headers["location"].endswith("e=1")
        r = login(c)
        assert r.status_code == 303 and "lbd_session=" in r.headers["set-cookie"]
        good = c.cookies.get("lbd_session")
        assert c.get("/api/me").json()["name"] == "Ali"
        # same name, signature made with a key the server does not have
        fake = base64.urlsafe_b64encode(b"Admin").decode().rstrip("=") + "." + hmac.new(b"guess", b"Admin", hashlib.sha256).hexdigest()[:32]
        c.cookies.clear()
        c.cookies.set("lbd_session", fake)
        assert c.get("/api/me").status_code == 401
        c.cookies.clear()
        c.cookies.set("lbd_session", good[:-4] + "0000")                 # tampered signature
        assert c.get("/api/me").status_code == 401
    # a password change signs everybody out
    with app(APP_PASSWORD="new-plant-pass-456") as c2:
        c2.cookies.set("lbd_session", good)
        assert c2.get("/api/me").status_code == 401


def test_secrets_are_never_returned():
    with app() as c:
        login(c)
        blob = json.dumps([c.get("/api/health").json(), c.get("/api/me").json()])
        for secret in (FAKE_KEY, PASSWORD, SECRET, BLOB_TOKEN):
            assert secret not in blob
        assert FAKE_KEY not in c.get("/static/shim.js").text and FAKE_KEY not in c.get("/").text


def test_static_pages_send_security_headers():
    with app() as c:
        r = c.get("/")
        assert r.status_code == 200
        assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
        assert r.headers["x-frame-options"] == "DENY"


# ------------------------------------------------------------------ database routes
def test_record_routes_roundtrip_and_paging():
    with app() as c:
        assert c.get("/api/db/version").status_code == 401          # signed out
        login(c)
        v0 = c.get("/api/db/version").json()["v"]
        assert c.put("/api/db/doc", params={"path": "readings/r1"}, json={"a": 1, "m": {"x": 1}}).status_code == 200
        assert c.patch("/api/db/doc", params={"path": "readings/r1"}, json={"b": 2, "m": {"y": 2}}).status_code == 200
        assert c.get("/api/db/doc", params={"path": "readings/r1"}).json()["data"] == {"a": 1, "b": 2, "m": {"x": 1, "y": 2}}
        assert c.get("/api/db/version").json()["v"] != v0
        assert c.patch("/api/db/doc", params={"path": "readings/nope"}, json={"a": 1}).status_code == 400
        for bad in ("readings", "../etc", "a/b/c", "readings/<x>"):
            assert c.get("/api/db/doc", params={"path": bad}).status_code == 400
        assert c.put("/api/db/doc", params={"path": "readings/r2"}, content=b"[1,2]",
                     headers={"content-type": "application/json"}).status_code == 400
        big = {"x": "a" * 400_000}
        assert c.put("/api/db/doc", params={"path": "readings/big"}, json=big).status_code == 413
        for i in range(450):                                         # > one page (400)
            c.put("/api/db/doc", params={"path": f"bulk/d{i:04d}"}, json={"i": i})
        p1 = c.get("/api/db/collection", params={"path": "bulk"}).json()
        assert len(p1["docs"]) == 400 and p1["next"] == 400 and p1["total"] == 450
        p2 = c.get("/api/db/collection", params={"path": "bulk", "offset": p1["next"]}).json()
        assert len(p2["docs"]) == 50 and p2["next"] is None
        assert c.delete("/api/db/doc", params={"path": "readings/r1"}).status_code == 200
        assert c.get("/api/db/doc", params={"path": "readings/r1"}).json()["exists"] is False


def test_missing_database_is_reported():
    with app(NO_REDIS="1") as c:
        assert c.get("/api/health").json()["database"] is False
        login(c)
        r = c.get("/api/db/version")
        assert r.status_code == 503 and r.json()["code"] == "db_missing"


# ------------------------------------------------------------------ 2. private-only image storage
def test_private_upload_and_signed_in_read():
    blob_mode("ok")
    with app() as c:
        login(c)
        r = c.post("/api/assets", params={"type": "image/jpeg"}, content=JPEG, headers={"content-type": "application/octet-stream"})
        assert r.status_code == 200, r.text
        aid = r.json()["id"]
        log = blob_log()["log"]
        assert [e["access"] for e in log] == ["private"]
        got = c.get(f"/_blob/{aid}")
        assert got.status_code == 200 and got.content == JPEG and got.headers["content-type"] == "image/jpeg"
        c.cookies.clear()
        assert c.get(f"/_blob/{aid}").status_code == 401             # images need a session
        assert c.get("/_blob/" + "0" * 32).status_code == 401


@pytest.mark.parametrize("mode", ["deny_private", "down"])
def test_failed_private_upload_never_falls_back_to_public(mode):
    blob_mode(mode)
    try:
        with app() as c:
            login(c)
            r = c.post("/api/assets", params={"type": "image/jpeg"}, content=JPEG, headers={"content-type": "application/octet-stream"})
            assert r.status_code == 503 and r.json()["code"] == "storage_unavailable"
            log = blob_log()
            assert log["log"] and all(e["access"] == "private" for e in log["log"]), log
            assert log["stored"] == 0 or all(e["access"] != "public" for e in log["log"])
    finally:
        blob_mode("ok")


def test_upload_refused_without_blob_store():
    with app(BLOB_READ_WRITE_TOKEN=None) as c:
        assert c.get("/api/health").json()["images"] is False
        login(c)
        r = c.post("/api/assets", params={"type": "image/jpeg"}, content=JPEG)
        assert r.status_code == 503 and r.json()["code"] == "capability_disabled"


def test_upload_type_and_size_limits():
    with app() as c:
        login(c)
        assert c.post("/api/assets", params={"type": "text/html"}, content=b"<script>").status_code == 400
        r = c.post("/api/assets", params={"type": "image/jpeg"}, content=b"\xff" * 3_900_000)
        assert r.status_code == 413


# ------------------------------------------------------------------ 4. oversized requests / Claude route
def test_oversized_sample_requests_are_refused():
    with app() as c:
        login(c)
        # under Vercel's platform limit but over the function's own limit -> clean JSON 413
        body = json.dumps({"prompt": "x", "images": [{"type": "image/jpeg", "data": "A" * 4_420_000}]})
        r = c.post("/api/sample", content=body, headers={"content-type": "application/json"})
        assert r.status_code == 413 and r.json()["code"] == "payload_too_large"
        # over the platform limit -> rejected before the function runs (as on Vercel)
        body = json.dumps({"prompt": "x", "images": [{"type": "image/jpeg", "data": "A" * 4_700_000}]})
        assert c.post("/api/sample", content=body, headers={"content-type": "application/json"}).status_code == 413


def test_sample_input_validation():
    with app() as c:
        login(c)
        img = {"type": "image/jpeg", "data": base64.b64encode(JPEG).decode()}
        assert c.post("/api/sample", json={"prompt": "x", "images": [img] * 6}).status_code == 400
        assert c.post("/api/sample", json={"prompt": "x", "images": [{"type": "text/html", "data": "AAAA"}]}).status_code == 400
        assert c.post("/api/sample", json={"prompt": "x", "images": [{"type": "image/jpeg", "data": "not base64!"}]}).status_code == 400


def test_sample_uses_server_key_and_confirmed_model():
    with app() as c:
        login(c)
        before = len(httpx.get(f"http://127.0.0.1:{ANTH_PORT}/calls").json())
        img = {"type": "image/jpeg", "data": base64.b64encode(JPEG).decode()}
        r = c.post("/api/sample", json={"prompt": "flow totaliser test", "images": [img, img]})
        assert r.status_code == 200 and "39001.777" in r.json()["text"]
        call = httpx.get(f"http://127.0.0.1:{ANTH_PORT}/calls").json()[before]
        assert call == {"key": FAKE_KEY, "images": 2, "model": "claude-sonnet-5-5"}
    with app(ANTHROPIC_API_KEY=None) as c:
        login(c)
        assert c.get("/api/me").json()["claude"] is False
        r = c.post("/api/sample", json={"prompt": "x", "images": []})
        assert r.status_code == 503 and r.json()["code"] == "unavailable"


def test_claude_failures_are_named_not_hidden():
    """A Claude error must reach the page with a cause the owner can act on."""
    img = {"type": "image/jpeg", "data": base64.b64encode(JPEG).decode()}
    for key, code in [("fake-no-credit", "billing"), ("fake-revoked", "bad_key")]:
        with app(ANTHROPIC_API_KEY=key) as c:
            login(c)
            r = c.post("/api/sample", json={"prompt": "x", "images": [img]})
            assert r.status_code == 502 and r.json()["code"] == code, r.text
            assert key not in r.text


def test_clear_records_needs_the_team_password():
    with app() as c:
        login(c)
        for i in range(3):
            c.put("/api/db/doc", params={"path": f"readings/r{i}"}, json={"date": "2026-11-0" + str(i + 1)})
        c.put("/api/db/doc", params={"path": "documents/d1"}, json={"pages": []})
        r = c.post("/api/db/clear", json={"password": "wrong", "all": True})
        assert r.status_code == 403 and r.json()["code"] == "wrong_password"
        assert c.post("/api/db/clear", json={"password": PASSWORD, "readings": ["../x"]}).status_code == 400
        r = c.post("/api/db/clear", json={"password": PASSWORD, "readings": ["r0", "r1"]})
        assert r.status_code == 200 and r.json()["readings"] == 2
        assert c.get("/api/db/collection", params={"path": "readings"}).json()["total"] == 1
        r = c.post("/api/db/clear", json={"password": PASSWORD, "all": True})
        assert r.json()["readings"] == 1 and r.json()["documents"] == 1
        assert c.get("/api/db/collection", params={"path": "documents"}).json()["total"] == 0
        c.cookies.clear()
        assert c.post("/api/db/clear", json={"password": PASSWORD, "all": True}).status_code == 401
