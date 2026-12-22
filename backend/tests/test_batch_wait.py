from unittest.mock import AsyncMock

import pytest

from app import main
from app.models import ErrorCode, JobFailure, Operation


@pytest.mark.parametrize(
    ("count", "units", "wait"),
    [(0, 20, 0), (40, 20, 0), (41, 20, 10), (60, 20, 29), (60, 1, 10)],
)
async def test_batch_wait(monkeypatch, count, units, wait):
    monkeypatch.setattr(main.time, "time", lambda: 3600.25)
    redis = AsyncMock()
    scores = list(range(10, 10 + count))

    async def zrange(key, start, end, withscores):
        assert key == "rate:local:user" and start == end and withscores
        return [("file", scores[start])] if -len(scores) <= start < 0 else []

    redis.zrange.side_effect = zrange
    assert await main.batch_delay(redis, "rate:local:user", 60, units) == wait
    redis.zadd.assert_not_called()


async def test_ai_rate_wait_and_expiry(monkeypatch):
    redis = AsyncMock()
    monkeypatch.setattr(main.time, "time", lambda: 3700.1)
    redis.zrange.return_value = [("file", 101.5)]
    with pytest.raises(JobFailure) as failure:
        await main.consume_rate(redis, "user", Operation.UPSCALE, 20)
    assert failure.value.code == ErrorCode.RATE_LIMITED
    assert failure.value.details == {"retryAfterSeconds": 2}
    redis.zrange.assert_awaited_once_with("rate:ai:user", -1, -1, withscores=True)
    redis.zadd.assert_not_called()
    monkeypatch.setattr(main.time, "time", lambda: 3701.5)
    await main.consume_rate(redis, "user", Operation.UPSCALE, 20)
    assert len(redis.zadd.await_args.args[1]) == 20
