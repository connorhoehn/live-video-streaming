"""Queue lease held for the duration of one job.

A job can run far longer than the visibility timeout (many legs, slow CPU),
so a background thread renews the message's visibility every
`interval_s` seconds. The message-queue service may rotate the receipt
handle on every renewal; the lease tracks the current one and every later
call (delete, backoff, release) must go through it.

The job thread may use the same MQ client concurrently (it publishes
transcript.ready while the lease is held); httpx.Client's connection pool
is thread-safe. The job thread calls `stop()` before it touches THIS
message again, so a renewal can never race a delete, backoff or release
onto a stale handle.
"""

from __future__ import annotations

import threading
from typing import Any, Protocol

from .mq_client import MQError


class _VisibilityClient(Protocol):
    def change_visibility(self, queue: str, receipt_handle: str, seconds: int) -> str: ...


class JobLease:
    def __init__(
        self,
        mq: _VisibilityClient,
        queue: str,
        receipt_handle: str,
        *,
        visibility_s: int,
        interval_s: float,
        logger: Any,
        log_fields: dict[str, Any] | None = None,
    ) -> None:
        self._mq = mq
        self._queue = queue
        self._handle = receipt_handle
        self._visibility_s = visibility_s
        self._interval_s = interval_s
        self._logger = logger
        self._fields = dict(log_fields or {})
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.renewals = 0
        # Set when the service says the handle is gone: the message may
        # already be visible to (and running on) another worker.
        self.lost = False

    @property
    def receipt_handle(self) -> str:
        return self._handle

    def start(self) -> None:
        self._thread = threading.Thread(
            target=self._run, name="mq-lease-heartbeat", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        """Stop renewing and wait for an in-flight renewal to finish.
        Idempotent."""
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join()

    def __enter__(self) -> "JobLease":
        self.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.stop()

    def _run(self) -> None:
        while not self._stop.wait(self._interval_s):
            if not self._renew():
                return

    def _renew(self) -> bool:
        """One renewal. False ends the heartbeat."""
        try:
            self._handle = self._mq.change_visibility(
                self._queue, self._handle, self._visibility_s
            )
        except MQError as e:
            if e.lost_receipt:
                self.lost = True
                self._logger.error(
                    "lease_lost",
                    **self._fields,
                    status=e.status,
                    error_code=e.code,
                    renewals=self.renewals,
                )
                return False
            self._logger.warn(
                "lease_renew_failed_retrying", **self._fields, status=e.status, error_code=e.code
            )
            return True
        except Exception as e:  # noqa: BLE001 — network trouble; try again next tick
            self._logger.warn(
                "lease_renew_failed_retrying", **self._fields, error=type(e).__name__
            )
            return True
        self.renewals += 1
        self._logger.debug("lease_renewed", **self._fields, renewals=self.renewals)
        return True
