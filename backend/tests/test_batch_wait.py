import json
from types import SimpleNamespace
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


@pytest.mark.parametrize(
    "operation",
    [
        Operation.IMAGE_CONVERT,
        Operation.DOCUMENT_CONVERT,
        Operation.WORD_TO_EXCEL,
        Operation.EXCEL_TO_WORD,
        Operation.PDF_MERGE,
        Operation.PDF_SPLIT,
        Operation.IMAGES_TO_PDF,
        Operation.PDF_TO_IMAGES,
    ],
)
async def test_conversions_skip_both_quota_checks(operation):
    redis = AsyncMock()
    request = SimpleNamespace(
        headers={}, client=None, app=SimpleNamespace(state=SimpleNamespace(redis=redis))
    )
    for _ in range(4):
        response = await main.batch_wait(request, operation, 20)
        assert json.loads(response.body) == {"retryAfterSeconds": 0}
        await main.consume_rate(redis, "user", operation, 20)
    assert not redis.mock_calls


@pytest.mark.parametrize(
    ("operation", "bucket", "limit"),
    [
        (Operation.OCR, "local", 60),
        (Operation.UPSCALE_PREVIEW, "preview", 80),
        (Operation.UPSCALE, "ai", 20),
        (Operation.IMAGE_ENHANCE, "ai", 20),
        (Operation.IMAGE_PIPELINE, "ai", 20),
        (Operation.REMOVE_BACKGROUND, "ai", 20),
    ],
)
async def test_metered_tools_still_wait(monkeypatch, operation, bucket, limit):
    monkeypatch.setattr(main.time, "time", lambda: 102.0)
    monkeypatch.setattr(main, "ip_digest", lambda ip: "user")
    redis = AsyncMock()
    redis.zrange.return_value = [("file", 100.0)]
    request = SimpleNamespace(
        headers={}, client=None, app=SimpleNamespace(state=SimpleNamespace(redis=redis))
    )
    response = await main.batch_wait(request, operation, 1)
    assert json.loads(response.body) == {"retryAfterSeconds": 3598}
    redis.zrange.assert_awaited_once_with(f"rate:{bucket}:user", -limit, -limit, withscores=True)
    with pytest.raises(JobFailure) as failure:
        await main.consume_rate(redis, "user", operation, 1)
    assert failure.value.code == ErrorCode.RATE_LIMITED
    redis.zadd.assert_not_called()
