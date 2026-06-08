"""Thin client for the in-cluster message-queue HTTP service.

SQS-style semantics: receive_message long-polls, returns up to N
messages with a receipt_handle; delete_message must be called on
success or the message becomes visible again after the visibility
timeout and gets redelivered.

Failure modes intentionally minimal — the worker loop owns retry +
DLQ via the MQ's own redrive policy. Network errors raise so the
caller's try/except governs.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

import httpx


@dataclass(frozen=True)
class Message:
    receipt_handle: str
    message_id: str
    body: dict[str, Any]
    receive_count: int


class MQClient:
    def __init__(self, base_url: str, timeout: float = 30.0) -> None:
        self._base = base_url.rstrip("/")
        # Long-poll receives can hold the connection open up to
        # wait_time_seconds (max 20). Set the httpx timeout to 25s to
        # absorb that + small headroom; the server returns 200 with an
        # empty messages array if nothing landed.
        self._client = httpx.Client(timeout=timeout)

    def close(self) -> None:
        self._client.close()

    # ---- Bootstrap -------------------------------------------------------
    def ensure_queue(
        self,
        queue: str,
        *,
        visibility_timeout_seconds: int = 30,
        max_inflight_messages: int = 120000,
        fifo_queue: bool = False,
        dlq_target_arn: str | None = None,
        max_receive_count: int = 3,
    ) -> None:
        """Idempotently create the queue if it doesn't exist. MQ's POST
        /queues returns 200 on first-create AND on re-create (the
        operator config docs treat the call as upsert). 404 from
        receive_message is the signal we need to call this — the
        worker invokes it once at startup before the long-poll loop.

        Default visibility_timeout_seconds matches platform-api's
        outbox-drainer poll cadence — overridden by the caller for
        long-running jobs (transcription worker uses 3600).
        """
        payload: dict[str, Any] = {
            "queue_name": queue,
            "visibility_timeout_seconds": visibility_timeout_seconds,
            "max_inflight_messages": max_inflight_messages,
            "fifo_queue": fifo_queue,
        }
        if dlq_target_arn:
            payload["redrive_policy"] = {
                "dead_letter_target_arn": dlq_target_arn,
                "max_receive_count": max_receive_count,
            }
        r = self._client.post(f"{self._base}/api/v1/queues", json=payload)
        # 200/201 = created; 409 = already exists (some MQ services use
        # 409 instead of upsert). Both are "queue is now usable" outcomes.
        if r.status_code not in (200, 201, 409):
            r.raise_for_status()

    # ---- Receive ---------------------------------------------------------
    def receive(
        self,
        queue: str,
        wait_seconds: int = 20,
        visibility_timeout: int | None = None,
        max_messages: int = 1,
    ) -> list[Message]:
        # MQ's receive endpoint is GET with query params (SQS-style:
        # GET /queues/{name}/messages?max_messages=N&wait_time_seconds=N).
        # NOT a POST body. Confirmed via /openapi.json schema.
        params: dict[str, str] = {
            "max_messages": str(max_messages),
            "wait_time_seconds": str(wait_seconds),
        }
        if visibility_timeout is not None:
            params["visibility_timeout"] = str(visibility_timeout)
        r = self._client.get(
            f"{self._base}/api/v1/queues/{queue}/messages",
            params=params,
            # Override the connection timeout with one slightly larger
            # than wait_seconds so the long-poll completes naturally
            # instead of being cancelled client-side.
            timeout=max(wait_seconds + 5, 30),
        )
        r.raise_for_status()
        out: list[Message] = []
        for raw in r.json().get("messages", []):
            # MQ uses `body` (not `message_body`) on the receive response.
            raw_body = raw.get("body", "")
            try:
                parsed = json.loads(raw_body) if raw_body else {}
            except json.JSONDecodeError:
                # Hand it up as a string so the worker can DLQ it via
                # repeated failures rather than crashing the loop.
                parsed = {"_raw": raw_body, "_parse_error": True}
            # receive_count lives under attributes per the SQS-style
            # response shape. Default to 1 when absent.
            attrs = raw.get("attributes") or {}
            try:
                rc = int(attrs.get("ApproximateReceiveCount") or attrs.get("receive_count") or 1)
            except (TypeError, ValueError):
                rc = 1
            out.append(
                Message(
                    receipt_handle=raw.get("receipt_handle", ""),
                    message_id=raw.get("message_id", ""),
                    body=parsed,
                    receive_count=rc,
                )
            )
        return out

    # ---- Delete (success path) ------------------------------------------
    def delete(self, queue: str, receipt_handle: str) -> None:
        r = self._client.delete(
            f"{self._base}/api/v1/queues/{queue}/messages/{receipt_handle}",
        )
        r.raise_for_status()

    # ---- Send (publish transcript.ready downstream) ---------------------
    def send(
        self,
        queue: str,
        body: dict[str, Any],
        message_group_id: str | None = None,
    ) -> str:
        payload: dict[str, Any] = {"message_body": json.dumps(body)}
        if message_group_id:
            payload["message_group_id"] = message_group_id
        r = self._client.post(
            f"{self._base}/api/v1/queues/{queue}/messages",
            json=payload,
        )
        r.raise_for_status()
        return r.json().get("message_id", "")
