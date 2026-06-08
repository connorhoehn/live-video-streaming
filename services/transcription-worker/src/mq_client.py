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

    # ---- Receive ---------------------------------------------------------
    def receive(
        self,
        queue: str,
        wait_seconds: int = 20,
        visibility_timeout: int | None = None,
        max_messages: int = 1,
    ) -> list[Message]:
        body: dict[str, Any] = {
            "max_number_of_messages": max_messages,
            "wait_time_seconds": wait_seconds,
        }
        if visibility_timeout is not None:
            body["visibility_timeout"] = visibility_timeout
        r = self._client.post(
            f"{self._base}/queues/{queue}/receive",
            json=body,
            # Override the connection timeout with one slightly larger
            # than wait_seconds so the long-poll completes naturally
            # instead of being cancelled client-side.
            timeout=max(wait_seconds + 5, 30),
        )
        r.raise_for_status()
        out: list[Message] = []
        for raw in r.json().get("messages", []):
            raw_body = raw.get("message_body", "")
            try:
                parsed = json.loads(raw_body) if raw_body else {}
            except json.JSONDecodeError:
                # Hand it up as a string so the worker can DLQ it via
                # repeated failures rather than crashing the loop.
                parsed = {"_raw": raw_body, "_parse_error": True}
            out.append(
                Message(
                    receipt_handle=raw.get("receipt_handle", ""),
                    message_id=raw.get("message_id", ""),
                    body=parsed,
                    receive_count=int(raw.get("receive_count", 1)),
                )
            )
        return out

    # ---- Delete (success path) ------------------------------------------
    def delete(self, queue: str, receipt_handle: str) -> None:
        r = self._client.delete(
            f"{self._base}/queues/{queue}/messages/{receipt_handle}",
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
            f"{self._base}/queues/{queue}/messages",
            json=payload,
        )
        r.raise_for_status()
        return r.json().get("message_id", "")
