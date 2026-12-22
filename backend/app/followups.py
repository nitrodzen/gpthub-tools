"""Persist the order of uploaded batches independently of the browser."""

from __future__ import annotations

import asyncio
import logging
import time

from arq.connections import ArqRedis
from redis.asyncio import Redis

from .config import settings

logger = logging.getLogger(__name__)


async def schedule(
    redis: Redis, queue: ArqRedis, lane: str, job_id: str, previous: str | None
) -> None:
    if previous:
        # Count deferred jobs against the same capacity as regular ARQ jobs.
        async with redis.pipeline(transaction=True) as pipe:
            pipe.hset(f"job:{job_id}", "wait_for", previous)
            pipe.zadd(f"followups:{lane}", {job_id: time.time() + settings.job_ttl_seconds})
            await pipe.execute()
    else:
        queued = await queue.enqueue_job("run_operation", job_id, _queue_name=lane, _job_id=job_id)
        if queued is None:
            raise RuntimeError("The job could not be queued")


async def dispatch(redis: Redis, queue: ArqRedis, lane: str) -> None:
    pending = f"followups:{lane}"
    for job_id in await redis.zrange(pending, 0, -1):
        status, previous = await redis.hmget(f"job:{job_id}", "status", "wait_for")
        if status == "queued" and previous:
            if await redis.hget(f"job:{previous}", "status") in {"queued", "running"}:
                continue
            # ARQ deduplicates by job ID if the API restarts between these commands.
            await queue.enqueue_job("run_operation", job_id, _queue_name=lane, _job_id=job_id)
        await redis.zrem(pending, job_id)


async def dispatch_loop(redis: Redis, queue: ArqRedis) -> None:
    while True:
        for lane in ("local", "ai"):
            try:
                await dispatch(redis, queue, lane)
            except Exception:
                logger.exception("Could not dispatch pending %s batches", lane)
        await asyncio.sleep(1)
