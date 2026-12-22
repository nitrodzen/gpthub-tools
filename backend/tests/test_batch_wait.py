from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app import admission, main
from app.models import AI_OPERATIONS, Operation


@pytest.fixture
def redis(monkeypatch):
    client = AsyncMock()
    client.eval.return_value = 0
    monkeypatch.setattr(main.app.state, "redis", client, raising=False)
    monkeypatch.setattr(
        admission.shutil, "disk_usage", lambda _: SimpleNamespace(free=100 * 1024**3)
    )
    return client


@pytest.fixture
async def api(redis):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test"
    ) as client:
        yield client


@pytest.mark.parametrize("operation", list(Operation))
async def test_probes_use_queue_capacity_not_file_counts(api, redis, operation):
    lane = "ai" if operation in AI_OPERATIONS else "local"
    for count in (1, 20, 20, 20, 20):
        response = await api.get(f"/api/batch-wait/{operation.value}?units={count}&size=4096")
        assert response.json() == {"retryAfterSeconds": 0}
        args = redis.eval.await_args.args
        assert args[2:4] == (lane, f"uploads:{lane}")
        assert args[-4:-1] == (4096, admission.UPLOAD_BUDGET, "")
        assert not any(str(arg).startswith("rate:") for arg in args)
    redis.zadd.assert_not_called()


async def test_busy_rejects_before_reading_upload(api, redis):
    redis.eval.return_value = 5
    response = await api.get("/api/batch-wait/upscale?units=2")
    assert response.json() == {"retryAfterSeconds": 5}

    async def unread_body():
        pytest.fail("busy upload must not be read")
        yield b"body"

    response = await api.post(
        "/api/jobs/upscale",
        headers={"content-type": "multipart/form-data; boundary=example"},
        content=unread_body(),
    )
    assert response.status_code == 429
    assert response.headers["retry-after"] == "5"
    assert response.json()["error"]["details"] == {"retryAfterSeconds": 5}
    assert redis.eval.await_args.args[-2]
    redis.zrem.assert_not_called()


async def test_capacity_is_released_on_validation_error(api, redis):
    response = await api.post("/api/jobs/ocr", content=b"")
    assert response.status_code == 422
    token = redis.eval.await_args.args[-2]
    redis.zrem.assert_awaited_once_with("uploads:local", token)


async def test_low_disk_waits_without_allocating(api, redis, monkeypatch):
    monkeypatch.setattr(admission.shutil, "disk_usage", lambda _: SimpleNamespace(free=1))
    response = await api.get("/api/batch-wait/image-convert?units=1")
    assert response.json()["retryAfterSeconds"] == 30
    redis.eval.assert_not_called()


def test_public_proxy_address_is_stable():
    def client(chain):
        return admission.client_hash(SimpleNamespace(headers={"x-forwarded-for": chain}))

    expected = client("192.0.2.1, 127.0.0.1")
    assert client("192.0.2.8, 192.0.2.1, 127.0.0.1") == expected
    assert client("192.0.2.2, 127.0.0.1") != expected
