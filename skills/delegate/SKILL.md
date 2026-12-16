---
name: delegate
description: Hand a task to ANOTHER AI subscription on this computer (Gemini or Claude through Antigravity, Codex, Claude Code) to save this app's quota. Use whenever the user says "delegate", "offload", "save quota", or "use Gemini/Codex/another plan for this". Built-in subagents do not replace it, because they spend this app's own quota.
---

# Delegate a task

Use the command below, not a built-in subagent: a subagent spends the same quota as you do.

The worker runs in its own context. Only its short answer returns here, so you save the tokens that reading and searching would cost.

## Decide

Delegate work that reads a lot and returns little: searching a codebase, summarizing long files or logs, a first review, drafting tests or docs, a well-described edit.

Do it yourself when the task takes one or two file reads, depends on this conversation, or is a decision about security or design. Never delegate secrets, deployments, payments, messages, or deletions. The task text and the files the worker opens go to that worker's provider, so ask first if the user has said the project is confidential.

## Run

1. Write a brief that makes sense without this conversation: the goal, the exact files or folders, the limits, what "done" means, and the answer format you want.
2. Run it from the project folder. Send the brief on standard input, so quotes need no escaping:

   ```bash
   {{DELEGATE}} run --not {{NOT}} --file - <<'TASK'
   Find every caller of parseConfig under src/. For each one: path:line, and whether it handles a thrown error. Table only.
   TASK
   ```

   In PowerShell, pipe a here-string: `@' … '@ | {{DELEGATE}} run --not {{NOT}} --file -`

   - Add `--write` only when the user wants files changed. Run one `--write` task at a time, and do not edit files yourself meanwhile.
   - Use `--to gemini`, `--to agy-claude`, `--to codex`, or `--to claude` when the user names one.
   - Allow up to 15 minutes; use a background command if your shell stops earlier.
   - If this app sandboxes commands, the worker needs network access and its own login. Request permission for it.

## Check

The answer is a claim, not a fact. Open the lines it cites for anything you will rely on. After `--write`, read `git diff` and run the tests yourself. Then tell the user which worker did the task and what you verified.

If it fails, report the reason. Do not retry the same brief more than once, and never add flags that skip permission checks.

## Other commands

- `{{DELEGATE}} quota` shows what is left and which worker would go first.
- `{{DELEGATE}} web "task"` prepares a task for a web chat connected through Easy MCP. Give the printed text to the user to paste; you cannot send it. Afterwards run `collect <id>`.
