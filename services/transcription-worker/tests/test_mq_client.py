"""Tests for mq_client — uses httpx's MockTransport so we don't need
a live MQ service. Covers the three call shapes: receive, delete, send.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.mq_client import Message, MQClient  # noqa: E402


def _client_with(handler):
    transport = httpx.MockTransport(handler)
    c = MQClient("http://mq-test:3000")
    # Swap in the mock transport
    c._client.close()
    c._client = httpx.Client(transport=transport)
    return c


def test_receive_parses_messages():
    def handler(req: httpx.Request) -> httpx.Response:
        # MQ uses GET with query params (SQS-style), NOT POST body.
        assert req.method == "GET"
        assert req.url.path == "/api/v1/queues/jobs/messages"
        params = dict(req.url.params)
        assert params["max_messages"] == "1"
        assert params["wait_time_seconds"] == "20"
        return httpx.Response(
            200,
            json={
                "messages": [
                    {
                        "receipt_handle": "rh-1",
                        "message_id": "01ABCD",
                        # Field name is `body`, not `message_body`.
                        "body": json.dumps({"recordingId": "r1"}),
                        "attributes": {"ApproximateReceiveCount": "1"},
                    }
                ]
            },
        )

    c = _client_with(handler)
    msgs = c.receive("jobs", wait_seconds=20, max_messages=1)
    assert len(msgs) == 1
    assert msgs[0].receipt_handle == "rh-1"
    assert msgs[0].body == {"recordingId": "r1"}
    assert msgs[0].receive_count == 1


def test_receive_empty_returns_empty_list():
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"messages": []})

    c = _client_with(handler)
    msgs = c.receive("jobs", wait_seconds=20)
    assert msgs == []


def test_receive_malformed_body_keeps_raw():
    """Malformed JSON in body must NOT crash the worker. Pass it
    through as a {_raw, _parse_error} dict so the worker can DLQ
    via repeated failures rather than tearing down the loop."""

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "messages": [
                    {
                        "receipt_handle": "rh-1",
                        "message_id": "01",
                        "body": "{not valid json",
                        "attributes": {"ApproximateReceiveCount": "2"},
                    }
                ]
            },
        )

    c = _client_with(handler)
    msgs = c.receive("jobs")
    assert msgs[0].body.get("_parse_error") is True
    assert msgs[0].body.get("_raw") == "{not valid json"
    assert msgs[0].receive_count == 2


def test_delete_calls_correct_url():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["method"] = req.method
        seen["path"] = req.url.path
        return httpx.Response(204)

    c = _client_with(handler)
    c.delete("jobs", "rh-1")
    assert seen["method"] == "DELETE"
    assert seen["path"] == "/api/v1/queues/jobs/messages/rh-1"


def test_send_serializes_body_as_json_string():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["body"] = json.loads(req.content)
        return httpx.Response(200, json={"message_id": "01ABCD"})

    c = _client_with(handler)
    msg_id = c.send("summaries", {"recordingId": "r1", "transcriptKey": "k"})
    assert msg_id == "01ABCD"
    # mq_client wraps the dict in {message_body: "<json>"} per MQ contract
    body = seen["body"]
    assert "message_body" in body
    parsed = json.loads(body["message_body"])
    assert parsed == {"recordingId": "r1", "transcriptKey": "k"}


def test_send_with_message_group_id():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["body"] = json.loads(req.content)
        return httpx.Response(200, json={"message_id": "01"})

    c = _client_with(handler)
    c.send("fifo-queue", {"a": 1}, message_group_id="group-1")
    assert seen["body"]["message_group_id"] == "group-1"


def test_receive_raises_on_5xx():
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="mq down")

    c = _client_with(handler)
    with pytest.raises(httpx.HTTPStatusError):
        c.receive("jobs")
