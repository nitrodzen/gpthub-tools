"""Read a job's place among the waiting jobs in its own ARQ lane."""

from __future__ import annotations

import logging

from arq.constants import in_progress_key_prefix, job_key_prefix
from redis.asyncio import Redis
from redis.exceptions import RedisError

from .admission import QUEUE_CAPACITY, queue_name
from .models import JobStatus, JobView

logger = logging.getLogger(__name__)

# ARQ leaves running jobs in the sorted set. Use one bounded snapshot so claims,
# cancellations and follow-up dispatch cannot change the count during a read.
# Return -1 for a blocked follow-up, 0 when there is no position to report.
_POSITION = """
local target = ARGV[1]
if redis.call('HGET', KEYS[3], 'status') ~= 'queued' then return 0 end
local position = 0
for _, id in ipairs(redis.call('ZRANGE', KEYS[1], 0, tonumber(ARGV[2]) - 1)) do
    if redis.call('HGET', 'job:' .. id, 'status') == 'queued'
       and redis.call('EXISTS', ARGV[3] .. id) == 1
       and redis.call('EXISTS', ARGV[4] .. id) == 0 then
        position = position + 1
        if id == target then return position end
    elseif id == target then
        return 0
    end
end
if redis.call('ZSCORE', KEYS[2], target) then
    local previous = redis.call('HGET', KEYS[3], 'wait_for')
    if previous then
        local status = redis.call('HGET', 'job:' .. previous, 'status')
        if status == 'queued' or status == 'running' then return -1 end
    end
end
return 0
"""


async def add_queue_position(redis: Redis, job: JobView) -> None:
    if job.status != JobStatus.QUEUED:
        return
    lane = queue_name(job.operation)
    try:
        position = await redis.eval(
            _POSITION,
            3,
            lane,
            f"followups:{lane}",
            f"job:{job.job_id}",
            job.job_id,
            QUEUE_CAPACITY,
            job_key_prefix,
            in_progress_key_prefix,
        )
    except RedisError:
        # A failed optional lookup should not hide the authorized status.
        logger.warning("Queue position unavailable for the %s lane", lane)
        return
    if position > 0:
        job.queue_position = position
    elif position == -1:
        job.waiting_for_previous = True
