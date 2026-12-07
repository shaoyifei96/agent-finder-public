#!/bin/bash
# Claude Code status line for Agent Finder.
# Claude Code pipes session info (JSON) in on stdin. This saves the plan-usage part
# (rate_limits: 5-hour and weekly) to ~/.agent-finder/usage.json for Agent Finder,
# and prints a short status line: model · 5h used% · week used%.
exec /usr/bin/python3 -I -c '
import json, os, sys, time
try:
    d = json.load(sys.stdin)
except Exception:
    print(""); sys.exit(0)
state = os.path.expanduser("~/.agent-finder")
rl = d.get("rate_limits") or {}
if rl.get("five_hour") or rl.get("seven_day"):
    os.makedirs(state, exist_ok=True)
    tmp = os.path.join(state, "usage.json.tmp")
    with open(tmp, "w") as f:
        json.dump({"at": int(time.time() * 1000), "rate_limits": rl}, f)
    os.replace(tmp, os.path.join(state, "usage.json"))
parts = [((d.get("model") or {}).get("display_name") or "")]
for key, label in (("five_hour", "5h"), ("seven_day", "周")):
    w = rl.get(key) or {}
    if "used_percentage" in w:
        parts.append(label + " " + str(round(w["used_percentage"])) + "%")
print(" · ".join(p for p in parts if p))
'
