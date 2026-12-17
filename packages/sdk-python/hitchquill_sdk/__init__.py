"""Dependency-free client for HitchQuill's versioned durable Agent/Run API."""

from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Iterator
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


Transport = Callable[[str, str, dict[str, str], bytes | None], tuple[int, bytes]]


@dataclass(frozen=True)
class Run:
    id: str
    status: str
    objective: str
    cursor: int
    raw: dict[str, Any]


class HitchQuillAgent:
    def __init__(
        self,
        base_url: str,
        token: str | None = None,
        transport: Transport | None = None,
    ) -> None:
        if not base_url.startswith(("http://", "https://")):
            raise ValueError("HitchQuill API URL must use HTTP(S)")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.transport = transport or _transport

    def run(
        self,
        *,
        repository: str,
        objective: str,
        owner: str,
        base_ref: str = "HEAD",
        idempotency_key: str | None = None,
    ) -> Run:
        result = self._request(
            "POST",
            "/v1/agent-runs",
            {
                "repository": repository,
                "objective": objective,
                "owner": owner,
                "baseRef": base_ref,
                "idempotencyKey": idempotency_key or str(uuid.uuid4()),
            },
        )
        return _run(result["run"])

    def get(self, run_id: str) -> Run:
        return _run(self._request("GET", f"/v1/agent-runs/{run_id}"))

    def cancel(self, run_id: str, command_id: str | None = None) -> None:
        self._request(
            "POST",
            f"/v1/agent-runs/{run_id}/events",
            {
                "commandId": command_id or str(uuid.uuid4()),
                "type": "cancelled",
                "payload": {},
            },
        )

    def stream(
        self, run_id: str, cursor: int = 0, poll_seconds: float = 0.5
    ) -> Iterator[dict[str, Any]]:
        while True:
            query = urlencode({"cursor": cursor, "limit": 100})
            page = self._request(
                "GET", f"/v1/agent-runs/{run_id}/events?{query}"
            )
            if page["gap"]:
                raise RuntimeError(
                    f"event gap: expected {page['gap']['expected']}, "
                    f"got {page['gap']['actual']}"
                )
            yield from page["events"]
            cursor = page["nextCursor"]
            if self.get(run_id).status in {"completed", "failed", "cancelled"}:
                return
            time.sleep(poll_seconds)

    def _request(
        self, method: str, path: str, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        headers = {"content-type": "application/json"}
        if self.token:
            headers["authorization"] = f"Bearer {self.token}"
        payload = json.dumps(body).encode() if body is not None else None
        status, content = self.transport(
            f"{self.base_url}{path}", method, headers, payload
        )
        if status < 200 or status >= 300:
            raise RuntimeError(f"HitchQuill API request failed ({status})")
        return json.loads(content)


def _run(value: dict[str, Any]) -> Run:
    return Run(
        id=value["id"],
        status=value["status"],
        objective=value["objective"],
        cursor=value.get("cursor", 0),
        raw=value,
    )


def _transport(
    url: str, method: str, headers: dict[str, str], body: bytes | None
) -> tuple[int, bytes]:
    try:
        with urlopen(Request(url, data=body, headers=headers, method=method)) as response:
            return response.status, response.read()
    except HTTPError as error:
        return error.code, error.read()


__all__ = ["Run", "HitchQuillAgent"]
