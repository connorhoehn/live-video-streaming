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

from src.mq_client import Message, MQClient, MQError  # noqa: E402


def _client_with(handler):
    transport = httpx.MockTransport(handler)
    c = MQClient("http://mq-test:3000")
    # Swap in the mock transport
    c._client.close()
    c._client = httpx.Client(transport=transport)
    return c


def test_receive_parses_messages():
    def handler(req: httpx.Request) -> httpx.Response:
        # POST /messages/receive with a snake_case body is the form the
        # service's route honours (its GET form reads camelCase query keys
        # and silently ignored the snake_case ones this client used to send).
        assert req.method == "POST"
        assert req.url.path == "/api/v1/queues/jobs/messages/receive"
        sent = json.loads(req.content)
        assert sent == {
            "max_number_of_messages": 1,
            "wait_time_seconds": 20,
            "visibility_timeout": 600,
        }
        return httpx.Response(
            200,
            json={
                "messages": [
                    {
                        "receipt_handle": "rh-1",
                        "message_id": "01ABCD",
                        # Field name is `body`, not `message_body`.
                        "body": json.dumps({"recordingId": "r1"}),
                        "approximate_receive_count": 1,
                    }
                ]
            },
        )

    c = _client_with(handler)
    msgs = c.receive("jobs", wait_seconds=20, visibility_timeout=600, max_messages=1)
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
                        "approximate_receive_count": 2,
                    }
                ]
            },
        )

    c = _client_with(handler)
    msgs = c.receive("jobs")
    assert msgs[0].body.get("_parse_error") is True
    assert msgs[0].body.get("_raw") == "{not valid json"
    assert msgs[0].raw_body == "{not valid json"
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
    with pytest.raises(MQError) as info:
        c.receive("jobs")
    assert info.value.status == 503


# ── wire contract of the message-queue service ──────────────────────────────

def test_receive_count_comes_from_the_service_field_not_sender_attributes():
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"messages": [
            {
                "receipt_handle": "rh",
                "message_id": "m",
                "body": "{}",
                # `attributes` are the sender's own message attributes.
                "attributes": {"receive_count": "1"},
                "system_attributes": {"ApproximateReceiveCount": "4"},
                "approximate_receive_count": 4,
            }
        ]})

    assert _client_with(handler).receive("jobs")[0].receive_count == 4


def test_receive_count_falls_back_to_system_attributes():
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"messages": [
            {"receipt_handle": "rh", "message_id": "m", "body": "{}",
             "system_attributes": {"ApproximateReceiveCount": "3"}}
        ]})

    assert _client_with(handler).receive("jobs")[0].receive_count == 3


def test_receive_keeps_the_raw_body():
    raw = '{"recordingId":  "r1"}'

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"messages": [
            {"receipt_handle": "rh", "message_id": "m", "body": raw, "approximate_receive_count": 1}
        ]})

    assert _client_with(handler).receive("jobs")[0].raw_body == raw


def test_change_visibility_returns_rotated_handle():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["method"], seen["path"], seen["body"] = req.method, req.url.path, json.loads(req.content)
        return httpx.Response(200, json={"success": True, "new_receipt_handle": "rh-2"})

    assert _client_with(handler).change_visibility("jobs", "rh-1", 600) == "rh-2"
    assert seen == {"method": "PATCH", "path": "/api/v1/queues/jobs/messages/rh-1", "body": {"visibility_timeout": 600}}


def test_change_visibility_keeps_handle_when_service_does_not_rotate():
    c = _client_with(lambda req: httpx.Response(200, json={"success": True}))
    assert c.change_visibility("jobs", "rh-1", 0) == "rh-1"


@pytest.mark.parametrize(
    "status, payload",
    [
        (404, {"error_code": "InvalidReceiptHandle", "error_message": "Invalid receipt handle"}),
        (500, {"error_code": "InternalError", "error_message": "Receipt handle has expired"}),
    ],
)
def test_change_visibility_reports_a_lost_receipt(status, payload):
    c = _client_with(lambda req: httpx.Response(status, json=payload))
    with pytest.raises(MQError) as info:
        c.change_visibility("jobs", "rh-1", 600)
    assert info.value.lost_receipt


def test_delete_encodes_the_receipt_handle():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["raw_path"] = req.url.raw_path
        return httpx.Response(200, json={"success": True})

    _client_with(handler).delete("jobs", "grp:g1:abc/def")
    assert seen["raw_path"] == b"/api/v1/queues/jobs/messages/grp%3Ag1%3Aabc%2Fdef"


def test_ensure_queue_puts_configuration_and_reports_conflicts():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["method"], seen["path"], seen["body"] = req.method, req.url.path, json.loads(req.content)
        return httpx.Response(409, json={"status": "conflict", "conflicts": [{"field": "redrive_policy"}]})

    result = _client_with(handler).ensure_queue("jobs", {"fifo_queue": False})
    assert seen == {"method": "PUT", "path": "/api/v1/queues/jobs", "body": {"configuration": {"fifo_queue": False}}}
    assert result == {"status": "conflict", "conflicts": [{"field": "redrive_policy"}]}


def test_send_raw_body_with_attributes():
    seen: dict[str, Any] = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["body"] = json.loads(req.content)
        return httpx.Response(201, json={"message_id": "d1"})

    _client_with(handler).send("jobs-dlq", "{not json", attributes={"FailureReason": "malformed_job"})
    assert seen["body"] == {
        "message_body": "{not json",
        "message_attributes": {"FailureReason": {"string_value": "malformed_job", "data_type": "String"}},
    }


def _client_with_token(handler, token):
    c = MQClient("http://mq-test:3000", admin_token=token)
    c._client.close()
    c._client = httpx.Client(transport=httpx.MockTransport(handler))
    return c


def test_ensure_queue_sends_the_admin_token_and_only_there():
    seen: list[tuple[str, str | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.headers.get("authorization")))
        if req.method == "PUT":
            return httpx.Response(200, json={"status": "created"})
        return httpx.Response(200, json={"messages": []})

    c = _client_with_token(handler, " mq-admin-token ")
    assert c.ensure_queue("jobs", {"visibility_timeout_seconds": 600})["status"] == "created"
    c.receive("jobs", wait_seconds=0, visibility_timeout=600, max_messages=1)
    assert seen[0] == ("PUT", "Bearer mq-admin-token")
    # Data calls do not carry the operator token.
    assert seen[1] == ("POST", None)


def test_ensure_queue_without_a_token_sends_no_authorization():
    seen: list[str | None] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers.get("authorization"))
        return httpx.Response(200, json={"status": "noop"})

    _client_with_token(handler, "").ensure_queue("jobs", {})
    assert seen == [None]
