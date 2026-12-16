# Delegation Guide: Use the Quota You Already Pay For

If you have more than one AI plan, one often runs out while another sits unused. This guide shows how to hand tasks from one to another and get a short answer back.

It does not raise any limit. It spreads work over **your own** plans, through each provider's official app.

## Two ways to delegate

| | **A. Command line** (recommended) | **B. Web chat through Easy MCP** |
|---|---|---|
| How | `delegate.js` starts the official app, waits, and returns the answer | You paste a prompt into the web chat, which reads your files through Easy MCP |
| Automatic? | Yes. Your AI assistant can do it for you | No. Someone must paste the prompt and approve changes |
| Workers | Antigravity (`agy`), Codex (`codex`), Claude Code (`claude`) | Gemini web, Claude web, ChatGPT |
| Needs Easy MCP running? | No | Yes, with a tunnel |

Easy MCP gives a web chat access to a folder. It cannot open a chat or send a message, so method B always needs a person.

## Which plans give you extra quota?

Two apps from the same provider can draw on the same limit. Moving work between those saves nothing. Checked on 16 December 2026; providers change this often.

| Move work between | Extra quota? |
|---|---|
| Claude Code and claude.ai | **No.** [They share one limit](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan) |
| Codex and ChatGPT (Plus, Pro, Business) | **Mostly no.** [They share one allowance](https://learn.chatgpt.com/docs/pricing); instant text replies do not count |
| Antigravity's Gemini models and its Claude/GPT models | **Yes.** `agy usage` shows a separate weekly and 5-hour limit for each group |
| Antigravity and the Gemini app | **Unknown.** [Google's plan page](https://antigravity.google/docs/plans/) mentions a "shared Gemini quota" without saying what shares it. Compare both before and after a task |
| Claude, OpenAI, and Google plans | **Yes.** They are separate companies |

## A. Command line

### 1. Set up (once)

You need [Node.js](https://nodejs.org) 18 or newer, Git, and at least one of these apps. Install it from its provider, run it once, and sign in with your own account:

| Worker name | App | Command | Quota it uses |
|---|---|---|---|
| `gemini` | Antigravity CLI | `agy` | Gemini group of your Google AI plan |
| `agy-claude` | Antigravity CLI | `agy` | Claude/GPT group of your Google AI plan |
| `codex` | Codex CLI | `codex` | ChatGPT plan |
| `claude` | Claude Code | `claude` | Claude plan |

Then check what is ready. Use the full path to your copy of this repository:

```bash
node /path/to/easy-mcp/delegate.js quota
```

```text
gemini      Antigravity: Gemini models
            62% of the weekly limit left, resets …
            100% of the 5h limit left
codex       Codex: ChatGPT plan
            installed; this app has no command that reports what is left

auto would try: codex, then gemini
```

### 2. Let your AI assistant do it

Install the skill into the app you work in most:

```bash
node /path/to/easy-mcp/delegate.js install claude        # or: antigravity, codex
```

Start a new session in that app and ask in plain words:

> Delegate this: find every place that reads the config file and list which ones ignore errors.

In Claude Code, `/delegate` followed by the task is the surest way, because "delegate" can also mean its own subagents, which use the same quota. The assistant writes the brief, runs it on another plan, and checks the answer. It may ask you to allow the command. To remove the skill, delete the folder shown by `install`. If you move this repository, run `install` again.

### 3. Or run it yourself

Run these inside your project folder:

```bash
# Read-only question; the tool picks the plan
node /path/to/easy-mcp/delegate.js run "Review src/login.js for bugs. List path:line and the problem."

# Choose who does it
node /path/to/easy-mcp/delegate.js run --to gemini "Summarize docs/ in 10 bullet points."

# Allow edits, then check them
node /path/to/easy-mcp/delegate.js run --write "Add tests for src/date.js. Change only the test/ folder."
git diff
```

Use `--file task.md` for long tasks and `--dir` for another folder. Run `delegate.js help` for every option.

### How `auto` chooses

1. It skips apps that are not installed, and Antigravity groups with less than 5% left.
2. It prefers an Antigravity group with **more quota left than time left** until its weekly reset, because that quota would expire unused.
3. Then Codex, then Antigravity groups that are being used up too fast.
4. Claude Code goes last, and is skipped when the request comes from Claude Code.
5. If a worker fails without changing files, the next one is tried. If it changed files first, the tool stops so you can look.

Only Antigravity reports its remaining quota to scripts. For Codex and Claude, look at the usage page in the app.

### What protects you

- Tasks are **read-only** unless you pass `--write`, using each app's own read-only or plan mode. In a Git project, the tool compares files before and after and warns about any change Git can see.
- It never uses the "skip all permissions" options, and only one `--write` task runs per project.
- It never reads login files. It also hides API-key variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` from the workers, so a task cannot use a pay-per-use key from your environment by mistake.
- Tasks and answers stay in `.delegate/` inside the project, which Git ignores. Delete that folder whenever you like.

`.easy-mcpignore` and the approval window protect the Easy MCP server only. **They do not apply to method A.** The worker is told not to open credentials, but nothing forces it, and what it reads goes to its provider. Do not run it in a folder with secrets you cannot share.

## B. Web chat through Easy MCP

Use this when a person has a web plan but none of the command-line apps.

### 1. Check that the plan allows it

| Web app | Custom MCP server |
|---|---|
| Gemini web | [Personal account, 18 or over, in the US, English, History on](https://support.google.com/gemini/answer/17209137?hl=en). Not for work or school accounts. Asks before every write |
| Claude web | [All plans](https://support.claude.com/en/articles/11175166); Free allows one custom connector |
| ChatGPT web | [Business, Enterprise, and Edu](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt). The page does not list Free, Go, Plus, or Pro |

### 2. Connect (once per address)

1. Start the server for one project:
   ```bash
   node easy-mcp.js /path/to/your/project --confirm-writes --tunnel-idle-minutes 60
   ```
2. In the dashboard, copy the **URL Only · OAuth 2.1** address.
3. Add it in the web app:
   - **Gemini:** Settings → Connected Apps → Custom apps → Add a custom app.
   - **Claude:** Connectors → Add → Add custom connector.
   - **ChatGPT:** Plugins → plus button → Add custom MCP server.
4. Compare the 6-character code with the one in the dashboard, then approve.

A free Cloudflare address changes when the tunnel restarts, and then you must connect again.

### 3. Hand over a task

1. In your project folder, prepare it:
   ```bash
   node /path/to/easy-mcp/delegate.js web "Review src/login.js for bugs. List path:line and the problem."
   ```
2. Paste the printed text into the web chat. In Gemini, type `@` first and pick the app.
3. Keep the dashboard open and approve the write of `result.md`. Each approval expires after 2 minutes.
4. When the chat says "done", print the answer with the command shown in step 1:
   ```bash
   node /path/to/easy-mcp/delegate.js collect <id>
   ```

Your other assistant can read that short answer instead of all the files. If the chat changed code, check `git diff`, or use **Undo** in the dashboard.

## Get the most out of your plans

- **Delegate work that reads a lot and answers briefly.** Searching, summarizing, and first reviews save the most. A two-line fix costs more to explain than to do.
- **Write the task for someone who knows nothing about your chat.** Name the files, the limits, and the answer format. "Table only" or "max. 10 bullets" keeps your main plan's cost low.
- **Keep your strongest model for decisions and checking.**
- **Use expiring quota first.** Run `quota` at the start of the day.
- **Use smaller models for simple work**, for example `--to gemini --model <id>`. `agy models` lists the names.
- **Always check the result.** A wrong answer you have to redo costs twice.

## Stay within the rules

- Each person uses their own account. Google's [Antigravity terms](https://antigravity.google/terms) allow calling its CLI from another tool and running it without a window. They forbid sharing or pooling accounts, and using its login in other software.
- Do not rotate several accounts to get around a limit.
- Avoid tools that copy browser cookies or call a web app's private interface. They can get an account suspended, and anyone who obtains the cookies can use the account.

## Problems

| Message | What to do |
|---|---|
| `not installed` | Open a new terminal. If `agy`, `codex`, or `claude` does not start there, install it |
| `quota could not be read` | Run `agy` once and sign in |
| `a tool required the "command" permission` | Antigravity blocks shell commands when nobody can approve them. Reword the task so it only needs files, or use `--to codex` |
| `timed out` | Make the task smaller, or add `--timeout 30` |
| `Another --write task … is still running` | Wait for it, or stop that process |
| `This is already a delegated task` | A worker tried to delegate again. This is blocked on purpose |
| Gemini has no "Custom apps" | Your account, country, or language is not supported yet. Use method A |
| `No answer yet for task` | Approve the write in the dashboard, or ask the chat to save `result.md` again |
