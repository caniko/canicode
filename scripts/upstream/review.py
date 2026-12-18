import argparse
import json
import subprocess
from datetime import UTC, date, datetime


def review(today, routine, paperclip):
    elapsed = (today - date(2026, 12, 14)).days
    if elapsed < 0 or elapsed % 3:
        return

    def run(*args):
        return json.loads(subprocess.check_output([paperclip, *args, "--json"]))

    state = run("routine", "get", routine)
    project = state["project"]
    policy = project["executionWorkspacePolicy"]
    if not (state["title"] == "Canicode upstream review" and project["name"] == "canicode"
            and state["assignee"]["name"] == "Engineering lead" and policy["enabled"] is True
            and policy["defaultMode"] == "isolated_workspace"
            and all(t["kind"] != "schedule" or t["enabled"] is False for t in state["triggers"])):
        raise SystemExit("Unexpected Canicode review policy")
    if state["status"] != "active" or project.get("pausedAt") or project.get("archivedAt"):
        return
    if run("instance", "settings:experimental")["enableIsolatedWorkspaces"] is not True:
        raise SystemExit("Paperclip isolated workspaces are disabled")
    payload = {"source": "api", "idempotencyKey": f"canicode-upstream:{today}"}
    result = run("routine", "run", routine, "--payload-json", json.dumps(payload))
    if result["status"] not in ("issue_created", "skipped", "completed"):
        raise SystemExit("Paperclip rejected the review run")
    print(json.dumps({key: result.get(key) for key in ("id", "status", "linkedIssueId")}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Trigger Canicode's three-day Paperclip review")
    parser.add_argument("--routine", required=True)
    parser.add_argument("--paperclip", default="paperclip")
    args = parser.parse_args()
    review(datetime.now(UTC).date(), args.routine, args.paperclip)
