"""Isolated ACP parent and recorded multi-turn provider for the external binary tests."""

import itertools
import json
import os
import socket
import subprocess
import sys
import uuid
from pathlib import Path


def controller():
    # Invoke the server's own MCP CLI in the parent session. No token crosses the socket.
    cli = [os.environ["T3_ACP_MCP_NODE"]]
    if entry := os.environ.get("T3_ACP_MCP_ENTRYPOINT"):
        cli.append(entry)
    with socket.socket(socket.AF_UNIX) as conn:
        conn.connect("/tmp/parent.sock")
        with conn.makefile("rb") as requests:
            for line in requests:
                request = json.loads(line)
                tool = request["tool"]
                if tool not in {"delegate_task", "orchestrator_capabilities"}:
                    raise ValueError("unexpected parent command")
                result = subprocess.check_output(
                    [*cli, "acp-mcp-call", tool, "-"],
                    input=json.dumps(request["input"]).encode(),
                    timeout=40,
                    stderr=subprocess.DEVNULL,
                )
                conn.sendall(json.dumps(json.loads(result)).encode() + b"\n")


def recorded_turns():
    with Path(__file__).with_name("registry_transcript.ndjson").open() as transcript:
        for line in transcript:
            frame = json.loads(line).get("frame", {})
            if frame.get("method") == "session/update":
                yield frame["params"]["update"]


def main(model):
    sessions = {}
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        params = request.get("params", {})
        result = {}
        if method == "initialize":
            capabilities = {"loadSession": True} if model == "multi-turn" else {}
            result = {"protocolVersion": 1, "agentCapabilities": capabilities, "authMethods": []}
        elif method in {"session/new", "session/load"}:
            session = str(uuid.uuid4()) if method == "session/new" else params["sessionId"]
            sessions[session] = itertools.cycle(recorded_turns())
            result["models"] = {"currentModelId": model, "availableModels": [{"modelId": model, "name": model}]}
            if method == "session/new":
                result["sessionId"] = session
        elif method == "session/prompt":
            if model == "controller":
                controller()
            else:
                session = params["sessionId"]
                update = {"sessionId": session, "update": next(sessions[session])}
                print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": update}), flush=True)
            result = {"stopReason": "end_turn"}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


if __name__ == "__main__":
    main(sys.argv[1])
