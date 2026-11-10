"""Startup queue bootstrap. The worker ensures its queues with the same
settings platform-api declares for them (event-catalog DurableTransport), so
whichever side creates a queue first, the other's ensure is a no-op — and the
jobs queue carries a redrive policy, so the service itself dead-letters a
message the worker never got to fail (e.g. the pod was OOM-killed)."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

from structlog.testing import capture_logs

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.config import load as load_config  # noqa: E402


class _EnsuringMQ:
    def __init__(self, answers=None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.answers = answers or {}

    def ensure_queue(self, queue, configuration):
        self.calls.append((queue, configuration))
        return self.answers.get(queue, {"status": "created"})


def _cfg():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def test_dead_letter_queues_are_ensured_before_their_sources():
    mq = _EnsuringMQ()
    worker._ensure_queues(mq, _cfg())
    assert [q for q, _ in mq.calls] == [
        "transcription-job-queued-dlq",
        "transcription-job-queued",
        "transcription-transcript-ready-dlq",
        "transcription-transcript-ready",
    ]


def test_jobs_queue_matches_platform_api_declaration():
    mq = _EnsuringMQ()
    worker._ensure_queues(mq, _cfg())
    jobs = dict(mq.calls)["transcription-job-queued"]
    assert jobs == {
        "fifo_queue": False,
        "message_retention_period_seconds": 7 * 24 * 60 * 60,
        "redrive_policy": {
            "dead_letter_target_arn": "arn:message-queue:queue:transcription-job-queued-dlq",
            "max_receive_count": 3,
        },
    }
    # Visibility rides on each receive; naming it here would conflict with a
    # queue platform-api created at the service default.
    assert "visibility_timeout_seconds" not in jobs


def test_configuration_conflict_is_logged_not_fatal():
    mq = _EnsuringMQ({"transcription-job-queued": {"status": "conflict", "conflicts": [{"field": "redrive_policy"}]}})
    with capture_logs() as logs:
        worker._ensure_queues(mq, _cfg())
    assert len(mq.calls) == 4
    assert any(e["event"] == "queue_config_conflict" and e["queue"] == "transcription-job-queued" for e in logs)
