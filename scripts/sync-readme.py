#!/usr/bin/env python3
"""Keeps README.md and the Claude Code command in sync with prompts/audit.md.

Edit prompts/audit.md, then run:  python scripts/sync-readme.py
"""
import pathlib
import re
import sys

COMMAND_NAME = "business-logic-audit"
DESCRIPTION = "Audit this repo for business-logic bugs: price tampering, coupon abuse, race conditions, workflow bypass and fake payments (report only)"

root = pathlib.Path(__file__).resolve().parent.parent
prompt = (root / "prompts" / "audit.md").read_text(encoding="utf-8").strip()
if "```" in prompt:
    sys.exit("prompts/audit.md must not contain triple backticks (it is embedded in a code fence).")

# 1. README: replace everything between the markers
START, END = "<!-- PROMPT:START -->", "<!-- PROMPT:END -->"
readme = root / "README.md"
text = readme.read_text(encoding="utf-8")
if START not in text or END not in text:
    sys.exit("README.md is missing the PROMPT:START / PROMPT:END markers.")
block = f"{START}\n````text\n{prompt}\n````\n{END}"
text = re.sub(re.escape(START) + ".*?" + re.escape(END), lambda m: block, text, flags=re.S)
readme.write_text(text, encoding="utf-8", newline="\n")

# 2. Claude Code slash command
command = root / "integrations" / "claude-code" / f"{COMMAND_NAME}.md"
command.parent.mkdir(parents=True, exist_ok=True)
command.write_text(f"---\ndescription: {DESCRIPTION}\n---\n\n{prompt}\n", encoding="utf-8", newline="\n")

print("README.md and", command.relative_to(root), "are up to date.")
