"""Caption event construction + Redis publish.

Wire contract (consumed by anything subscribed to `captions:<channelArn>`):

    {
      "channelArn":    "<arn>",
      "participantId": "<pid>",
      "id":            "<participantId>-<seq>",
      "seq":           <per-participant monotonic int>,
      "text":          "<transcribed text>",
      "interim":       false,
      "at":            "<ISO-8601 UTC, e.g. 2026-08-25T12:34:56.789Z>"
    }

The redis client is imported lazily and injected as a plain `publish(channel,
message)` callable so unit tests stub it with a list-appender.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timezone

log = logging.getLogger("live-captions.emit")


def utc_now_iso() -> str:
    """ISO-8601 UTC with millisecond precision and a Z suffix."""
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


class RedisPublisher:
    """Thin lazy-connecting wrapper around redis-py PUBLISH."""

    def __init__(self, redis_url: str) -> None:
        self._url = redis_url
        self._client = None

    def publish(self, channel: str, message: str) -> None:
        if self._client is None:
            import redis  # lazy — unit tests never import redis

            self._client = redis.Redis.from_url(self._url)
        self._client.publish(channel, message)


class CaptionEmitter:
    """Builds caption payloads (per-participant monotonic seq) and publishes
    them to `captions:<channelArn>`."""

    def __init__(self, publisher) -> None:
        self._publisher = publisher
        self._seq: dict = {}
        self._lock = threading.Lock()

    def _next_seq(self, channel_arn: str, participant_id: str) -> int:
        key = (channel_arn, participant_id)
        with self._lock:
            seq = self._seq.get(key, 0) + 1
            self._seq[key] = seq
            return seq

    def emit(self, channel_arn: str, participant_id: str, text: str) -> dict | None:
        """Publish one caption. Returns the payload dict, or None when text is
        empty/whitespace (nothing is published)."""
        text = (text or "").strip()
        if not text:
            return None
        seq = self._next_seq(channel_arn, participant_id)
        payload = {
            "channelArn": channel_arn,
            "participantId": participant_id,
            "id": f"{participant_id}-{seq}",
            "seq": seq,
            "text": text,
            "interim": False,
            "at": utc_now_iso(),
        }
        try:
            self._publisher.publish(f"captions:{channel_arn}", json.dumps(payload))
        except Exception as err:  # noqa: BLE001 — captions are best-effort
            log.warning("redis publish failed: %s", err)
            return None
        return payload
