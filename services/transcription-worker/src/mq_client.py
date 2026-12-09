"""Thin client for the in-cluster message-queue HTTP service
(~/Projects/message-queue, mounted under /api/v1).

The calls mirror the service's own TypeScript client
(message-queue src/client/index.cts), which is the authoritative wire
contract — the service's swagger document disagrees with its routes in
places (it lists snake_case query parameters for GET receive, which the
route ignores), so do not trust it:

  ensure_queue       PUT    /queues/{q}                 {configuration}
  receive            POST   /queues/{q}/messages/receive
                            {max_number_of_messages, visibility_timeout,
                             wait_time_seconds}
  delete             DELETE /queues/{q}/messages/{receipt}
  change_visibility  PATCH  /queues/{q}/messages/{receipt}
                            {visibility_timeout} → {success, new_receipt_handle?}
  send               POST   /queues/{q}/messages
                            {message_body, message_attributes?}

Visibility changes can ROTATE the receipt handle: both service storage
modes return `new_receipt_handle` and invalidate the old one. Callers must
use the returned handle for every later call on that message.

The service dead-letters on receive when a queue has a redrive policy and a
message's receive count exceeds `max_receive_count`. It has no "dead-letter
this message now" operation, so the worker dead-letters explicitly by
sending to the DLQ and deleting the original.
"""

from __future__ import annotations

import json
import urllib.parse
from dataclasses import dataclass
from typing import Any

import httpx


@dataclass(frozen=True)
class Message:
    receipt_handle: str
    message_id: str
    body: dict[str, Any]
    receive_count: int
    # The body exactly as queued. Dead-lettering forwards this string
    # unchanged so a later redrive replays the original job.
    raw_body: str = ""


class MQError(Exception):
    """Non-2xx answer from the message-queue service."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(f"message-queue {status} {code}: {message}")
        self.status = status
        self.code = code
        self.message = message

    @property
    def lost_receipt(self) -> bool:
        """The receipt handle no longer names a lease we hold. The service
        answers an unknown handle with 404 InvalidReceiptHandle and an
        expired one with a 500 whose message says so."""
        return self.code == "InvalidReceiptHandle" or "expired" in self.message.lower()


def _raise_for(r: httpx.Response) -> None:
    if r.is_success:
        return
    code, message = "HttpError", r.text[:300]
    try:
        parsed = r.json()
        if isinstance(parsed, dict):
            code = str(parsed.get("error_code") or code)
            message = str(parsed.get("error_message") or parsed.get("message") or message)
    except ValueError:
        pass
    raise MQError(r.status_code, code, message)


def _receive_count(raw: dict[str, Any]) -> int:
    """The service reports the count as top-level `approximate_receive_count`
    and as `system_attributes.ApproximateReceiveCount`. `attributes` holds
    the sender's message attributes, so it is never consulted."""
    for value in (
        raw.get("approximate_receive_count"),
        (raw.get("system_attributes") or {}).get("ApproximateReceiveCount"),
    ):
        try:
            count = int(value)
        except (TypeError, ValueError):
            continue
        if count >= 1:
            return count
    return 1


class MQClient:
    def __init__(self, base_url: str, timeout: float = 30.0, admin_token: str = "") -> None:
        self._base = base_url.rstrip("/")
        self._client = httpx.Client(timeout=timeout)
        # MQ_ADMIN_TOKEN: queue creation is operator-only once the service
        # has auth on (PUT /queues/{q} needs the admin token). Sent on that
        # call only; empty sends nothing (a service without auth).
        self._admin_token = admin_token.strip()

    def close(self) -> None:
        self._client.close()

    def _queue_url(self, queue: str, *rest: str) -> str:
        parts = [urllib.parse.quote(queue, safe="")]
        parts.extend(urllib.parse.quote(p, safe="") for p in rest)
        return f"{self._base}/api/v1/queues/" + "/".join(parts)

    # ---- Bootstrap -------------------------------------------------------
    def ensure_queue(self, queue: str, configuration: dict[str, Any]) -> dict[str, Any]:
        """Idempotent create. Returns the service's answer:
        {status: created|noop|conflict, conflicts?: [...]}. A conflict means
        the queue exists with different settings for a field this call named;
        the queue is still usable and nothing was changed."""
        headers = {"Authorization": f"Bearer {self._admin_token}"} if self._admin_token else {}
        r = self._client.put(
            self._queue_url(queue), json={"configuration": configuration}, headers=headers
        )
        if r.status_code == 409:
            try:
                body = r.json()
            except ValueError:
                body = {}
            return {"status": "conflict", "conflicts": body.get("conflicts", [])}
        _raise_for(r)
        return r.json()

    # ---- Receive ---------------------------------------------------------
    def receive(
        self,
        queue: str,
        wait_seconds: int = 20,
        visibility_timeout: int | None = None,
        max_messages: int = 1,
    ) -> list[Message]:
        payload: dict[str, Any] = {
            "max_number_of_messages": max_messages,
            "wait_time_seconds": wait_seconds,
        }
        if visibility_timeout is not None:
            payload["visibility_timeout"] = visibility_timeout
        r = self._client.post(
            self._queue_url(queue, "messages", "receive"),
            json=payload,
            # Longer than the long-poll so it completes server-side.
            timeout=max(wait_seconds + 5, 30),
        )
        _raise_for(r)
        out: list[Message] = []
        for raw in r.json().get("messages", []):
            raw_body = raw.get("body", "")
            try:
                parsed = json.loads(raw_body) if raw_body else {}
            except json.JSONDecodeError:
                parsed = {"_raw": raw_body, "_parse_error": True}
            if not isinstance(parsed, dict):
                parsed = {"_raw": raw_body, "_parse_error": True}
            out.append(
                Message(
                    receipt_handle=raw.get("receipt_handle", ""),
                    message_id=raw.get("message_id", ""),
                    body=parsed,
                    receive_count=_receive_count(raw),
                    raw_body=raw_body if isinstance(raw_body, str) else json.dumps(raw_body),
                )
            )
        return out

    # ---- Delete (success path) ------------------------------------------
    def delete(self, queue: str, receipt_handle: str) -> None:
        _raise_for(self._client.delete(self._queue_url(queue, "messages", receipt_handle)))

    # ---- Visibility (heartbeat, backoff, release) ------------------------
    def change_visibility(self, queue: str, receipt_handle: str, seconds: int) -> str:
        """Set the message's remaining visibility to `seconds` from now.
        Returns the receipt handle to use from now on (rotated when the
        service issues a new one)."""
        r = self._client.patch(
            self._queue_url(queue, "messages", receipt_handle),
            json={"visibility_timeout": seconds},
        )
        _raise_for(r)
        body = r.json() if r.content else {}
        new_handle = body.get("new_receipt_handle") if isinstance(body, dict) else None
        return new_handle if isinstance(new_handle, str) and new_handle else receipt_handle

    # ---- Send ------------------------------------------------------------
    def send(
        self,
        queue: str,
        body: dict[str, Any] | str,
        message_group_id: str | None = None,
        attributes: dict[str, str] | None = None,
    ) -> str:
        payload: dict[str, Any] = {
            "message_body": body if isinstance(body, str) else json.dumps(body),
        }
        if message_group_id:
            payload["message_group_id"] = message_group_id
        if attributes:
            payload["message_attributes"] = {
                name: {"string_value": value, "data_type": "String"}
                for name, value in attributes.items()
            }
        r = self._client.post(self._queue_url(queue, "messages"), json=payload)
        _raise_for(r)
        return r.json().get("message_id", "")
