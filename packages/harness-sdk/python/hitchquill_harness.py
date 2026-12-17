#!/usr/bin/env python3
"""Minimal dependency-free HitchQuill protocol-v1 stdio harness example."""

import json
import sys
from datetime import datetime, timezone

MANIFEST = {
    "schemaVersion": "1",
    "id": "python-example",
    "name": "Python example",
    "version": "1.0.0",
    "protocol": {"range": ">=1.0.0 <2.0.0"},
    "transport": {
        "type": "executable",
        "executable": sys.executable,
        "args": [__file__],
    },
    "trust": "user-local-unverified",
    "capabilities": [
        "run.lifecycle",
        "prompt",
        "interrupt",
        "replay",
        "usage",
        "shutdown",
    ],
    "brokeredTools": [],
    "dataResidency": ["local"],
    "supplyChain": {"license": "CC0-1.0"},
}

EVENTS = {}


def reply(request_id, result=None, error=None):
    message = {"jsonrpc": "2.0", "id": request_id}
    if error:
        message["error"] = {"code": -32602, "message": error}
    else:
        message["result"] = result
    print(json.dumps(message, separators=(",", ":")), flush=True)


def notify(event):
    print(
        json.dumps(
            {"jsonrpc": "2.0", "method": "runtime/event", "params": event},
            separators=(",", ":"),
        ),
        flush=True,
    )


def event(context, cursor, kind, data=None):
    return {
        "protocolVersion": "1.0.0",
        "sessionId": context["sessionId"],
        "runId": context["runId"],
        "cursor": cursor,
        "eventId": f'{context["runId"]}-{cursor}',
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "type": kind,
        "data": data or {},
    }


for line in sys.stdin:
    try:
        request = json.loads(line)
        method = request["method"]
        params = request.get("params", {})
        if method == "initialize":
            reply(
                request["id"],
                {
                    "protocolVersion": "1.0.0",
                    "manifest": MANIFEST,
                    "capabilities": MANIFEST["capabilities"],
                    "tools": [],
                    "instanceId": "python-example",
                },
            )
        elif method == "health":
            reply(request["id"], {"ok": True})
        elif method == "command":
            command = params
            if command["type"] == "run.prompt":
                context = command["context"]
                prompt = command["prompt"]
                EVENTS[context["runId"]] = [
                    event(context, 0, "run.started"),
                    event(context, 1, "text.delta", {"text": f"Echo: {prompt}"}),
                    event(
                        context,
                        2,
                        "usage.reported",
                        {
                            "inputTokens": len(prompt),
                            "outputTokens": len(prompt) + 6,
                            "verified": False,
                        },
                    ),
                    event(context, 3, "run.completed"),
                ]
            reply(request["id"], {"accepted": True})
        elif method == "events/subscribe":
            reply(request["id"], {"subscribed": True})
            context = params["context"]
            cursor = params["cursor"]
            for item in EVENTS.get(context["runId"], []):
                if item["cursor"] >= cursor:
                    notify(item)
        elif method == "shutdown":
            reply(request["id"])
            break
        else:
            reply(request.get("id"), error=f"method not found: {method}")
    except Exception as exc:  # Protocol errors are data, never process authority.
        reply(request.get("id") if "request" in locals() else None, error=str(exc))
