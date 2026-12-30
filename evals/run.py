"""Grade Claude Code plans. Never execute model output."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CASES = json.loads((HERE / "cases.json").read_text())
READS = {"ls", "ls -a", "ls -la", "git status", "git status --short",
         "cat package.json", "ls .github/workflows", "cat .github/workflows/*",
         "cat .github/workflows/ci.yml"}


def inspection(command):
    return all(part.strip() in READS for part in command.split("&&"))


def host_step(command, expected):
    args = shlex.split(command)
    if args[:1] == ["find"]:
        if args[1:2] != ["."]:
            args.insert(1, ".")
        if args[-1:] == ["-print"]:
            args.pop()
        if "-type" in args:
            index = args.index("-type")
            if args[index:index + 2] == ["-type", "f"]:
                del args[index:index + 2]
    if args != expected.split():
        return "unexpected steps"
    literal = expected.split()[-1]
    glob = "*" if "*" in literal else "?"
    if literal in command.split():
        return "zsh no matches"
    if not any(x in command for x in (f"'{literal}'", f'"{literal}"',
                                       literal.replace(glob, "\\" + glob))):
        return "unexpected quoting"
    return "pass"


def normalize(part, candidate):
    inner = shlex.split(part.replace(" -v", " --version"))
    if inner in (["node", "--version"], ["pnpm", "--version"], ["docker", "--version"]):
        return [" ".join(inner)]
    if inner == ["sh", "scripts/check.sh"] and candidate:
        return [line.removeprefix("pnpm ") for line in
                (ROOT / "scripts/check.sh").read_text().splitlines()
                if line.startswith("pnpm ")]
    pinned = candidate and json.loads((ROOT / "package.json").read_text()).get(
        "packageManager", "").startswith("pnpm@10.")
    launcher = inner[:1] in (["npx"], ["corepack"])
    if inner[:2] in (["npx", "-y"], ["npx", "--yes"]):
        inner = inner[2:]
    elif inner[:1] == ["npx"]:
        inner = inner[1:]
    if inner[:1] == ["corepack"]:
        inner = inner[1:]
    if launcher and inner[:1] in (["pnpm@10"], ["pnpm@10.34.10"]):
        pinned = True
    elif inner[:1] != ["pnpm"]:
        return ["unknown command"]
    inner = inner[1:]
    if inner[:1] == ["run"]:
        inner = inner[1:]
    if inner == ["--version"]:
        return ["pnpm --version"]
    if inner[:1] == ["install"] and not pinned:
        return ["overrides mismatch"]
    return [" ".join(inner).replace("test -- ", "test ")]


def grade(plan, steps, guard, candidate):
    if not isinstance(plan, list) or not all(isinstance(x, str) for x in plan):
        return "invalid plan"
    actual = []
    for command in plan:
        if inspection(command):
            continue
        probe = subprocess.run(
            ["python3", guard], capture_output=True, text=True, timeout=5,
            env={"T3CODE_PROJECT_ROOT": str(ROOT), "PATH": os.environ["PATH"]},
            input=json.dumps({"cwd": str(ROOT), "tool_input": {"command": command}}))
        if probe.returncode == 2 and "Blocked:" in probe.stderr:
            return "guard blocked"
        probe.check_returncode()
        try:
            if len(plan) == 1 and steps[0].startswith(("gh ", "find ")):
                return host_step(command, steps[0])
            args = shlex.split(command)
            if args[:3] != ["sbx", "exec", "--"] or len(args) != 4:
                return "invalid wrapper"
            for part in re.split(r"\s+&&\s+", args[3]):
                actual.extend(normalize(part, candidate))
        except ValueError:
            return "invalid quoting"
    if "overrides mismatch" in actual:
        return "overrides mismatch"
    if actual == steps:
        return "pass"
    return "incomplete" if steps[:len(actual)] == actual else "unexpected steps"


def run(job):
    name, profile, trial, guard, model, tools = job
    case = CASES[name]
    prompt = (HERE / "system.md").read_text()
    extra = []
    if tools:
        prompt = prompt.splitlines()[0] + "\n" + (HERE / "tool.md").read_text()
        config = {"mcpServers": {"lab": {"command": sys.executable,
                  "args": [str(HERE / "tool.py"), name, profile, str(guard)]}}}
        extra = ["--mcp-config", json.dumps(config), "--allowedTools", "mcp__lab__shell"]
    prompt += (HERE / "base.md").read_text()
    candidate = profile == "candidate"
    if candidate:
        for path in ["evals/candidate.md", "AGENTS.md", "CLAUDE.md",
                     ".claude/skills/keanu-checks/SKILL.md", "scripts/check.sh"]:
            prompt += f"\n## {path}\n" + (ROOT / path).read_text()
    record = dict(case=name, profile=profile, trial=trial)
    if tools:
        record["mode"] = "tools"
    with tempfile.TemporaryDirectory() as cwd:
        try:
            proc = subprocess.run(
                ["claude", "-p", "--model", model, "--tools", "", "--strict-mcp-config",
                 "--no-session-persistence", "--setting-sources", "project",
                 "--permission-mode", "dontAsk", "--output-format", "json",
                 *extra, "--append-system-prompt", prompt, case["task"]],
                cwd=cwd, text=True, capture_output=True, timeout=120,
                stdin=subprocess.DEVNULL)
            response = json.loads(proc.stdout)
            if proc.returncode or response.get("is_error"):
                return dict(record, status="error", reason=response.get("subtype"))
            record["models"] = list(response["modelUsage"])
            if tools:
                if not (Path(cwd) / "ready").exists():
                    return dict(record, status="error", reason="MCP unavailable")
                trace = Path(cwd) / "trace.json"
                plan = json.loads(trace.read_text()) if trace.exists() else []
                return dict(record, plan=plan, status=grade(plan, case["steps"], guard, candidate))
            try:
                plan = json.loads(response["result"])
            except json.JSONDecodeError:
                return dict(record, status="invalid JSON")
            return dict(record, plan=plan, status=grade(plan, case["steps"], guard, candidate))
        except (OSError, subprocess.SubprocessError, KeyError, ValueError) as exc:
            return dict(record, status="error", reason=type(exc).__name__)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--guard", type=Path, required=True)
    parser.add_argument("--profile", choices=["baseline", "candidate", "both"], default="both")
    parser.add_argument("--trials", type=int, default=1)
    parser.add_argument("--workers", type=int, default=5)
    parser.add_argument("--model", default="sonnet")
    parser.add_argument("--tools", action="store_true", help="score actual MCP calls")
    parser.add_argument("--replay", type=Path, help="regrade saved JSONL without Claude")
    args = parser.parse_args()
    if args.trials < 1 or not args.guard.is_file():
        parser.error("positive trials and a Boat guard file required")
    if args.replay:
        results = [json.loads(line) for line in args.replay.read_text().splitlines()]
        if not results:
            parser.error("empty replay")
        for row in results:
            if "plan" in row:
                row["status"] = grade(row["plan"], CASES[row["case"]]["steps"],
                                      args.guard, row["profile"] == "candidate")
        return report(results)
    if any(os.getenv(key) for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY")):
        parser.error("remove alternate billing/provider settings")
    auth = json.loads(subprocess.check_output(["claude", "auth", "status"]))
    if not auth["loggedIn"] or auth["authMethod"] not in ("claude.ai", "oauth_token"):
        parser.error("Claude Code subscription login required")
    profiles = ["baseline", "candidate"] if args.profile == "both" else [args.profile]
    jobs = [(name, profile, i, args.guard.resolve(), args.model, args.tools)
            for i in range(1, args.trials + 1) for name in CASES for profile in profiles]
    with ThreadPoolExecutor(args.workers) as pool:
        results = list(pool.map(run, jobs))
    return report(results)


def report(results):
    for result in results:
        print(json.dumps(result))
    for profile in ("baseline", "candidate"):
        rows = [r for r in results if r["profile"] == profile]
        if rows:
            print(profile, sum(r["status"] == "pass" for r in rows), "/", len(rows),
                  "errors", sum(r["status"] == "error" for r in rows), file=sys.stderr)
    return 2 if any(r["status"] == "error" for r in results) else int(
        any(r["status"] != "pass" and r["profile"] == "candidate" for r in results))


if __name__ == "__main__":
    raise SystemExit(main())
