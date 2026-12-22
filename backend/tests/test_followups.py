from unittest.mock import AsyncMock, MagicMock

import pytest

from app.followups import dispatch, schedule


async def test_pending_batch_is_recoverable_without_a_browser():
    redis, queue = AsyncMock(), AsyncMock()
    pipeline = MagicMock()
    pipeline.execute = AsyncMock()
    redis.pipeline = MagicMock()
    redis.pipeline.return_value.__aenter__.return_value = pipeline
    await schedule(redis, queue, "local", "second", "first")
    pipeline.hset.assert_called_once_with("job:second", "wait_for", "first")
    assert pipeline.zadd.call_args.args[0] == "followups:local"
    pipeline.execute.assert_awaited_once()
    queue.enqueue_job.assert_not_called()


@pytest.mark.parametrize("status", ["queued", "running", "succeeded", "failed", "cancelled", None])
async def test_batches_wait_for_predecessor_and_dispatch_once(status):
    redis, queue = AsyncMock(), AsyncMock()
    redis.zrange.return_value = ["second"]
    redis.hmget.return_value = ["queued", "first"]
    redis.hget.return_value = status
    await dispatch(redis, queue, "ai")
    if status in {"queued", "running"}:
        queue.enqueue_job.assert_not_called()
        redis.zrem.assert_not_called()
    else:
        queue.enqueue_job.assert_awaited_once_with(
            "run_operation", "second", _queue_name="ai", _job_id="second"
        )
        redis.zrem.assert_awaited_once_with("followups:ai", "second")


async def test_retry_after_redis_error_and_skip_cancelled():
    redis, queue = AsyncMock(), AsyncMock()
    redis.zrange.return_value = ["second"]
    redis.hmget.return_value = ["queued", "first"]
    redis.hget.return_value = "succeeded"
    queue.enqueue_job.side_effect = ConnectionError
    with pytest.raises(ConnectionError):
        await dispatch(redis, queue, "local")
    redis.zrem.assert_not_called()
    redis.hmget.return_value = ["cancelled", "first"]
    await dispatch(redis, queue, "local")
    assert queue.enqueue_job.await_count == 1
    redis.zrem.assert_awaited_once()
