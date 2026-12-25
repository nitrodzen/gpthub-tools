from unittest.mock import AsyncMock

import httpx
import pytest
from redis.exceptions import RedisError

from app import main
from app.storage import token_digest

TOKEN = "test-capability-for-position"


@pytest.fixture
def redis(monkeypatch):
    client = AsyncMock()
    client.hgetall.return_value = {
        "job_id": "mine",
        "token_hash": token_digest(TOKEN),
        "operation": "upscale",
        "status": "queued",
        "created_at": "2026-07-11T00:00:00Z",
        "expires_at": "2026-07-11T02:00:00Z",
        "wait_for": "previous-private-id",
    }
    monkeypatch.setattr(main.app.state, "redis", client, raising=False)
    return client


async def status(token=TOKEN):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test"
    ) as api:
        return await api.get("/api/jobs/mine", headers={"X-Capability-Token": token})


@pytest.mark.parametrize(("operation", "lane"), [("upscale", "ai"), ("pdf-merge", "local")])
@pytest.mark.parametrize(
    ("reply", "position", "waiting"),
    [(2, 2, False), (1, 1, False), (-1, None, True), (0, None, False)],
)
async def test_queue_position_is_private_and_lane_specific(
    redis, operation, lane, reply, position, waiting
):
    redis.hgetall.return_value["operation"] = operation
    redis.eval.return_value = reply
    response = await status()
    assert response.status_code == 200
    assert response.json()["queuePosition"] == position
    assert response.json()["waitingForPrevious"] is waiting
    assert "previous-private-id" not in response.text
    assert "token_hash" not in response.text
    assert redis.eval.await_args.args[2:6] == (lane, f"followups:{lane}", "job:mine", "mine")


@pytest.mark.parametrize("state", ["running", "succeeded", "failed", "cancelled"])
async def test_nonwaiting_jobs_do_not_query_queue(redis, state):
    redis.hgetall.return_value["status"] = state
    response = await status()
    assert response.json()["queuePosition"] is None
    assert response.json()["waitingForPrevious"] is False
    redis.eval.assert_not_awaited()


async def test_queue_lookup_requires_authorization(redis):
    response = await status("incorrect-capability")
    assert response.status_code == 403
    assert "queuePosition" not in response.text
    redis.eval.assert_not_awaited()


async def test_status_survives_queue_lookup_error(redis):
    redis.eval.side_effect = RedisError("unavailable")
    response = await status()
    assert response.status_code == 200
    assert response.json()["status"] == "queued"
    assert response.json()["queuePosition"] is None
    assert response.json()["waitingForPrevious"] is False
