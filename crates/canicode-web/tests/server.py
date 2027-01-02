#!/usr/bin/env python3
"""Test-only fixture server for the Canicode web renderer browser harness.

This server is intentionally self-contained (Python standard library only, plus the
`brotli` executable when available).  It serves a built web `dist` directory,
negotiates gzip/br/identity encodings, records protocol calls, and emulates the small
subset of the Canicode environment that the real browser scenarios exercise:

* browser-session cookie auth, websocket tickets, and an RFC6455 WebSocket endpoint;
* Effect RPC frames (`Request`, `Chunk`, `Exit`, `Ack`, `Interrupt`, `Ping`, `Pong`);
* shell/thread/config/composer-draft orchestrations and held message dispatch;
* attachment upload URLs (HTTP 204) and bearer-token asset delivery;
* terminal attach/output/reply writes and deterministic paste verification;
* execution plan context/check/prepare/list/commissioning and execution runs list/get;
* test-only `/__fixture/*` status/reset/release/instrumentation endpoints.

Run:
    python3 crates/canicode-web/tests/server.py --dist DIST --host HOST --port PORT
"""

from __future__ import annotations

import argparse
import base64
import copy
import gzip
import hashlib
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# ---------------------------------------------------------------------------
# Constants and deterministic payloads
# ---------------------------------------------------------------------------

DEFAULT_CREDENTIAL = "canicode-e2e-token"
ENV_ID = "env1"
PROJECT_ID = "p1"
THREAD_ID = "t1"
TERMINAL_ID = "default"
TERMINAL_PID = 4242

SCOPES = [
    "orchestration:operate",
    "orchestration:read",
    "terminal:operate",
    "terminal:read",
]

GHOSTTY_VT_SHA256 = "51b016a6aa3c29ead71c7c8acf8c01d43b064bae19957a9c9f9e2bf469267629"
GHOSTTY_VT_BYTES = 630932
GHOSTTY_PTY_SHA256 = "5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d"
GHOSTTY_PTY_BYTES = 137
EXPECTED_GHOSTTY = {
    GHOSTTY_VT_SHA256: ("ghostty-vt.wasm", GHOSTTY_VT_BYTES),
    GHOSTTY_PTY_SHA256: ("ghostty-write-pty.wasm", GHOSTTY_PTY_BYTES),
}

GOLDEN_PLAN_LENGTH = 84594
GOLDEN_PLAN_SHA256 = "b2c0a0f531287c295309766f4f5845658f09b3a96ce46a57375298d755c3f251"
TERMINAL_PASTE_BYTES = 90100


def make_terminal_paste_payload() -> bytes:
    """Return the deterministic 90,100-byte ASCII terminal paste fixture.

    901 lines, each exactly 100 bytes including the trailing LF.
    """
    lines: list[bytes] = []
    filler = b"abcdefghijklmnopqrstuvwxyz0123456789" * 4
    for index in range(901):
        prefix = f"{index:05d} ".encode("ascii")  # 6 bytes
        body = (f"canicode-terminal-paste-{index:05d}-".encode("ascii") + filler)[:93]
        line = prefix + body + b"\n"
        assert len(line) == 100
        lines.append(line)
    data = b"".join(lines)
    assert len(data) == TERMINAL_PASTE_BYTES
    return data


TERMINAL_PASTE_PAYLOAD = make_terminal_paste_payload()
TERMINAL_PASTE_SHA256 = hashlib.sha256(TERMINAL_PASTE_PAYLOAD).hexdigest()

# Match canicode-plan's 26-thread golden routing context.
ROUTING_FIXTURE = {
    "catalog": [
        {
            "instanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "optionDescriptors": [
                {
                    "type": "select",
                    "id": "thinking",
                    "label": "Reasoning Effort",
                    "options": [
                        {"id": "high", "label": "High"},
                        {"id": "xhigh", "label": "Extra High", "isDefault": True},
                    ],
                    "role": "reasoning",
                }
            ],
            "optionId": "thinking",
            "efforts": ["high", "xhigh"],
            "reviewEfforts": ["high", "xhigh"],
        }
    ],
    "defaults": [
        {"role": role, "pin": ["ohmypi", "openai-codex/gpt-6.3-astra", effort]}
        for role, effort in (
            ("contract_architect", "xhigh"), ("worker_complex", "xhigh"),
            ("worker_standard", "high"), ("reviewer_standard", "high"),
            ("reviewer_adversarial", "xhigh"),
        )
    ],
    "projectDefault": {"instanceId": "ohmypi", "model": "openai-codex/gpt-6.3-astra"},
    "rolesRevision": 1,
    "policySnapshot": None,
}

PLANNING_PROMPT_FIXTURE = {
    "roles": [
        "contract_architect",
        "worker_standard",
        "reviewer_adversarial",
    ],
    "budget": {
        "window": 272000,
        "ceiling": 258000,
        "target": 150000,
        "handoff": 180000,
        "stop": 200000,
    },
    "reviewPolicy": {
        "freshContext": True,
        "inputs": ["acceptance", "ownedDiff", "testOutput"],
        "maxPasses": 1,
        "maxFixCycles": 2,
    },
    "handoffMaxWords": 250,
}

COMMISSIONING_FIXTURE = {
    "policyPackId": "openai-astra-sol",
    "enabled": True,
    "commissioned": True,
    "routingMode": "enabled",
    "modelSlugMismatches": [],
    "readOnlyProfile": {
        "available": True,
        "model": "openai-codex/gpt-6.3-astra",
        "efforts": ["high", "xhigh"],
        "reason": None,
    },
    "scopedProfile": {
        "available": True,
        "model": "openai-codex/gpt-6.2-sol",
        "efforts": ["medium", "high"],
        "reason": None,
    },
}

PLAN_BUDGET = {
    "window": 272000,
    "ceiling": 258000,
    "target": 150000,
    "handoff": 180000,
    "stop": 200000,
}

PLAN_REVIEW_POLICY = {
    "freshContext": True,
    "inputs": ["acceptance", "ownedDiff", "testOutput"],
    "maxPasses": 1,
    "maxFixCycles": 2,
}

# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def now_ms() -> int:
    return int(time.time() * 1000)


def utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def parse_accept_encoding(value: str | None) -> dict[str, float]:
    result: dict[str, float] = {}
    if not value:
        return result
    for part in value.split(","):
        part = part.strip()
        if not part:
            continue
        bits = [b.strip() for b in part.split(";")]
        coding = bits[0].lower()
        q = 1.0
        for param in bits[1:]:
            if param.lower().startswith("q="):
                try:
                    q = float(param[2:])
                except ValueError:
                    q = 0.0
        result[coding] = max(0.0, min(1.0, q))
    return result


def choose_encoding(header: str | None, brotli_available: bool) -> str:
    """Choose br > gzip > identity according to measured Accept-Encoding q-values."""
    weights = parse_accept_encoding(header)
    if not weights:
        return "identity"
    star = weights.get("*")
    def weight(name: str) -> float:
        if name in weights:
            return weights[name]
        if star is not None:
            return star
        return 0.0
    br_q = weight("br") if brotli_available else 0.0
    gzip_q = max(weight("gzip"), weight("x-gzip"))
    identity_q = weights.get("identity", 0.0)
    candidates: list[tuple[float, str]] = []
    if br_q > 0:
        candidates.append((br_q, "br"))
    if gzip_q > 0:
        candidates.append((gzip_q, "gzip"))
    if identity_q > 0 or not candidates:
        candidates.append((identity_q, "identity"))
    # Highest q wins; on ties prefer br, then gzip, then identity.
    preference = {"br": 3, "gzip": 2, "identity": 1}
    best = max(candidates, key=lambda item: (item[0], preference.get(item[1], 0)))
    return best[1]


CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wasm": "application/wasm",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
}

COMPRESSIBLE_SUFFIXES = {
    ".html", ".htm", ".js", ".mjs", ".css", ".wasm", ".json", ".map",
    ".webmanifest", ".svg", ".txt", ".xml",
}

ASSET_EXTENSIONS = {
    ".js", ".mjs", ".css", ".wasm", ".json", ".map", ".svg", ".png", ".jpg",
    ".jpeg", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".webmanifest",
}


def content_type_for(path: Path, default: str = "application/octet-stream") -> str:
    return CONTENT_TYPES.get(path.suffix.lower(), default)


# ---------------------------------------------------------------------------
# Fixture data builders
# ---------------------------------------------------------------------------


def environment_descriptor() -> dict:
    return {
        "environmentId": ENV_ID,
        "label": "Canicode Qualification Fixture",
        "platform": {"os": "linux", "arch": "x64", "machine": "server"},
        "serverVersion": "0.2.0-fixture",
        "orchestrationProtocolVersion": 2,
        "databaseMigration": 142,
        "capabilities": {
            "repositoryIdentity": True,
            "fileAttachments": {"maxUploadBytes": 52428800},
            "normalizedImageUploads": {"maxUploadBytes": 10485760, "mimeTypes": []},
            "composerDraftSync": True,
        },
    }


def auth_descriptor() -> dict:
    return {
        "policy": "remote-reachable",
        "bootstrapMethods": ["one-time-token"],
        "sessionMethods": ["browser-session-cookie"],
        "sessionCookieName": "t3_session",
        "serverUpdateScope": "environment:maintain",
    }


def server_config() -> dict:
    return {
        "environment": environment_descriptor(),
        "auth": auth_descriptor(),
        "cwd": "/work",
        "hostname": "canicode-fixture",
        "keybindingsConfigPath": "/work/.canicode/keybindings.json",
        "keybindings": [],
        "issues": [],
        "providers": [],
        "availableEditors": [],
        "observability": {"logging": False},
        "settings": {},
        "executionPlansV1": True,
        "executionRunsV1": True,
        "serverTime": utc_now(),
    }


def shell_snapshot() -> dict:
    now = "2026-12-28T00:00:00.000Z"
    project = {
        "id": PROJECT_ID,
        "title": "Canicode Fixture Project",
        "workspaceRoot": "/work",
        "defaultModelSelection": {
            "instanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": {"thinking": "xhigh"},
        },
        "scripts": [],
        "createdAt": now,
        "updatedAt": now,
    }
    thread = {
        "createdBy": "user",
        "creationSource": "web",
        "id": THREAD_ID,
        "projectId": PROJECT_ID,
        "title": "Qualification Thread",
        "providerInstanceId": "ohmypi",
        "modelSelection": {
            "instanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": {"thinking": "xhigh"},
        },
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "branch": "main",
        "worktreePath": None,
        "lineage": {
            "parentThreadId": None,
            "relationshipToParent": None,
            "rootThreadId": THREAD_ID,
        },
        "forkedFrom": None,
        "createdAt": now,
        "updatedAt": now,
        "archivedAt": None,
        "pinnedAt": None,
        "deletedAt": None,
        "status": "idle",
        "pendingRuntimeRequest": None,
        "latestVisibleMessage": None,
        "latestUserMessageAt": None,
        "hasActionableProposedPlan": False,
        "itemCount": 1,
        "visibleItemCount": 1,
        "activeRunId": None,
        "latestRunId": None,
        "settledOverride": None,
        "settledAt": None,
        "canSteer": True,
    }
    return {
        "schemaVersion": 2,
        "snapshotSequence": 10,
        "projects": [project],
        "threads": [thread],
        "archivedThreads": [],
    }


def initial_item() -> dict:
    return {
        "id": "item-initial",
        "type": "assistant_message",
        "threadId": THREAD_ID,
        "runId": None,
        "nodeId": None,
        "providerThreadId": None,
        "providerTurnId": None,
        "nativeItemRef": None,
        "parentItemId": None,
        "ordinal": 0,
        "status": "completed",
        "title": None,
        "startedAt": "2026-12-28T00:00:00.000Z",
        "completedAt": "2026-12-28T00:00:01.000Z",
        "updatedAt": "2026-12-28T00:00:01.000Z",
        "createdAt": "2026-12-28T00:00:01.000Z",
        "messageId": "msg-initial",
        "text": "Initial assistant message for thread t1: canicode browser qualification fixture.",
        "streaming": False,
        "textOmitted": False,
        "attachments": [],
    }


def thread_snapshot_payload(thread_id: str = THREAD_ID, sequence: int = 1) -> dict:
    now = "2026-12-28T00:00:00.000Z"
    thread = {
        "createdBy": "user",
        "creationSource": "web",
        "id": thread_id,
        "projectId": PROJECT_ID,
        "title": "Qualification Thread",
        "providerInstanceId": "ohmypi",
        "modelSelection": {
            "instanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": {"thinking": "xhigh"},
        },
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "branch": "main",
        "worktreePath": None,
        "lineage": {
            "parentThreadId": None,
            "relationshipToParent": None,
            "rootThreadId": thread_id,
        },
        "forkedFrom": None,
        "activeProviderThreadId": None,
        "createdAt": now,
        "updatedAt": now,
        "archivedAt": None,
        "pinnedAt": None,
        "deletedAt": None,
    }
    item = initial_item()
    if thread_id != THREAD_ID:
        item["id"] = f"item-initial-{thread_id}"
        item["threadId"] = thread_id
        item["messageId"] = f"msg-initial-{thread_id}"
    projection = {
        "thread": thread,
        "runs": [],
        "attempts": [],
        "nodes": [],
        "subagents": [],
        "providerSessions": [],
        "providerThreads": [],
        "providerTurns": [],
        "runtimeRequests": [],
        "messages": [],
        "plans": [],
        "turnItems": [item],
        "checkpointScopes": [],
        "checkpoints": [],
        "contextHandoffs": [],
        "contextTransfers": [],
        "visibleTurnItems": [
            {
                "position": 0,
                "visibility": "local",
                "sourceThreadId": thread_id,
                "sourceItemId": item["id"],
                "item": item,
            }
        ],
        "updatedAt": "2026-12-28T00:00:01.000Z",
    }
    return {
        "kind": "snapshot",
        "snapshotSequence": sequence,
        "projection": projection,
        "historyCursor": None,
        "hasMoreHistory": False,
    }


def prepared_plan(source: str = "") -> dict:
    return {
        "planId": "plan-1",
        "createdAt": "2026-12-28T00:00:00.000Z",
        "source": source if source else "# Prepared plan fixture\n",
        "compiled": {
            "version": 1,
            "environmentId": ENV_ID,
            "projectId": PROJECT_ID,
            "title": "Prepared Plan Fixture",
            "budget": dict(PLAN_BUDGET),
            "reviewPolicy": copy.deepcopy(PLAN_REVIEW_POLICY),
            "handoffMaxWords": 250,
            "threads": [],
            "edges": [],
            "waves": [],
            "criticalPath": [],
            "maxParallelism": 0,
            "initialFrontier": [],
            "rolesRevision": 1,
            "policySnapshot": None,
        },
    }


def prepared_plan_summary() -> dict:
    return {
        "planId": "plan-1",
        "createdAt": "2026-12-28T00:00:00.000Z",
        "environmentId": ENV_ID,
        "projectId": PROJECT_ID,
        "title": "Prepared Plan Fixture",
        "threadCount": 26,
    }


def run_node(status: str = "running", completed_at: str | None = None, peak_tokens: int = 110000) -> dict:
    return {
        "planThreadId": "T0",
        "status": status,
        "attempt": 1,
        "fixCyclesUsed": 0,
        "runtimeThreadId": "worker-0",
        "reviewerThreadId": "reviewer-0",
        "worktreePath": "/work/.worktrees/T0",
        "baseRefSha": "a" * 40,
        "headCommitSha": None if status == "running" else "b" * 40,
        "peakTokensObserved": peak_tokens,
        "handoffs": [],
        "diffViolations": [],
        "blockingReason": None,
        "startedAt": "2026-12-28T00:00:00.000Z",
        "completedAt": completed_at,
    }


def execution_run_summary(revision: int = 2) -> dict:
    return {
        "id": "run-1",
        "environmentId": ENV_ID,
        "projectId": PROJECT_ID,
        "preparedPlanId": "plan-1",
        "baseBranchRef": "main",
        "maxConcurrency": 4,
        "status": "running",
        "revision": revision,
        "createdAt": "2026-12-28T00:00:00.000Z",
        "updatedAt": "2026-12-28T00:12:00.000Z" if revision >= 2 else "2026-12-28T00:00:00.000Z",
        "completedAt": None,
        "nodeCount": 1,
    }


def execution_run_snapshot() -> dict:
    return {
        "id": "run-1",
        "environmentId": ENV_ID,
        "projectId": PROJECT_ID,
        "preparedPlanId": "plan-1",
        "baseBranchRef": "main",
        "maxConcurrency": 4,
        "status": "running",
        "revision": 0,
        "createdAt": "2026-12-28T00:00:00.000Z",
        "updatedAt": "2026-12-28T00:00:00.000Z",
        "completedAt": None,
        "nodes": {"T0": run_node("running", None, 110000)},
        "repositories": [{"repoId": "app", "workspaceRoot": "/work/app", "access": "read_write"}],
        "phaseStates": [execution_phase("active")],
    }


def execution_phase(status: str) -> dict:
    return {
        "phaseId": "build", "ordinal": 0, "status": status, "totalThreads": 1,
        "approvedThreads": int(status == "approved"), "unconfirmedStopThreads": [],
    }


def execution_run_delta() -> dict:
    """Revision 2: T0 passes after the external gate opens."""
    return {
        "run": execution_run_summary(2),
        "phaseStates": [execution_phase("approved")],
        "changedNodes": [
            run_node("passed", "2026-12-28T00:12:00.000Z", 123456),
        ],
    }


# ---------------------------------------------------------------------------
# Lightweight Markdown plan graph synthesis for executionPlans.check
# ---------------------------------------------------------------------------


def _label_to_plan_id(label: str) -> str | None:
    label = " ".join(label.strip().split())
    match = re.fullmatch(r"Thread\s+(\d+)", label)
    if match:
        return f"T{int(match.group(1))}"
    match = re.fullmatch(r"Subsystem Integration\s+(\d+)", label)
    if match:
        return f"SI{int(match.group(1))}"
    if label == "Final Thread":
        return "FINAL"
    return None


def _plan_span(source: str, start_char: int, end_char: int) -> dict:
    start_char = max(0, min(start_char, len(source)))
    end_char = max(start_char, min(end_char, len(source)))
    return {
        "start": utf16_len(source[:start_char]),
        "end": utf16_len(source[:end_char]),
        "line": source.count("\n", 0, start_char) + 1,
    }


def build_plan_graph(source: str) -> dict | None:
    """Compile a best-effort ExecutionPlanGraph from Section A–E Markdown.

    The renderer parses plans locally in its wasm worker; this server-side parser is
    only intended to produce a contract-shaped `executionPlans.check.graph` value for
    the golden fixture (and any similar multi-thread plan).
    """
    if "Section A" not in source:
        return None
    lines = source.splitlines(keepends=True)
    line_starts: list[int] = []
    offset = 0
    for line in lines:
        line_starts.append(offset)
        offset += len(line)

    rows: list[dict] = []
    table_start: int | None = None
    table_end: int | None = None
    for index, line in enumerate(lines):
        match = re.match(
            r"^\|\s*([^|]+?)\s*\|\s*Wave\s+(\d+)\s*/\s*([^|]*?)\s*\|\s*(\d+)\s*\|\s*~?(\d+)K\s*\|",
            line,
        )
        if not match:
            continue
        label = match.group(1).strip()
        tid = _label_to_plan_id(label)
        if tid is None:
            continue
        if table_start is None:
            table_start = line_starts[index]
        table_end = line_starts[index] + len(line)
        dep_text = match.group(3).strip()
        deps: list[str] = []
        if dep_text and dep_text.lower() not in {"none", "—", "-"}:
            for bit in dep_text.split(","):
                dep_id = _label_to_plan_id(bit.strip())
                if dep_id and dep_id not in deps:
                    deps.append(dep_id)
        rows.append(
            {
                "id": tid,
                "label": label,
                "wave": int(match.group(2)),
                "deps": deps,
                "owned_count": int(match.group(4)),
                "peak": int(match.group(5)) * 1000,
                "line_index": index,
            }
        )
    if not rows:
        return None

    headers: dict[str, dict] = {}
    section = "C"
    for index, line in enumerate(lines):
        section_match = re.match(r"^#{2,4}\s+Section\s+([BCDE])\b", line)
        if section_match:
            section = section_match.group(1)
            continue
        header_match = re.match(r"^\*\*(.+?):\s*(.+?)\*\*\s*$", line)
        if not header_match:
            continue
        label = header_match.group(1).strip()
        tid = _label_to_plan_id(label)
        if tid is not None:
            headers[tid] = {
                "title": header_match.group(2).strip(),
                "section": section,
                "line_index": index,
                "start": line_starts[index],
            }

    section_a_start = table_start if table_start is not None else 0
    if table_start is None:
        table_start = 0
    section_a_end = table_end if table_end is not None else min(len(source), table_start + 1)

    # Compute thread spans bounded by the next thread header (or next section).
    header_starts = sorted({h["start"] for h in headers.values()})
    thread_spans: dict[str, tuple[int, int]] = {}
    for tid, info in headers.items():
        start = info["start"]
        next_starts = [s for s in header_starts if s > start]
        end = min(next_starts) if next_starts else len(source)
        thread_spans[tid] = (start, end)

    threads: list[dict] = []
    source_map_threads: list[dict] = []
    known_ids = {row["id"] for row in rows}
    for row in rows:
        tid = row["id"]
        header = headers.get(tid)
        section = header["section"] if header else (
            "B" if tid.startswith("T0") else "E" if tid == "FINAL" else
            "D" if tid.startswith("SI") else "C"
        )
        kind = (
            "contract" if tid == "T0" else "gate" if tid == "FINAL" else
            "merge" if tid.startswith("SI") else "micro"
        )
        if tid == "T0":
            run_role, review_role = "contract_architect", "reviewer_adversarial"
        elif tid.startswith("SI") or tid == "FINAL":
            run_role, review_role = "integrator", "reviewer_adversarial"
        else:
            run_role, review_role = "worker_standard", "reviewer_adversarial"
        title = header["title"] if header else row["label"]
        deps = [d for d in row["deps"] if d in known_ids]
        row["deps"] = deps
        threads.append(
            {
                "id": tid,
                "displayLabel": row["label"],
                "title": title,
                "kind": kind,
                "section": section,
                "dependsOn": deps,
                "ownedFiles": [],
                "readOnlyRefs": [],
                "estPeakContext": row["peak"],
                "runWhy": "",
                "reviewWhy": "",
                "prompt": "",
                "declaredWave": row["wave"],
                "runRole": run_role,
                "reviewRole": review_role,
                "reviewFresh": True,
            }
        )
        span_start, span_end = thread_spans.get(tid, (table_start, section_a_end))
        header_start = span_start
        header_end = min(span_end, span_start + len(lines[0]) if lines else span_start + 1)
        metadata_end = min(span_end, header_end + 1)
        span = _plan_span(source, span_start, span_end)
        source_map_threads.append(
            {
                "section": span,
                "header": _plan_span(source, header_start, header_end),
                "metadata": _plan_span(source, header_end, metadata_end),
                "prompt": _plan_span(source, metadata_end, span_end),
                "fields": {},
            }
        )

    deps_by_id = {row["id"]: row["deps"] for row in rows}
    edges = []
    for row in rows:
        for dep in row["deps"]:
            edges.append({"from": dep, "to": row["id"]})

    max_wave = max((row["wave"] for row in rows), default=0)
    waves: list[list[str]] = [[] for _ in range(max_wave + 1)]
    for row in rows:
        waves[row["wave"]].append(row["id"])
    waves = [wave for wave in waves if wave]

    memo_paths: dict[str, list[str]] = {}
    def longest_path(node: str, visiting: set[str]) -> list[str]:
        if node in memo_paths:
            return memo_paths[node]
        if node in visiting:
            return [node]
        visiting.add(node)
        best = [node]
        for dep in deps_by_id.get(node, []):
            path = longest_path(dep, visiting) + [node]
            if len(path) > len(best):
                best = path
        visiting.discard(node)
        memo_paths[node] = best
        return best
    critical_path: list[str] = []
    for row in rows:
        path = longest_path(row["id"], set())
        if len(path) > len(critical_path):
            critical_path = path
    initial_frontier = [row["id"] for row in rows if not row["deps"]]
    max_parallelism = max((len(w) for w in waves), default=0)

    document = {
        "title": "Execution Plan",
        "budget": dict(PLAN_BUDGET),
        "roles": copy.deepcopy(ROUTING_FIXTURE["defaults"]),
        "threads": threads,
        "sourceMap": {
            "sectionA": _plan_span(source, section_a_start, section_a_end),
            "threads": source_map_threads,
        },
    }
    return {
        "document": document,
        "analysis": {
            "edges": edges,
            "waves": waves,
            "criticalPath": critical_path,
            "maxParallelism": max_parallelism,
            "initialFrontier": initial_frontier,
        },
    }


def build_plan_check_result(source: str) -> dict:
    graph = build_plan_graph(source)
    return {
        "graph": graph,
        "diagnostics": [],
        "bindings": [],
        "rolesRevision": 1,
        "policySnapshot": None,
    }


# ---------------------------------------------------------------------------
# Console instrumentation injected when the test cookie is present
# ---------------------------------------------------------------------------

CONSOLE_PRELUDE = r"""
<script>
(function () {
  window.__canicodeTestErrors = [];
  window.__canicodeTestRequests = [];
  function recordError(kind, detail) {
    try {
      var s = String(detail || "");
      if (s.length > 4000) s = s.slice(0, 4000) + "…";
      window.__canicodeTestErrors.push({ kind: kind, detail: s, at: Date.now() });
    } catch (e) {}
  }
  function absoluteUrl(value) {
    try { return new URL(String(value), location.href).href; } catch (e) { return String(value); }
  }
  function recordRequest(kind, url, method) {
    try {
      window.__canicodeTestRequests.push({
        kind: kind,
        method: method || null,
        url: absoluteUrl(url),
        at: Date.now()
      });
    } catch (e) {}
  }
  if (window.console && console.error) {
    var originalError = console.error;
    console.error = function () {
      var parts = Array.prototype.map.call(arguments, function (a) {
        try { return (a && (a.stack || a.message)) || String(a); } catch (e) { return String(a); }
      });
      recordError("console.error", parts.join(" "));
      return originalError.apply(console, arguments);
    };
  }
  window.addEventListener("error", function (event) {
    recordError("window.error", (event && event.message ? event.message : "error") +
      " @ " + ((event && event.filename) || "") + ":" + ((event && event.lineno) || 0) +
      ":" + ((event && event.colno) || 0));
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event ? event.reason : null;
    recordError("unhandledrejection", (reason && (reason.stack || reason.message)) || reason || "rejection");
  });
  if (window.fetch) {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = (typeof input === "string") ? input : ((input && input.url) || String(input));
      var method = (init && init.method) || (input && input.method) || "GET";
      recordRequest("fetch", url, method);
      var promise = nativeFetch.apply(this, arguments);
      if (promise && promise.catch) {
        promise.catch(function (err) {
          recordError("fetch.rejection", absoluteUrl(url) + ": " + ((err && err.message) || err));
        });
      }
      return promise;
    };
  }
  if (window.XMLHttpRequest) {
    var nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      recordRequest("xhr", url, method);
      return nativeOpen.apply(this, arguments);
    };
  }
  if (window.WebSocket) {
    var NativeWebSocket = window.WebSocket;
    function TestWebSocket(url, protocols) {
      recordRequest("websocket", url, "WS");
      return protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
    }
    TestWebSocket.prototype = NativeWebSocket.prototype;
    Object.setPrototypeOf(TestWebSocket, NativeWebSocket);
    window.WebSocket = TestWebSocket;
  }
  if (window.EventSource) {
    var NativeEventSource = window.EventSource;
    function TestEventSource(url, config) {
      recordRequest("eventsource", url, "GET");
      return config === undefined ? new NativeEventSource(url) : new NativeEventSource(url, config);
    }
    TestEventSource.prototype = NativeEventSource.prototype;
    Object.setPrototypeOf(TestEventSource, NativeEventSource);
    window.EventSource = TestEventSource;
  }
  if (window.Worker) {
    var NativeWorker = window.Worker;
    function TestWorker(url, options) {
      recordRequest("worker", url, "GET");
      return options === undefined ? new NativeWorker(url) : new NativeWorker(url, options);
    }
    TestWorker.prototype = NativeWorker.prototype;
    Object.setPrototypeOf(TestWorker, NativeWorker);
    window.Worker = TestWorker;
  }
  if (navigator.sendBeacon) {
    var nativeBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      recordRequest("beacon", url, "POST");
      return nativeBeacon(url, data);
    };
  }
})();
</script>
"""


def inject_console_prelude(html: str) -> str:
    match = re.search(r"<head\b[^>]*>", html, re.IGNORECASE)
    if match:
        return html[: match.end()] + CONSOLE_PRELUDE + html[match.end():]
    match = re.search(r"<html\b[^>]*>", html, re.IGNORECASE)
    if match:
        return html[: match.end()] + CONSOLE_PRELUDE + html[match.end():]
    return CONSOLE_PRELUDE + html


# ---------------------------------------------------------------------------
# RFC6455 WebSocket connection
# ---------------------------------------------------------------------------


class WebSocketClosed(Exception):
    pass


def _recv_exact(sock: socket.socket, count: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < count:
        piece = sock.recv(count - len(chunks))
        if not piece:
            raise WebSocketClosed()
        chunks.extend(piece)
    return bytes(chunks)


class WsConnection:
    def __init__(self, sock: socket.socket):
        self.sock = sock
        self.send_lock = threading.Lock()
        self.closed = False

    def send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            raise WebSocketClosed()
        header = bytearray([0x80 | (opcode & 0x0F)])
        length = len(payload)
        if length < 126:
            header.append(length)
        elif length < 65536:
            header.append(126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", length))
        with self.send_lock:
            if self.closed:
                raise WebSocketClosed()
            try:
                self.sock.sendall(bytes(header) + payload)
            except OSError as error:
                self.closed = True
                raise WebSocketClosed() from error

    def send_text(self, text: str) -> None:
        self.send_frame(0x1, text.encode("utf-8"))

    def send_json(self, obj: object) -> None:
        self.send_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False))

    def close(self, code: int = 1000) -> None:
        if self.closed:
            return
        try:
            self.send_frame(0x8, struct.pack("!H", code))
        except Exception:
            pass
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass

    def read_message(self) -> tuple[str, bytes]:
        """Read a complete WebSocket message. Returns ('text'|'binary', payload).

        Control ping/pong frames are handled internally; close returns ('close', payload).
        """
        fragments = bytearray()
        message_opcode: int | None = None
        while True:
            first, second = _recv_exact(self.sock, 2)
            fin = bool(first & 0x80)
            opcode = first & 0x0F
            masked = bool(second & 0x80)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack("!H", _recv_exact(self.sock, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", _recv_exact(self.sock, 8))[0]
            if length > 16 * 1024 * 1024:
                raise WebSocketClosed()
            mask = _recv_exact(self.sock, 4) if masked else b""
            payload = _recv_exact(self.sock, length) if length else b""
            if masked:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x8:  # close
                return ("close", payload)
            if opcode == 0x9:  # ping -> pong
                try:
                    self.send_frame(0xA, payload)
                except Exception:
                    pass
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode in (0x1, 0x2):
                message_opcode = opcode
                fragments = bytearray(payload)
                if fin:
                    return ("text" if opcode == 0x1 else "binary", bytes(fragments))
                continue
            if opcode == 0x0 and message_opcode is not None:
                fragments.extend(payload)
                if fin:
                    return ("text" if message_opcode == 0x1 else "binary", bytes(fragments))
                continue
            # Unknown opcode: ignore.
        # unreachable


# ---------------------------------------------------------------------------
# Fixture state and RPC handlers
# ---------------------------------------------------------------------------


class RpcFailure(Exception):
    def __init__(self, message: str, error_tag: str = "EnvironmentInternalError"):
        super().__init__(message)
        self.message = message
        self.error_tag = error_tag


class FixtureState:
    def __init__(self, dist: Path, credential: str, brotli: str | None):
        self.dist = dist.resolve()
        self.credential = credential
        self.brotli = brotli
        self.origin_label = ""
        self.lock = threading.RLock()
        self.cache_lock = threading.RLock()
        self.raw_cache: dict[str, tuple[int, int, bytes]] = {}
        self.compressed_cache: dict[tuple[str, int, int, str, bool], bytes] = {}
        self.instrumented_cache: dict[tuple[str, int, int], str] = {}
        self.reset()

    # -- lifecycle ---------------------------------------------------------
    def reset(self) -> None:
        with self.lock:
            old_connections = list(self.connections) if hasattr(self, "connections") else []
            self.sessions: set[str] = set()
            self.session_cookies: dict[str, dict] = {}
            self.tickets: dict[str, float] = {}
            self.connections: set[WsConnection] = set()
            self.thread_subs: list[dict] = []
            self.draft_subs: list[dict] = []
            self.terminal_subs: list[dict] = []
            self.server_config_subs: list[dict] = []
            self.other_subs: list[dict] = []

            self.auth_browser_session_calls = 0
            self.auth_success_count = 0
            self.auth_failures = 0
            self.session_checks = 0
            self.session_checks_authenticated = 0
            self.tickets_issued = 0
            self.ws_connections = 0
            self.ws_active = 0

            self.methods: dict[str, int] = {}
            self.unknown_methods: list[str] = []
            self.request_log: list[dict] = []

            self.draft_records: dict[str, dict] = {}
            self.composer_sync_calls = 0
            self.composer_sync_summaries: list[dict] = []

            self.attachments: dict[str, dict] = {}
            self.upload_tickets: dict[str, dict] = {}
            self.created_upload_urls: list[dict] = []
            self.uploads_log: list[dict] = []
            self.assets: dict[str, dict] = {}
            self.assets_created: list[dict] = []
            self.asset_requests: list[dict] = []
            self.attach_sequence = 0
            self.asset_sequence = 0

            self.dispatches: list[dict] = []
            self.dispatch_count = 0
            self.held_dispatch_records: list[dict] = []
            self.released_dispatches = 0
            self.streamed_replies: list[dict] = []
            self.reply_sequence = 0
            self.thread_event_sequence: dict[str, int] = {THREAD_ID: 1}
            self.launch_thread_requests: list[dict] = []

            self.terminal_attach_count = 0
            self.terminal_observe_count = 0
            self.terminal_reply_seen = False
            self.terminal_reply_data = ""
            self.terminal_reply_writes = 0
            self.terminal_write_chunks = 0
            self.terminal_write_utf16_lengths: list[int] = []
            self.terminal_write_parts: list[str] = []
            self.terminal_nonreply_bytes = 0
            self.terminal_live_sent = 0
            self.terminal_ack_sent = 0
            self.terminal_paste_bytes = 0
            self.terminal_paste_sha256 = ""
            self.terminal_paste_ok = False

            self.ghostty_requests: list[dict] = []
            self.wasm_requests: list[dict] = []
            self.asset_http_requests: list[dict] = []

            self.execution_context_calls = 0
            self.execution_check_calls = 0
            self.execution_prepare_calls = 0
            self.execution_list_calls = 0
            self.execution_commissioning_calls = 0
            self.execution_get_calls = 0
            self.execution_delete_calls = 0
            self.execution_set_defaults_calls = 0
            self.execution_checks: list[dict] = []
            self.execution_roles_revision = 1
            self.execution_plan_saved: list[dict] = [prepared_plan_summary()]

            self.execution_runs_list_calls = 0
            self.execution_runs_get_calls = 0
            self.execution_runs_events_calls = 0
            self.execution_runs_events_emitted = 0
            self.execution_runs_event_payloads: list[dict] = []
            self.execution_runs_mutations: list[str] = []

        for conn in old_connections:
            try:
                conn.close()
            except Exception:
                pass

    def set_origin(self, origin: str) -> None:
        with self.lock:
            self.origin_label = origin

    def remove_connection(self, conn: WsConnection) -> None:
        with self.lock:
            self.connections.discard(conn)
            self.ws_active = len([c for c in self.connections if not c.closed])
            self.thread_subs = [s for s in self.thread_subs if s["conn"] is not conn]
            self.draft_subs = [s for s in self.draft_subs if s["conn"] is not conn]
            self.terminal_subs = [s for s in self.terminal_subs if s["conn"] is not conn]
            self.server_config_subs = [s for s in self.server_config_subs if s["conn"] is not conn]
            self.other_subs = [s for s in self.other_subs if s["conn"] is not conn]
            for held in self.held_dispatch_records:
                if held["conn"] is conn and not held["released"] and not held["cancelled"]:
                    held["cancelled"] = True
                    held["event"].set()

    def record_request(self, entry: dict) -> None:
        with self.lock:
            self.request_log.append(entry)
            if len(self.request_log) > 1500:
                del self.request_log[:500]

    def _method(self, tag: str) -> None:
        with self.lock:
            self.methods[tag] = self.methods.get(tag, 0) + 1

    def _unknown_method(self, tag: str) -> None:
        with self.lock:
            if tag not in self.unknown_methods:
                self.unknown_methods.append(tag)

    # -- static file/cache helpers ----------------------------------------
    def load_raw(self, path: Path) -> tuple[bytes, int, int]:
        stat = path.stat()
        key = str(path)
        with self.cache_lock:
            cached = self.raw_cache.get(key)
            if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
                return cached[2], stat.st_mtime_ns, stat.st_size
            raw = path.read_bytes()
            self.raw_cache[key] = (stat.st_mtime_ns, stat.st_size, raw)
            return raw, stat.st_mtime_ns, stat.st_size

    def compress(self, path: Path, raw: bytes, mtime_ns: int, size: int, encoding: str, console: bool) -> bytes:
        if encoding == "identity":
            return raw
        key = (str(path), mtime_ns, size, encoding, console)
        with self.cache_lock:
            cached = self.compressed_cache.get(key)
            if cached is not None:
                return cached
        if encoding == "gzip":
            encoded = gzip.compress(raw, compresslevel=6, mtime=0)
        elif encoding == "br":
            if not self.brotli:
                raise RuntimeError("brotli executable is not available")
            result = subprocess.run(
                [self.brotli, "-3", "-c"],
                input=raw,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
            if result.returncode != 0:
                raise RuntimeError(
                    f"brotli failed ({result.returncode}): {result.stderr.decode('utf-8', 'replace')}"
                )
            encoded = result.stdout
        else:
            encoded = raw
        with self.cache_lock:
            self.compressed_cache[key] = encoded
        return encoded

    def instrument_html(self, path: Path, raw: bytes, mtime_ns: int, size: int) -> bytes:
        key = (str(path), mtime_ns, size)
        with self.cache_lock:
            cached = self.instrumented_cache.get(key)
            if cached is not None:
                return cached.encode("utf-8")
        html = raw.decode("utf-8")
        transformed = inject_console_prelude(html)
        with self.cache_lock:
            self.instrumented_cache[key] = transformed
        return transformed.encode("utf-8")

    # -- auth helpers ------------------------------------------------------
    def create_session(self) -> str:
        token = "sess-" + secrets.token_urlsafe(24)
        with self.lock:
            self.sessions.add(token)
            self.auth_success_count += 1
            self.session_cookies[token] = {
                "sessionId": "session-" + secrets.token_hex(4),
                "expiresAt": "2099-01-01T00:00:00Z",
            }
        return token

    def session_valid(self, token: str | None) -> bool:
        if not token:
            return False
        with self.lock:
            return token in self.sessions

    def issue_ticket(self) -> str:
        ticket = "wsticket-" + secrets.token_urlsafe(18)
        with self.lock:
            self.tickets[ticket] = time.time() + 120.0
            self.tickets_issued += 1
        return ticket

    def consume_ticket(self, ticket: str | None) -> bool:
        if not ticket:
            return False
        with self.lock:
            expires = self.tickets.pop(ticket, None)
            if expires is None:
                return False
            return expires >= time.time()

    # -- attachment/asset helpers -----------------------------------------
    def create_attachment_upload(self, payload: dict) -> dict:
        name = str(payload.get("name") or "").strip()
        mime = str(payload.get("mimeType") or "").strip()
        try:
            size = int(payload.get("sizeBytes") or 0)
        except (TypeError, ValueError):
            raise RpcFailure("sizeBytes must be a number")
        if not name or not mime or size < 0:
            raise RpcFailure("name and mimeType must be non-empty and sizeBytes non-negative")
        with self.lock:
            self.attach_sequence += 1
            seq = self.attach_sequence
            attachment_id = f"att-{seq:04d}"
            token = f"upload-{seq:04d}-{secrets.token_hex(4)}"
            expires = now_ms() + 600000
            relative_url = f"/api/attachments/upload/{token}"
            record = {
                "attachmentId": attachment_id,
                "name": name,
                "mimeType": mime,
                "sizeBytes": size,
                "token": token,
                "relativeUrl": relative_url,
                "bytes": None,
            }
            self.attachments[attachment_id] = record
            self.upload_tickets[token] = record
            result = {
                "attachmentId": attachment_id,
                "relativeUrl": relative_url,
                "expiresAt": expires,
            }
            self.created_upload_urls.append(
                {
                    "attachmentId": attachment_id,
                    "name": name,
                    "mimeType": mime,
                    "sizeBytes": size,
                    "relativeUrl": relative_url,
                    "expiresAt": expires,
                }
            )
            return result

    def accept_attachment_upload(self, token: str, raw: bytes) -> dict:
        with self.lock:
            record = self.upload_tickets.get(token)
            if record is None:
                self.uploads_log.append(
                    {
                        "token": token,
                        "status": 404,
                        "bytes": len(raw),
                        "sha256": sha256_hex(raw),
                        "accepted": False,
                    }
                )
                raise RpcFailure("unknown attachment upload token", "EnvironmentResourceNotFoundError")
            if len(raw) == 0:
                self.uploads_log.append(
                    {
                        "token": token,
                        "status": 400,
                        "bytes": 0,
                        "accepted": False,
                    }
                )
                raise RpcFailure("attachment upload is empty")
            record["bytes"] = raw
            self.uploads_log.append(
                {
                    "token": token,
                    "attachmentId": record["attachmentId"],
                    "name": record["name"],
                    "mimeType": record["mimeType"],
                    "declaredSizeBytes": record["sizeBytes"],
                    "bytes": len(raw),
                    "sha256": sha256_hex(raw),
                    "status": 204,
                    "accepted": True,
                }
            )
            return record

    def create_asset_url(self, resource: dict) -> dict:
        if not isinstance(resource, dict):
            raise RpcFailure("resource must be an object")
        attachment_id = resource.get("attachmentId") or resource.get("id")
        with self.lock:
            record = self.attachments.get(str(attachment_id or ""))
            if record is None:
                raise RpcFailure("attachment not found", "EnvironmentResourceNotFoundError")
            file_name = str(resource.get("fileName") or resource.get("name") or record["name"])
            self.asset_sequence += 1
            seq = self.asset_sequence
            token = f"asset-{seq:04d}-{secrets.token_hex(4)}"
            quoted = urllib.parse.quote(file_name, safe="")
            relative_url = f"/api/assets/{token}/{quoted}"
            expires = now_ms() + 3600000
            asset = {
                "token": token,
                "attachmentId": record["attachmentId"],
                "fileName": file_name,
                "relativeUrl": relative_url,
                "expiresAt": expires,
                "mimeType": record["mimeType"],
                "bytes": record.get("bytes"),
                "createdAt": utc_now(),
            }
            self.assets[token] = asset
            self.assets_created.append(
                {
                    "token": token,
                    "attachmentId": record["attachmentId"],
                    "fileName": file_name,
                    "relativeUrl": relative_url,
                    "expiresAt": expires,
                }
            )
            return {"relativeUrl": relative_url, "expiresAt": expires}

    def resolve_asset(self, token: str, file_segment: str) -> dict:
        with self.lock:
            asset = self.assets.get(token)
            if asset is None or asset.get("bytes") is None:
                return {"found": False, "status": 404, "reason": "unknown asset ticket"}
            requested_name = urllib.parse.unquote(file_segment)
            if requested_name not in (asset["fileName"], asset["attachmentId"]):
                return {"found": False, "status": 404, "reason": "asset file name mismatch"}
            return {
                "found": True,
                "status": 200,
                "asset": asset,
                "bytes": asset["bytes"],
            }

    # -- draft helpers -----------------------------------------------------
    def drafts_snapshot_records(self) -> list[dict]:
        with self.lock:
            return [copy.deepcopy(v) for v in self.draft_records.values()]

    def composer_sync(self, payload: dict) -> dict:
        records = payload.get("records") if isinstance(payload, dict) else None
        if not isinstance(records, list):
            raise RpcFailure("records must be an array", "EnvironmentRequestInvalidError")
        applied: list[str] = []
        winners: list[dict] = []
        summaries: list[dict] = []
        with self.lock:
            for record in records:
                if not isinstance(record, dict) or not isinstance(record.get("draftKey"), str) or not record.get("draftKey"):
                    raise RpcFailure("invalid draft record", "EnvironmentRequestInvalidError")
                key = record["draftKey"]
                self.draft_records[key] = copy.deepcopy(record)
                applied.append(key)
                winners.append(copy.deepcopy(record))
                payload_obj = record.get("payload")
                prompt = ""
                attachments = []
                if isinstance(payload_obj, dict):
                    prompt = str(payload_obj.get("prompt") or "")
                    if isinstance(payload_obj.get("attachments"), list):
                        attachments = [
                            {
                                "name": a.get("name"),
                                "type": a.get("type"),
                                "sizeBytes": a.get("sizeBytes"),
                            }
                            for a in payload_obj["attachments"]
                            if isinstance(a, dict)
                        ]
                summaries.append(
                    {
                        "draftKey": key,
                        "kind": record.get("kind"),
                        "threadId": record.get("threadId"),
                        "updatedAtMs": record.get("updatedAtMs"),
                        "originClientId": record.get("originClientId"),
                        "deleted": record.get("deletedAtMs") is not None,
                        "deletedReason": record.get("deletedReason"),
                        "promptLength": len(prompt),
                        "promptSha256": sha256_hex(prompt.encode("utf-8")),
                        "attachments": attachments,
                    }
                )
            self.composer_sync_calls += 1
            self.composer_sync_summaries.extend(summaries)
            if len(self.composer_sync_summaries) > 200:
                del self.composer_sync_summaries[:-200]
        return {"appliedKeys": applied, "records": winners}

    # -- dispatch/stream helpers ------------------------------------------
    def send_chunk(self, conn: WsConnection, request_id, values: list) -> None:
        if not conn.closed:
            try:
                conn.send_json(
                    {"_tag": "Chunk", "requestId": request_id, "values": values}
                )
            except Exception:
                pass

    def send_exit_success(self, conn: WsConnection, request_id, value) -> None:
        if not conn.closed:
            try:
                conn.send_json(
                    {
                        "_tag": "Exit",
                        "requestId": request_id,
                        "exit": {"_tag": "Success", "value": value},
                    }
                )
            except Exception:
                pass

    def send_exit_failure(self, conn: WsConnection, request_id, message: str, tag: str = "EnvironmentInternalError") -> None:
        if not conn.closed:
            try:
                conn.send_json(
                    {
                        "_tag": "Exit",
                        "requestId": request_id,
                        "exit": {
                            "_tag": "Failure",
                            "cause": [
                                {
                                    "_tag": "Fail",
                                    "error": {
                                        "_tag": tag,
                                        "code": "internal_error",
                                        "message": message,
                                    },
                                }
                            ],
                        },
                    }
                )
            except Exception:
                pass

    def next_thread_sequence(self, thread_id: str) -> int:
        with self.lock:
            current = self.thread_event_sequence.get(thread_id, 1)
            self.thread_event_sequence[thread_id] = current + 1
            return current + 1

    def complete_dispatch(self, held: dict) -> None:
        if held["cancelled"] or held["conn"].closed:
            return
        payload = held["payload"]
        thread_id = str(payload.get("threadId") or THREAD_ID)
        prompt = str(payload.get("text") or "")
        with self.lock:
            self.reply_sequence += 1
            reply_number = self.reply_sequence
            sequence = self.next_thread_sequence(thread_id)
            item_id = f"item-reply-{reply_number}"
            message_id = f"msg-reply-{reply_number}"
            stamp = utc_now()
            reply_item = {
                "id": item_id,
                "type": "assistant_message",
                "threadId": thread_id,
                "runId": None,
                "nodeId": None,
                "providerThreadId": None,
                "providerTurnId": None,
                "nativeItemRef": None,
                "parentItemId": None,
                "ordinal": 1 + reply_number,
                "status": "completed",
                "title": None,
                "startedAt": stamp,
                "completedAt": stamp,
                "updatedAt": stamp,
                "createdAt": stamp,
                "messageId": message_id,
                "text": "Streamed reply: " + prompt,
                "streaming": False,
                "textOmitted": False,
                "attachments": [],
            }
            event = {
                "kind": "event",
                "sequence": sequence,
                "event": {
                    "id": f"event-{sequence}",
                    "type": "turn-item.updated",
                    "threadId": thread_id,
                    "occurredAt": stamp,
                    "payload": reply_item,
                },
            }
            subs = [s for s in self.thread_subs if s.get("threadId") == thread_id]
            self.streamed_replies.append(
                {
                    "threadId": thread_id,
                    "sequence": sequence,
                    "itemId": item_id,
                    "text": reply_item["text"],
                    "subscriberCount": len(subs),
                    "releasedAt": stamp,
                }
            )
        for sub in subs:
            self.send_chunk(sub["conn"], sub["requestId"], [event])
        self.send_exit_success(held["conn"], held["requestId"], {"sequence": sequence})

    def release_dispatches(self, index: int | None = None) -> int:
        with self.lock:
            targets = [
                h for h in self.held_dispatch_records
                if not h["released"] and not h["cancelled"]
            ]
            if index is not None:
                targets = [targets[index]] if 0 <= index < len(targets) else []
            for held in targets:
                held["released"] = True
            self.released_dispatches += len(targets)
        for held in targets:
            held["event"].set()
        return len(targets)

    # -- terminal helpers --------------------------------------------------
    def record_terminal_write(self, payload: dict, conn: WsConnection) -> dict:
        data = payload.get("data")
        if not isinstance(data, str):
            data = ""
        is_reply = bool(payload.get("reply"))
        if not is_reply and data.startswith("\x1b[?") and data.endswith("c"):
            # Terminal query replies (e.g. DA1) are distinct from user/paste writes.
            is_reply = True
        if is_reply:
            with self.lock:
                self.terminal_reply_seen = True
                self.terminal_reply_data = data
                self.terminal_reply_writes += 1
                subs = list(self.terminal_subs)
            printable = data.replace("\x1b", "ESC")
            for sub in subs:
                if sub["conn"].closed:
                    continue
                with self.lock:
                    sub["sequence"] += 1
                    sequence = sub["sequence"]
                    self.terminal_ack_sent += 1
                event = {
                    "type": "output",
                    "threadId": sub["threadId"],
                    "terminalId": sub["terminalId"],
                    "sequence": sequence,
                    "data": "\r\nACK_REPLY:" + printable + "\r\n",
                }
                self.send_chunk(sub["conn"], sub["requestId"], [event])
            return {"ok": True}
        with self.lock:
            self.terminal_write_chunks += 1
            self.terminal_write_utf16_lengths.append(utf16_len(data))
            self.terminal_write_parts.append(data)
            combined = "".join(self.terminal_write_parts)
            stripped = combined
            start_marker = "\x1b[200~"
            end_marker = "\x1b[201~"
            if stripped.startswith(start_marker):
                stripped = stripped[len(start_marker):]
            if stripped.endswith(end_marker):
                stripped = stripped[: -len(end_marker)]
            encoded = stripped.encode("utf-8")
            self.terminal_paste_bytes = len(encoded)
            self.terminal_paste_sha256 = sha256_hex(encoded)
            self.terminal_nonreply_bytes = sum(
                len(part.encode("utf-8")) for part in self.terminal_write_parts
            )
            self.terminal_paste_ok = (
                self.terminal_paste_bytes == TERMINAL_PASTE_BYTES
                and self.terminal_paste_sha256 == TERMINAL_PASTE_SHA256
                and self.terminal_write_chunks > 1
                and all(length <= 65536 for length in self.terminal_write_utf16_lengths)
            )
        return {"ok": True}

    def register_terminal_attach(self, conn: WsConnection, request_id, payload: dict) -> None:
        thread_id = str(payload.get("threadId") or THREAD_ID)
        terminal_id = str(payload.get("terminalId") or TERMINAL_ID)
        cols = int(payload.get("cols") or 88) if isinstance(payload.get("cols"), (int, float)) else 88
        rows = int(payload.get("rows") or 24) if isinstance(payload.get("rows"), (int, float)) else 24
        cwd = str(payload.get("cwd") or "/work")
        stamp = utc_now()
        snapshot = {
            "threadId": thread_id,
            "terminalId": terminal_id,
            "cwd": cwd,
            "worktreePath": payload.get("worktreePath"),
            "status": "running",
            "pid": TERMINAL_PID,
            "history": "CANICODE_FIXTURE terminal snapshot\r\nSNAPSHOT_DA1\r\n\x1b[c\r\n",
            "historySequenceState": 1,
            "exitCode": None,
            "exitSignal": None,
            "label": "bash",
            "updatedAt": stamp,
            "cols": cols,
            "rows": rows,
            "sequence": 0,
        }
        sub = {
            "conn": conn,
            "requestId": request_id,
            "threadId": thread_id,
            "terminalId": terminal_id,
            "sequence": 0,
            "liveSent": False,
        }
        with self.lock:
            self.terminal_subs.append(sub)
            self.terminal_attach_count += 1
        self.send_chunk(conn, request_id, [{"type": "snapshot", "snapshot": snapshot}])

        def emit_live() -> None:
            with self.lock:
                if sub not in self.terminal_subs:
                    return
                sub["sequence"] = 1
                sub["liveSent"] = True
                self.terminal_live_sent += 1
            if conn.closed:
                return
            event = {
                "type": "output",
                "threadId": thread_id,
                "terminalId": terminal_id,
                "sequence": 1,
                "data": "LIVE_DA1\r\n\x1b[c\r\n",
            }
            self.send_chunk(conn, request_id, [event])

        timer = threading.Timer(0.2, emit_live)
        timer.daemon = True
        timer.start()

    # -- RPC dispatch ------------------------------------------------------
    def handle_rpc(self, conn: WsConnection, request_id, tag: str, payload) -> None:
        self._method(tag)
        if not isinstance(payload, dict):
            payload = {} if payload is None else {"value": payload}
        try:
            # --- server config ---
            if tag == "server.getConfig":
                self.send_exit_success(conn, request_id, server_config())
                return
            if tag == "subscribeServerConfig":
                with self.lock:
                    sub = {"conn": conn, "requestId": request_id}
                    self.server_config_subs.append(sub)
                self.send_chunk(
                    conn,
                    request_id,
                    [{"version": 1, "type": "snapshot", "config": server_config()}],
                )
                return

            # --- orchestration streams ---
            if tag == "orchestration.subscribeShell":
                self.send_chunk(
                    conn,
                    request_id,
                    [{"kind": "snapshot", "snapshot": shell_snapshot()}, {"kind": "synchronized"}],
                )
                return
            if tag == "orchestration.subscribeThread":
                thread_id = str(payload.get("threadId") or THREAD_ID)
                snapshot = thread_snapshot_payload(thread_id)
                with self.lock:
                    self.thread_subs.append(
                        {"conn": conn, "requestId": request_id, "threadId": thread_id}
                    )
                self.send_chunk(conn, request_id, [snapshot, {"kind": "synchronized"}])
                return

            # --- composer drafts ---
            if tag == "composerDrafts.subscribe":
                with self.lock:
                    self.draft_subs.append({"conn": conn, "requestId": request_id})
                records = self.drafts_snapshot_records()
                self.send_chunk(conn, request_id, [{"type": "snapshot", "records": records}])
                return
            if tag == "composerDrafts.sync":
                result = self.composer_sync(payload)
                self.send_exit_success(conn, request_id, result)
                return

            # --- assistant dispatch ---
            if tag == "orchestration.dispatchCommand":
                command_type = payload.get("type")
                if command_type == "message.dispatch":
                    stored = copy.deepcopy(payload)
                    with self.lock:
                        self.dispatches.append(stored)
                        self.dispatch_count += 1
                        held = {
                            "conn": conn,
                            "requestId": request_id,
                            "payload": stored,
                            "event": threading.Event(),
                            "released": False,
                            "cancelled": False,
                        }
                        self.held_dispatch_records.append(held)
                    def wait_for_release() -> None:
                        if not held["event"].wait(120.0):
                            if not held["cancelled"]:
                                self.send_exit_failure(conn, request_id, "dispatch was not released by test fixture")
                            return
                        self.complete_dispatch(held)
                    threading.Thread(target=wait_for_release, daemon=True).start()
                    return
                with self.lock:
                    thread_id = str(payload.get("threadId") or THREAD_ID)
                    seq = self.next_thread_sequence(thread_id)
                    self.dispatches.append(copy.deepcopy(payload))
                self.send_exit_success(conn, request_id, {"sequence": seq})
                return
            if tag == "orchestration.launchThread":
                with self.lock:
                    self.launch_thread_requests.append(copy.deepcopy(payload))
                self.send_exit_success(
                    conn,
                    request_id,
                    {
                        "threadId": "t-new",
                        "projection": thread_snapshot_payload("t-new"),
                        "resumed": False,
                        "sequence": 1,
                    },
                )
                return
            if tag == "orchestration.getThreadProjection":
                self.send_exit_success(conn, request_id, thread_snapshot_payload(payload["threadId"])["projection"])
                return

            # --- terminal ---
            if tag in ("terminal.attach", "terminal.observe"):
                if tag == "terminal.observe":
                    with self.lock:
                        self.terminal_observe_count += 1
                self.register_terminal_attach(conn, request_id, payload)
                return
            if tag == "terminal.write":
                self.send_exit_success(conn, request_id, self.record_terminal_write(payload, conn))
                return
            if tag in ("terminal.open", "terminal.resize", "terminal.clear", "terminal.close", "terminal.restart"):
                if tag == "terminal.clear":
                    for sub in list(self.terminal_subs):
                        self.send_chunk(sub["conn"], sub["requestId"], [{"type": "cleared", "threadId": sub["threadId"], "terminalId": sub["terminalId"]}])
                self.send_exit_success(conn, request_id, {"ok": True})
                return
            if tag == "terminal.subscribeMetadata":
                self.send_chunk(conn, request_id, [{"terminals": []}])
                return

            # --- attachment/asset URL RPCs ---
            if tag == "attachments.createUploadUrl":
                self.send_exit_success(conn, request_id, self.create_attachment_upload(payload))
                return
            if tag == "assets.createUrl":
                resource = payload.get("resource") if isinstance(payload, dict) else None
                self.send_exit_success(conn, request_id, self.create_asset_url(resource or {}))
                return

            # --- execution plans ---
            if tag == "executionPlans.context":
                with self.lock:
                    self.execution_context_calls += 1
                self.send_exit_success(
                    conn,
                    request_id,
                    {
                        "environmentId": ENV_ID,
                        "routing": copy.deepcopy(ROUTING_FIXTURE),
                        "planningPrompt": copy.deepcopy(PLANNING_PROMPT_FIXTURE),
                    },
                )
                return
            if tag == "executionPlans.commissioning":
                with self.lock:
                    self.execution_commissioning_calls += 1
                self.send_exit_success(conn, request_id, copy.deepcopy(COMMISSIONING_FIXTURE))
                return
            if tag == "executionPlans.list":
                with self.lock:
                    self.execution_list_calls += 1
                    plans = copy.deepcopy(self.execution_plan_saved)
                self.send_exit_success(conn, request_id, {"plans": plans, "nextCursor": None})
                return
            if tag == "executionPlans.get":
                with self.lock:
                    self.execution_get_calls += 1
                plan_id = payload.get("planId")
                if plan_id == "plan-1":
                    self.send_exit_success(conn, request_id, {"plan": prepared_plan()})
                else:
                    self.send_exit_success(conn, request_id, {"plan": None})
                return
            if tag == "executionPlans.check":
                source = str(payload.get("source") or "")
                result = build_plan_check_result(source)
                with self.lock:
                    self.execution_check_calls += 1
                    self.execution_checks.append(
                        {
                            "projectId": payload.get("projectId"),
                            "sourceLength": len(source),
                            "sourceSha256": sha256_hex(source.encode("utf-8")),
                            "hasGraph": result["graph"] is not None,
                            "threads": len(result["graph"]["document"]["threads"]) if result["graph"] else 0,
                            "edges": len(result["graph"]["analysis"]["edges"]) if result["graph"] else 0,
                            "waves": len(result["graph"]["analysis"]["waves"]) if result["graph"] else 0,
                        }
                    )
                self.send_exit_success(conn, request_id, result)
                return
            if tag == "executionPlans.prepare":
                with self.lock:
                    self.execution_prepare_calls += 1
                    self.execution_plan_saved = [prepared_plan_summary()]
                source = str(payload.get("source") or "")
                self.send_exit_success(
                    conn,
                    request_id,
                    {"plan": prepared_plan(source), "diagnostics": []},
                )
                return
            if tag == "executionPlans.delete":
                with self.lock:
                    self.execution_delete_calls += 1
                    self.execution_plan_saved = []
                self.send_exit_success(conn, request_id, {"deleted": True})
                return
            if tag == "executionPlans.setDefaults":
                defaults = payload.get("defaults") if isinstance(payload, dict) else []
                with self.lock:
                    self.execution_set_defaults_calls += 1
                    self.execution_roles_revision += 1
                    revision = self.execution_roles_revision
                self.send_exit_success(
                    conn,
                    request_id,
                    {"rolesRevision": revision, "defaults": defaults if isinstance(defaults, list) else []},
                )
                return

            # --- execution runs ---
            if tag == "executionRuns.list":
                with self.lock:
                    self.execution_runs_list_calls += 1
                self.send_exit_success(
                    conn, request_id, {"runs": [execution_run_summary()], "nextCursor": None}
                )
                return
            if tag == "executionRuns.get":
                with self.lock:
                    self.execution_runs_get_calls += 1
                if payload.get("runId") == "run-1":
                    self.send_exit_success(conn, request_id, {"run": execution_run_snapshot()})
                else:
                    self.send_exit_success(conn, request_id, {"run": None})
                return
            if tag == "executionRuns.events":
                run_id = payload.get("runId")
                after = payload.get("afterRevision")
                delta = execution_run_delta()
                emit = run_id == "run-1" and (after is None or (isinstance(after, (int, float)) and after < 2))
                with self.lock:
                    self.execution_runs_events_calls += 1
                    self.other_subs.append({"conn": conn, "requestId": request_id, "tag": tag})
                    events = []
                    if emit:
                        if after is None or after < 1:
                            events.append({
                                "run": execution_run_summary(1), "changedNodes": [],
                                "externalGates": [{
                                    "gateId": "review", "status": "satisfied", "resolvedBy": "reviewer",
                                    "actorKind": "operator", "resolvedAt": "2026-12-28T00:01:00.000Z",
                                }],
                            })
                        events.append(delta)
                        self.execution_runs_events_emitted += len(events)
                        self.execution_runs_event_payloads.extend(copy.deepcopy(events))
                if events:
                    self.send_chunk(conn, request_id, events)
                # Keep the revision stream open after the real delta.
                return
            if tag in (
                "executionRuns.start", "executionRuns.pause", "executionRuns.resume",
                "executionRuns.cancel", "executionRuns.retryNode",
            ):
                with self.lock:
                    self.execution_runs_mutations.append(tag)
                self.send_exit_success(conn, request_id, {"run": execution_run_snapshot()})
                return

            # --- optional panels / auxiliary calls ---
            if tag == "peerLinks.names":
                self.send_exit_success(conn, request_id, {"links": []})
                return
            if tag == "autopilot.subscribe":
                self.send_chunk(conn, request_id, [{"status": "idle", "shiftId": None, "members": []}])
                return
            if tag == "projects.listEntries":
                self.send_exit_success(conn, request_id, {"entries": []})
                return
            if tag == "preview.list":
                self.send_exit_success(conn, request_id, {"previews": []})
                return
            if tag == "operatorRequests.listPending":
                self.send_exit_success(conn, request_id, {"requests": []})
                return
            if tag == "vcs.refreshStatus":
                self.send_exit_success(conn, request_id, {})
                return
            if tag == "orchestration.getFullThreadDiff":
                self.send_exit_success(conn, request_id, {"diff": ""})
                return

            # Permissive fallback: record and succeed with an empty object so one
            # auxiliary panel call cannot take down the whole protocol session.
            self._unknown_method(tag)
            self.send_exit_success(conn, request_id, {})
        except RpcFailure as error:
            self.send_exit_failure(conn, request_id, error.message, error.error_tag)
        except Exception as error:  # pragma: no cover - defensive fixture logging
            self.send_exit_failure(conn, request_id, f"{type(error).__name__}: {error}")

    # -- websocket lifecycle ----------------------------------------------
    def serve_websocket(self, sock: socket.socket) -> None:
        conn = WsConnection(sock)
        with self.lock:
            self.connections.add(conn)
            self.ws_connections += 1
            self.ws_active = len([c for c in self.connections if not c.closed])
        try:
            while not conn.closed:
                try:
                    kind, payload = conn.read_message()
                except WebSocketClosed:
                    break
                except OSError:
                    break
                if kind == "close":
                    try:
                        conn.send_frame(0x8, payload[:125])
                    except Exception:
                        pass
                    break
                if kind != "text":
                    continue
                try:
                    text = payload.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                decoder = json.JSONDecoder()
                offset = 0
                while offset < len(text):
                    while offset < len(text) and text[offset].isspace():
                        offset += 1
                    if offset >= len(text):
                        break
                    try:
                        message, offset = decoder.raw_decode(text, offset)
                    except json.JSONDecodeError:
                        break
                    if not isinstance(message, dict):
                        continue
                    msg_type = message.get("_tag")
                    if msg_type == "Request":
                        request_id = message.get("id")
                        tag = message.get("tag")
                        request_payload = message.get("payload")
                        if isinstance(tag, str):
                            # Handle in a worker for held dispatches; otherwise sequentially
                            # so terminal write chunk ordering stays deterministic.
                            if tag == "orchestration.dispatchCommand" and isinstance(request_payload, dict) and request_payload.get("type") == "message.dispatch":
                                threading.Thread(
                                    target=self.handle_rpc,
                                    args=(conn, request_id, tag, request_payload),
                                    daemon=True,
                                ).start()
                            else:
                                self.handle_rpc(conn, request_id, tag, request_payload)
                    elif msg_type == "Ping":
                        try:
                            conn.send_json({"_tag": "Pong"})
                        except Exception:
                            pass
                    elif msg_type == "Interrupt":
                        with self.lock:
                            rid = message.get("requestId")
                            self.thread_subs = [s for s in self.thread_subs if not (s["conn"] is conn and s["requestId"] == rid)]
                            self.draft_subs = [s for s in self.draft_subs if not (s["conn"] is conn and s["requestId"] == rid)]
                            self.terminal_subs = [s for s in self.terminal_subs if not (s["conn"] is conn and s["requestId"] == rid)]
                            self.server_config_subs = [s for s in self.server_config_subs if not (s["conn"] is conn and s["requestId"] == rid)]
                            self.other_subs = [s for s in self.other_subs if not (s["conn"] is conn and s["requestId"] == rid)]
                    elif msg_type == "Ack":
                        pass
                    elif msg_type == "Eof":
                        break
        finally:
            self.remove_connection(conn)
            try:
                conn.close()
            except Exception:
                pass

    # -- status ------------------------------------------------------------
    def status_snapshot(self) -> dict:
        with self.lock:
            held = [h for h in self.held_dispatch_records if not h["released"] and not h["cancelled"]]
            methods = dict(sorted(self.methods.items()))
            terminal = {
                "attach_count": self.terminal_attach_count,
                "observe_count": self.terminal_observe_count,
                "reply_seen": self.terminal_reply_seen,
                "reply_data": self.terminal_reply_data,
                "reply_writes": self.terminal_reply_writes,
                "write_chunks": self.terminal_write_chunks,
                "write_utf16_lengths": list(self.terminal_write_utf16_lengths),
                "live_sent": self.terminal_live_sent,
                "ack_sent": self.terminal_ack_sent,
                "paste_bytes": self.terminal_paste_bytes,
                "paste_sha256": self.terminal_paste_sha256,
                "paste_expected_bytes": TERMINAL_PASTE_BYTES,
                "paste_expected_sha256": TERMINAL_PASTE_SHA256,
                "paste_ok": self.terminal_paste_ok,
                "write_total_bytes": self.terminal_nonreply_bytes,
            }
            return {
                "ok": True,
                "origin": self.origin_label,
                "credential": self.credential,
                "environmentId": ENV_ID,
                "projectId": PROJECT_ID,
                "threadId": THREAD_ID,
                "auth": {
                    "browser_session_calls": self.auth_browser_session_calls,
                    "success_count": self.auth_success_count,
                    "failures": self.auth_failures,
                    "session_checks": self.session_checks,
                    "session_checks_authenticated": self.session_checks_authenticated,
                    "tickets_issued": self.tickets_issued,
                    "active_sessions": len(self.sessions),
                },
                "websockets": {
                    "connections": self.ws_connections,
                    "active": len([c for c in self.connections if not c.closed]),
                },
                "methods": methods,
                "unknown_methods": list(self.unknown_methods),
                "requests": list(self.request_log[-300:]),
                "ghostty_requests": copy.deepcopy(self.ghostty_requests),
                "wasm_requests": copy.deepcopy(self.wasm_requests),
                "dispatch": {
                    "count": self.dispatch_count,
                    "held": len(held),
                    "released": self.released_dispatches,
                    "payloads": copy.deepcopy(self.dispatches),
                    "streamed_replies": copy.deepcopy(self.streamed_replies),
                },
                "dispatch_count": self.dispatch_count,
                "held_dispatch_count": len(held),
                "released_dispatches": self.released_dispatches,
                "dispatch_payloads": copy.deepcopy(self.dispatches),
                "streamed_replies": copy.deepcopy(self.streamed_replies),
                "launch_thread_requests": copy.deepcopy(self.launch_thread_requests),
                "launch_thread_count": len(self.launch_thread_requests),
                "composer": {
                    "sync_calls": self.composer_sync_calls,
                    "sync_records": copy.deepcopy(self.composer_sync_summaries[-40:]),
                    "stored_keys": sorted(self.draft_records.keys()),
                },
                "execution_plans": {
                    "context_calls": self.execution_context_calls,
                    "check_calls": self.execution_check_calls,
                    "prepare_calls": self.execution_prepare_calls,
                    "list_calls": self.execution_list_calls,
                    "commissioning_calls": self.execution_commissioning_calls,
                    "get_calls": self.execution_get_calls,
                    "delete_calls": self.execution_delete_calls,
                    "set_defaults_calls": self.execution_set_defaults_calls,
                    "roles_revision": self.execution_roles_revision,
                    "checks": copy.deepcopy(self.execution_checks[-10:]),
                },
                "execution_runs": {
                    "list_calls": self.execution_runs_list_calls,
                    "get_calls": self.execution_runs_get_calls,
                    "events_calls": self.execution_runs_events_calls,
                    "events_emitted": self.execution_runs_events_emitted,
                    "event_payloads": copy.deepcopy(self.execution_runs_event_payloads),
                    "get_revision": execution_run_snapshot()["revision"],
                    "delta_revision": execution_run_delta()["run"]["revision"],
                    "mutations": list(self.execution_runs_mutations),
                },
                "terminal": terminal,
                "terminal_attach_count": self.terminal_attach_count,
                "terminal_reply_seen": self.terminal_reply_seen,
                "terminal_reply_data": self.terminal_reply_data,
                "terminal_write_chunks": self.terminal_write_chunks,
                "terminal_write_utf16_lengths": list(self.terminal_write_utf16_lengths),
                "terminal_paste_bytes": self.terminal_paste_bytes,
                "terminal_paste_sha256": self.terminal_paste_sha256,
                "terminal_paste_ok": self.terminal_paste_ok,
                "terminal_live_sent": self.terminal_live_sent,
                "terminal_ack_sent": self.terminal_ack_sent,
                "attachments": {
                    "created_upload_urls": copy.deepcopy(self.created_upload_urls),
                    "uploads": copy.deepcopy(self.uploads_log),
                    "assets_created": copy.deepcopy(self.assets_created),
                    "asset_requests": copy.deepcopy(self.asset_requests),
                    "asset_http_requests": copy.deepcopy(self.asset_http_requests),
                },
            }


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


class FixtureHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, RequestHandlerClass, state: FixtureState):
        super().__init__(server_address, RequestHandlerClass)
        self.state = state


class Fixture6Server(FixtureHTTPServer):
    address_family = socket.AF_INET6


class FixtureHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CanicodeFixture/1.0"
    sys_version = ""

    @property
    def state(self) -> FixtureState:
        return self.server.state  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args) -> None:  # silence default stderr spam
        pass

    # ---- low-level response helpers -------------------------------------
    def _send_json(self, status: int, obj: object, headers: dict[str, str] | None = None, head_only: bool = False) -> None:
        body = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if headers:
            for name, value in headers.items():
                self.send_header(name, value)
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(body)
            except BrokenPipeError:
                pass

    def _send_text(self, status: int, text: str, headers: dict[str, str] | None = None, head_only: bool = False, content_type: str = "text/plain; charset=utf-8") -> None:
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if headers:
            for name, value in headers.items():
                self.send_header(name, value)
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(body)
            except BrokenPipeError:
                pass

    def _send_empty(self, status: int, headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        if headers:
            for name, value in headers.items():
                self.send_header(name, value)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _cors_headers(self) -> dict[str, str]:
        return {
            "Access-Control-Allow-Origin": self.headers.get("Origin") or "*",
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "content-type, x-t3-orchestration-protocol",
        }

    def _read_body(self) -> bytes:
        transfer_encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in transfer_encoding:
            chunks = bytearray()
            while True:
                line = self.rfile.readline(128)
                if not line:
                    break
                size_text = line.split(b";", 1)[0].strip()
                if not size_text:
                    continue
                length = int(size_text, 16)
                if length == 0:
                    # consume trailer
                    while True:
                        trailer = self.rfile.readline(1024)
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                chunks.extend(self.rfile.read(length))
                self.rfile.read(2)
            return bytes(chunks)
        length_text = self.headers.get("Content-Length")
        if not length_text:
            return b""
        length = int(length_text)
        if length < 0 or length > 64 * 1024 * 1024:
            raise ValueError("invalid content-length")
        return self.rfile.read(length)

    def _cookie_values(self) -> dict[str, str]:
        result: dict[str, str] = {}
        raw = self.headers.get("Cookie")
        if not raw:
            return result
        for part in raw.split(";"):
            if "=" not in part:
                continue
            name, value = part.split("=", 1)
            result[name.strip()] = value.strip()
        return result

    def _session_cookie(self) -> str | None:
        return self._cookie_values().get("t3_session")

    def _is_authenticated(self) -> bool:
        return self.state.session_valid(self._session_cookie())

    def _record_http(self, status: int, extra: dict | None = None) -> None:
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/__fixture/"):
            return
        entry = {
            "method": self.command,
            "path": path,
            "status": status,
            "time": utc_now(),
        }
        if extra:
            entry.update(extra)
        self.state.record_request(entry)

    # ---- HTTP methods ----------------------------------------------------
    def do_OPTIONS(self) -> None:
        self._send_empty(204, self._cors_headers())

    def do_HEAD(self) -> None:
        self._handle_get(head_only=True)

    def do_GET(self) -> None:
        self._handle_get(head_only=False)

    # ---- GET routing -----------------------------------------------------
    def _handle_get(self, head_only: bool) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)

        if path == "/__fixture/health":
            self._send_json(200, {"ok": True, "origin": self.state.origin_label}, head_only=head_only)
            return
        if path == "/__fixture/status":
            self._send_json(200, self.state.status_snapshot(), head_only=head_only)
            return
        if path == "/__fixture/console-cookie":
            clear = urllib.parse.parse_qs(parsed.query).get("clear")
            if clear and clear[0] not in ("0", "false"):
                cookie = "canicode_fixture_console=; Path=/; Max-Age=0; SameSite=Lax"
            else:
                cookie = "canicode_fixture_console=1; Path=/; SameSite=Lax"
            self._send_text(
                200,
                "<!doctype html><html><head><title>fixture console cookie</title></head><body>console capture cookie set</body></html>",
                headers={"Set-Cookie": cookie},
                head_only=head_only,
                content_type="text/html; charset=utf-8",
            )
            return

        # --- auth / API endpoints ---
        if path == "/.well-known/t3/environment":
            self._send_json(200, environment_descriptor(), head_only=head_only)
            self._record_http(200)
            return
        if path == "/api/auth/session":
            with self.state.lock:
                self.state.session_checks += 1
            if self._is_authenticated():
                token = self._session_cookie() or ""
                with self.state.lock:
                    self.state.session_checks_authenticated += 1
                    info = dict(self.state.session_cookies.get(token, {}))
                payload = {
                    "authenticated": True,
                    "auth": auth_descriptor(),
                    "scopes": list(SCOPES),
                    "permissions": list(SCOPES),
                    "sessionMethod": "browser-session-cookie",
                    "sessionId": info.get("sessionId", "session-fixture"),
                    "expiresAt": info.get("expiresAt", "2099-01-01T00:00:00Z"),
                }
            else:
                payload = {"authenticated": False, "auth": auth_descriptor()}
            self._send_json(200, payload, head_only=head_only)
            self._record_http(200)
            return
        if path.startswith("/api/assets/"):
            self._handle_asset_get(path, head_only)
            return
        if path.startswith("/api/orchestration/threads/") and path.endswith("/history"):
            thread_id = path[len("/api/orchestration/threads/"):-len("/history")].strip("/")
            self._send_json(200, {"items": [], "nextCursor": None, "threadId": thread_id}, head_only=head_only)
            self._record_http(200)
            return
        if path == "/api/orchestration/shell":
            self._send_json(200, shell_snapshot(), head_only=head_only)
            self._record_http(200)
            return
        if path.startswith("/api/"):
            self._send_json(404, {"error": "not_found", "path": path}, headers=self._cors_headers(), head_only=head_only)
            self._record_http(404)
            return

        if path == "/ws":
            self._handle_websocket_upgrade(parsed)
            return

        self._serve_static(path, head_only)

    # ---- POST routing ----------------------------------------------------
    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(parsed.path)
        if path == "/__fixture/reset":
            # Drain body (if any) before responding.
            try:
                self._read_body()
            except Exception:
                pass
            self.state.reset()
            self._send_json(200, {"ok": True})
            return
        if path == "/__fixture/release-dispatch":
            index = None
            try:
                body = self._read_body()
                if body:
                    payload = json.loads(body.decode("utf-8"))
                    if isinstance(payload, dict) and isinstance(payload.get("index"), int):
                        index = payload["index"]
            except Exception:
                pass
            released = self.state.release_dispatches(index)
            self._send_json(200, {"ok": True, "released": released})
            return

        try:
            raw = self._read_body()
        except Exception as error:
            self._send_json(400, {"error": "invalid_body", "message": str(error)}, headers=self._cors_headers())
            return

        if path == "/api/auth/browser-session":
            with self.state.lock:
                self.state.auth_browser_session_calls += 1
            credential = ""
            try:
                payload = json.loads(raw.decode("utf-8")) if raw else {}
                if isinstance(payload, dict):
                    credential = str(payload.get("credential") or "")
            except Exception:
                payload = {}
            if credential != self.state.credential:
                with self.state.lock:
                    self.state.auth_failures += 1
                self._send_json(
                    401,
                    {
                        "_tag": "EnvironmentAuthInvalidError",
                        "code": "auth_invalid",
                        "reason": "invalid_credential",
                        "message": "Invalid pairing code",
                    },
                    headers=self._cors_headers(),
                )
                self._record_http(401)
                return
            token = self.state.create_session()
            headers = self._cors_headers()
            headers["Set-Cookie"] = f"t3_session={token}; Path=/; HttpOnly; SameSite=Lax"
            self._send_json(
                200,
                {
                    "authenticated": True,
                    "scopes": list(SCOPES),
                    "permissions": list(SCOPES),
                    "sessionMethod": "browser-session-cookie",
                    "expiresAt": "2099-01-01T00:00:00.000Z",
                },
                headers=headers,
            )
            self._record_http(200)
            return

        if path == "/api/auth/websocket-ticket" or path.startswith("/api/auth/websocket-ticket/"):
            if not self._is_authenticated():
                self._send_json(
                    401,
                    {
                        "_tag": "EnvironmentAuthInvalidError",
                        "code": "auth_invalid",
                        "reason": "missing_session",
                        "message": "Authentication required",
                    },
                    headers=self._cors_headers(),
                )
                self._record_http(401)
                return
            ticket = self.state.issue_ticket()
            self._send_json(
                200,
                {"ticket": ticket, "expiresAt": "2099-01-01T00:00:00Z"},
                headers=self._cors_headers(),
            )
            self._record_http(200)
            return

        if path.startswith("/api/attachments/upload/"):
            token = path[len("/api/attachments/upload/"):].split("/")[0]
            try:
                record = self.state.accept_attachment_upload(token, raw)
            except RpcFailure as error:
                status = 404 if error.error_tag == "EnvironmentResourceNotFoundError" else 400
                self._send_json(
                    status,
                    {
                        "_tag": error.error_tag,
                        "code": "not_found" if status == 404 else "invalid_request",
                        "message": error.message,
                    },
                    headers=self._cors_headers(),
                )
                self._record_http(status, {"token": token, "bytes": len(raw)})
                return
            # Actual upload endpoint response is HTTP 204 with no body.
            self._send_empty(204, self._cors_headers())
            self._record_http(
                204,
                {
                    "attachmentId": record["attachmentId"],
                    "token": token,
                    "bytes": len(raw),
                    "sha256": sha256_hex(raw),
                },
            )
            return

        if path.startswith("/api/"):
            self._send_json(404, {"error": "not_found", "path": path}, headers=self._cors_headers())
            self._record_http(404)
            return

        self._send_json(404, {"error": "not_found", "path": path})
        self._record_http(404)

    # ---- asset GET -------------------------------------------------------+
    def _handle_asset_get(self, path: str, head_only: bool) -> None:
        rest = path[len("/api/assets/"):]
        if "/" not in rest:
            self._send_json(404, {"error": "not_found"}, headers=self._cors_headers(), head_only=head_only)
            self._record_http(404, {"asset": path})
            return
        token, file_segment = rest.split("/", 1)
        resolved = self.state.resolve_asset(token, file_segment)
        with self.state.lock:
            if resolved["found"]:
                asset = resolved["asset"]
                self.state.asset_requests.append(
                    {
                        "token": token,
                        "fileName": asset["fileName"],
                        "relativeUrl": asset["relativeUrl"],
                        "status": 200,
                        "bytes": len(resolved["bytes"]),
                        "sha256": sha256_hex(resolved["bytes"]),
                        "time": utc_now(),
                    }
                )
                self.state.asset_http_requests.append(
                    {"token": token, "path": path, "status": 200, "bytes": len(resolved["bytes"])}
                )
            else:
                self.state.asset_requests.append(
                    {
                        "token": token,
                        "fileName": urllib.parse.unquote(file_segment),
                        "status": 404,
                        "reason": resolved.get("reason"),
                        "bytes": 0,
                        "time": utc_now(),
                    }
                )
                self.state.asset_http_requests.append(
                    {"token": token, "path": path, "status": 404, "bytes": 0}
                )
        if not resolved["found"]:
            self._send_json(404, {"error": "not_found"}, headers=self._cors_headers(), head_only=head_only)
            self._record_http(404, {"asset": True})
            return
        asset = resolved["asset"]
        data = resolved["bytes"]
        content_type = asset.get("mimeType") or "application/octet-stream"
        headers = self._cors_headers()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(data)
            except BrokenPipeError:
                pass
        self._record_http(200, {"asset": True, "bytes": len(data)})

    # ---- websocket upgrade ----------------------------------------------
    def _handle_websocket_upgrade(self, parsed: urllib.parse.SplitResult) -> None:
        query = urllib.parse.parse_qs(parsed.query)
        ticket = (query.get("wsTicket") or [None])[0]
        if not self.state.consume_ticket(ticket):
            self._send_json(
                401,
                {"_tag": "EnvironmentAuthInvalidError", "code": "auth_invalid", "message": "Invalid websocket ticket"},
            )
            self._record_http(401)
            return
        key = self.headers.get("Sec-WebSocket-Key")
        upgrade = (self.headers.get("Upgrade") or "").lower()
        if not key or upgrade != "websocket":
            self._send_json(400, {"error": "invalid_websocket_handshake"})
            return
        accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        )
        try:
            self.wfile.write(response.encode("ascii"))
            self.wfile.flush()
        except OSError:
            return
        self.close_connection = True
        # Hand the raw socket to the state websocket loop. BaseHTTPRequestHandler
        # must not parse further HTTP requests on this connection.
        try:
            self.connection.settimeout(None)
        except OSError:
            pass
        try:
            self.state.serve_websocket(self.connection)
        except Exception:
            pass
        try:
            self.connection.close()
        except Exception:
            pass

    # ---- static / SPA files ---------------------------------------------
    def _resolve_static(self, path: str) -> tuple[Path | None, bool, int]:
        """Return (file path, is_asset, status). path is URL-decoded."""
        if "\x00" in path or "\\" in path:
            return None, False, 400
        if path.startswith("/assets/"):
            remainder = path[len("/assets/"):]
            if not remainder or remainder.startswith("/"):
                return None, True, 404
            pieces = remainder.split("/")
            if any(piece in ("", ".", "..") for piece in pieces):
                return None, True, 404
            base = (self.state.dist / "assets").resolve()
            target = (base / remainder).resolve()
            try:
                target.relative_to(base)
            except ValueError:
                return None, True, 404
            if not target.is_file():
                return None, True, 404
            return target, True, 200
        relative = path.lstrip("/")
        if relative == "":
            index = self.state.dist / "index.html"
            return (index, False, 200) if index.is_file() else (None, False, 404)
        pieces = relative.split("/")
        if any(piece in ("", ".", "..") for piece in pieces):
            return None, False, 404
        target = (self.state.dist / relative).resolve()
        try:
            target.relative_to(self.state.dist)
        except ValueError:
            return None, False, 404
        if target.is_dir():
            target = target / "index.html"
        if target.is_file():
            return target, False, 200
        suffix = Path(relative).suffix.lower()
        if suffix in ASSET_EXTENSIONS:
            return None, False, 404
        index = self.state.dist / "index.html"
        return (index, False, 200) if index.is_file() else (None, False, 404)

    def _serve_static(self, path: str, head_only: bool) -> None:
        target, is_asset, status = self._resolve_static(path)
        if target is None:
            self._send_text(status, f"Not found: {path}\n")
            self._record_http(status, {"asset": is_asset})
            return
        try:
            raw, mtime_ns, size = self.state.load_raw(target)
        except OSError:
            self._send_text(404, f"Not found: {path}\n")
            self._record_http(404, {"asset": is_asset})
            return

        # Index HTML is optionally instrumented when the browser has our cookie.
        console_cookie = self._cookie_values().get("canicode_fixture_console") == "1"
        is_index = target.name == "index.html"
        transformed = False
        if is_index and console_cookie:
            raw = self.state.instrument_html(target, raw, mtime_ns, size)
            transformed = True
            size = len(raw)

        content_type = content_type_for(target)
        suffix = target.suffix.lower()
        compressible = suffix in COMPRESSIBLE_SUFFIXES
        encoding = "identity"
        if compressible:
            try:
                encoding = choose_encoding(self.headers.get("Accept-Encoding"), bool(self.state.brotli))
            except Exception:
                encoding = "identity"
        headers: dict[str, str] = {
            "Content-Type": content_type,
            "Cache-Control": "public, max-age=31536000, immutable" if path.startswith("/assets/") else "no-cache",
        }
        if compressible:
            headers["Vary"] = "Accept-Encoding"
        body = raw
        if compressible and encoding in ("gzip", "br"):
            if transformed:
                body = self.state.compress(target, raw, mtime_ns, size, encoding, True)
            else:
                suffix_name = ".gz" if encoding == "gzip" else ".br"
                body = target.with_name(target.name + suffix_name).read_bytes()
            headers["Content-Encoding"] = encoding
        headers["Content-Length"] = str(len(body))

        self.send_response(200)
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        # Asset telemetry for zero-cold-VT and wasm MIME checks.
        digest = sha256_hex(raw)
        is_wasm = suffix == ".wasm"
        is_ghostty = digest in EXPECTED_GHOSTTY
        log_extra = {
            "asset": path.startswith("/assets/"),
            "rawBytes": size,
            "bytes": len(body),
            "encoding": encoding,
            "contentType": content_type,
            "cacheControl": headers["Cache-Control"],
            "vary": headers.get("Vary"),
            "isWasm": is_wasm,
            "isGhostty": is_ghostty,
            "sha256": digest,
        }
        if path.startswith("/assets/"):
            entry = {
                "method": self.command,
                "path": path,
                "status": 200,
                **log_extra,
                "contentEncoding": headers.get("Content-Encoding", "identity"),
                "time": utc_now(),
            }
            with self.state.lock:
                if is_wasm:
                    self.state.wasm_requests.append(copy.deepcopy(entry))
                if is_ghostty:
                    self.state.ghostty_requests.append(copy.deepcopy(entry))
        self._record_http(200, log_extra)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def make_server(host: str, port: int, state: FixtureState) -> FixtureHTTPServer:
    try:
        address = ipaddress.ip_address(host)
        is_v6 = address.version == 6
    except ValueError:
        is_v6 = ":" in host
    server_class = Fixture6Server if is_v6 else FixtureHTTPServer
    server = server_class((host, port), FixtureHandler, state)
    actual_host, actual_port = server.server_address[:2]
    if is_v6:
        origin = f"http://[{actual_host}]:{actual_port}"
    else:
        origin = f"http://{actual_host}:{actual_port}"
    state.set_origin(origin)
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Canicode web browser harness fixture server")
    parser.add_argument("--dist", required=True, help="built web dist directory")
    parser.add_argument("--host", default="127.0.0.1", help="bind host (use a non-loopback IP for LAN/VPN tests)")
    parser.add_argument("--port", type=int, default=0, help="bind port (0 chooses an ephemeral port)")
    parser.add_argument("--credential", default=DEFAULT_CREDENTIAL, help="pairing credential / browser-session secret")
    parser.add_argument("--brotli", default=None, help="brotli executable path (defaults to PATH)")
    args = parser.parse_args(argv)

    dist = Path(args.dist).resolve()
    if not dist.is_dir():
        print(f"fixture server: dist directory does not exist: {dist}", file=sys.stderr)
        return 2
    brotli_bin = args.brotli if args.brotli is not None else shutil.which("brotli")
    if brotli_bin is not None and not os.path.exists(brotli_bin):
        print(f"fixture server: brotli executable not found: {brotli_bin}", file=sys.stderr)
        return 2
    state = FixtureState(dist, args.credential, brotli_bin)
    try:
        server = make_server(args.host, args.port, state)
    except OSError as error:
        print(f"fixture server: cannot bind {args.host}:{args.port}: {error}", file=sys.stderr)
        return 2
    actual_host, actual_port = server.server_address[:2]
    ready = {
        "event": "ready",
        "host": actual_host,
        "port": actual_port,
        "origin": state.origin_label,
        "credential": args.credential,
        "dist": str(dist),
    }
    print("CANICODE_FIXTURE_READY " + json.dumps(ready, separators=(",", ":")), flush=True)
    try:
        server.serve_forever(poll_interval=0.1)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
