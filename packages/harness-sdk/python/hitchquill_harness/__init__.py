"""Minimal Python bindings for the HitchQuill harness wire contract.

The TypeScript package remains the validation and conformance source of truth.
These dependency-free bindings intentionally provide constants, typed envelopes,
and JSON-line helpers without reimplementing policy or transport runtime logic.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, IO, Mapping

PROTOCOL_VERSION = "1.0.0"
PROTOCOL_RANGE = ">=1.0.0 <2.0.0"


@dataclass(frozen=True)
class RpcRequest:
    id: str | int
    method: str
    params: Mapping[str, Any]

    def encode(self) -> str:
        return json.dumps(
            {
                "jsonrpc": "2.0",
                "id": self.id,
                "method": self.method,
                "params": self.params,
            },
            separators=(",", ":"),
        )


@dataclass(frozen=True)
class RuntimeEvent:
    protocol_version: str
    session_id: str
    run_id: str
    cursor: int
    event_id: str
    timestamp: str
    type: str
    data: Mapping[str, Any]

    @classmethod
    def decode(cls, line: str, *, max_bytes: int = 1_000_000) -> "RuntimeEvent":
        if len(line.encode("utf-8")) > max_bytes:
            raise ValueError("harness event exceeds frame limit")
        value = json.loads(line)
        cursor = value.get("cursor")
        if not isinstance(cursor, int) or cursor < 0:
            raise ValueError("harness event cursor must be non-negative")
        return cls(
            protocol_version=str(value["protocolVersion"]),
            session_id=str(value["sessionId"]),
            run_id=str(value["runId"]),
            cursor=cursor,
            event_id=str(value["eventId"]),
            timestamp=str(value["timestamp"]),
            type=str(value["type"]),
            data=value.get("data", {}),
        )


def read_request(stream: IO[str], *, max_bytes: int = 1_000_000) -> RpcRequest | None:
    line = stream.readline()
    if not line:
        return None
    if len(line.encode("utf-8")) > max_bytes:
        raise ValueError("harness request exceeds frame limit")
    value = json.loads(line)
    if value.get("jsonrpc") != "2.0" or "id" not in value:
        raise ValueError("invalid JSON-RPC request")
    return RpcRequest(value["id"], str(value["method"]), value.get("params", {}))


def write_result(stream: IO[str], request_id: str | int, result: Any) -> None:
    stream.write(
        json.dumps(
            {"jsonrpc": "2.0", "id": request_id, "result": result},
            separators=(",", ":"),
        )
        + "\n"
    )
    stream.flush()
