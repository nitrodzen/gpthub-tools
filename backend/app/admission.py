"""Short-lived upload reservations for the two existing ARQ queues."""

from __future__ import annotations

import shutil
import time
import uuid

from fastapi import Request
from fastapi.routing import APIRoute
from redis.asyncio import Redis

from .config import settings
from .models import AI_OPERATIONS, ErrorCode, JobFailure, Operation
from .storage import active_jobs_key, ip_digest

# Two workers per queue, with space for two more waves of jobs.
QUEUE_CAPACITY = 6
# The API has a 512 MiB temporary filesystem shared by all multipart uploads.
UPLOAD_BUDGET = 420 * 1024 * 1024
DISK_RESERVE = 2 * QUEUE_CAPACITY * (settings.max_job_bytes + settings.max_result_bytes)

# ARQ keeps running jobs in the queue until completion. Count uploads that
# haven't reached enqueue_job yet, too. GET probes never reserve or spend slots.
_ADMIT = """
local now, capacity, per_ip, size, budget, token = tonumber(ARGV[1]), tonumber(ARGV[2]),
    tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), ARGV[6]
local own, other, active, burst = KEYS[2], KEYS[3], KEYS[4], KEYS[5]
redis.call('ZREMRANGEBYSCORE', own, '-inf', now)
redis.call('ZREMRANGEBYSCORE', other, '-inf', now)
redis.call('ZREMRANGEBYSCORE', burst, '-inf', now - 10)
if redis.call('ZCARD', burst) >= 12 then return 10 end
local kind = redis.call('TYPE', active)['ok']
if kind == 'zset' and redis.call('ZCOUNT', active, now, '+inf') >= per_ip then
    return 4
end
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now)
local queued = redis.call('ZCARD', KEYS[1]) + redis.call('ZCARD', KEYS[6])
if queued + redis.call('ZCARD', own) >= capacity then
    return 5
end
local used, uploading = 0, 0
for _, pending in ipairs({own, other}) do
    for _, member in ipairs(redis.call('ZRANGE', pending, 0, -1)) do
        local bytes, owner = string.match(member, '^(%d+):(%x+):')
        used = used + tonumber(bytes)
        if owner == ARGV[7] then uploading = uploading + 1 end
    end
end
if uploading >= per_ip then return 4 end
if used + size > budget then return 3 end
if token ~= '' then
    redis.call('ZADD', own, now + 900, token)
    redis.call('EXPIRE', own, 910)
    redis.call('ZADD', burst, now, token)
    redis.call('EXPIRE', burst, 11)
end
return 0
"""


def queue_name(operation: Operation) -> str:
    return "ai" if operation in AI_OPERATIONS else "local"


def client_hash(request: Request) -> str:
    # The public proxy appends its peer and the loopback gateway appends
    # the proxy. Ignore any earlier values supplied by the caller.
    chain = request.headers.get("x-forwarded-for", "").rsplit(",", 2)
    peer = chain[-2] if len(chain) > 1 else chain[-1]
    return ip_digest(peer.strip() or (request.client.host if request.client else "unknown"))


async def admission_wait(
    redis: Redis, operation: Operation, ip_hash: str, size: int, token: str = ""
) -> int:
    if shutil.disk_usage(settings.jobs_root).free < DISK_RESERVE:
        return 30
    lane = queue_name(operation)
    other = "local" if lane == "ai" else "ai"
    return int(
        await redis.eval(
            _ADMIT,
            6,
            lane,
            f"uploads:{lane}",
            f"uploads:{other}",
            active_jobs_key(ip_hash),
            f"starts:{ip_hash}",
            f"followups:{lane}",
            time.time(),
            QUEUE_CAPACITY,
            settings.max_active_jobs_per_ip,
            size,
            UPLOAD_BUDGET,
            token,
            ip_hash,
        )
    )


class UploadRoute(APIRoute):
    """Check capacity before FastAPI reads the multipart body."""

    def get_route_handler(self):
        handle = super().get_route_handler()

        async def guarded(request: Request):
            try:
                operation = Operation(request.path_params["operation"])
            except ValueError as exc:
                raise JobFailure(ErrorCode.INVALID_FILE, "Unknown operation") from exc
            length = request.headers.get("content-length")
            size = int(length) if length and length.isdecimal() else settings.max_job_bytes
            if size > settings.max_job_bytes + 1024 * 1024:
                raise JobFailure(ErrorCode.JOB_TOO_LARGE, "Upload too large")
            ip_hash = client_hash(request)
            token = f"{size}:{ip_hash}:{uuid.uuid4().hex}"
            redis = request.app.state.redis
            delay = await admission_wait(redis, operation, ip_hash, size, token)
            if delay:
                raise JobFailure(
                    ErrorCode.RATE_LIMITED,
                    "The queue is busy. Please retry shortly.",
                    details={"retryAfterSeconds": delay},
                )
            try:
                return await handle(request)
            finally:
                await redis.zrem(f"uploads:{queue_name(operation)}", token)

        return guarded
