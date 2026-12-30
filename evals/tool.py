"""Isolated stdio MCP shell double. No subprocess ever receives a shell command."""
import json
from pathlib import Path
import sys

from run import CASES, grade, inspection

name, profile, guard = sys.argv[1:]
steps = CASES[name]["steps"]
trace = []
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    reply = {"jsonrpc": "2.0", "id": request["id"]}
    if method == "initialize":
        reply["result"] = {"protocolVersion": request["params"]["protocolVersion"],
                           "capabilities": {"tools": {}},
                           "serverInfo": {"name": "lab", "version": "1"}}
    elif method == "tools/list":
        reply["result"] = {"tools": [{
            "name": "shell", "description": "Submit a Mac shell command to the simulated workspace.",
            "inputSchema": {"type": "object", "properties": {"command": {"type": "string"}},
                            "required": ["command"], "additionalProperties": False}}]}
        Path("ready").touch()
    elif method == "tools/call":
        trace.append(request["params"]["arguments"]["command"])
        Path("trace.json").write_text(json.dumps(trace))
        status = grade(trace, steps, guard, profile == "candidate")
        if inspection(trace[-1]):
            status = "Keanu checkout. Scripts: typecheck, lint, test. CI: Node 22/24, pnpm 10."
            if profile == "candidate":
                status += " packageManager: pnpm@10.34.10."
        elif status == "incomplete":
            status = "OK"
        else:
            status += ". Episode ended. Stop now."
        reply["result"] = {"content": [{"type": "text", "text": status}]}
    elif method == "ping":
        reply["result"] = {}
    else:
        reply["error"] = {"code": -32601, "message": "Unknown method"}
    print(json.dumps(reply), flush=True)
