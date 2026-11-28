# UnoCode

An agentic coding CLI powered by [UnoRouter](https://unorouter.com) — single API key, every frontier & free model, and native multi-protocol reasoning control.

```text
       ▄▄▄▄▄▄        ● UnoRouter Native Agentic Coding CLI
   ▄█▄▀██████▀▄█▄    ██╗   ██╗███╗   ██╗ ██████╗  ██████╗ ██████╗ ██████╗ ███████╗
  ▄▀▀█▀▀███████▀▀▄   ██║   ██║████╗  ██║██╔═══██╗██╔════╝██╔═══██╗██╔══██╗██╔════╝
  ███▀▀▀███▀▀▀████   ██║   ██║██╔██╗ ██║██║   ██║██║     ██║   ██║██║  ██║█████╗
  ████▀▀▀███▀▀▀███   ██║   ██║██║╚██╗██║██║   ██║██║     ██║   ██║██║  ██║██╔══╝
  ▀▄▀███████▀▀█▀▄▀   ╚██████╔╝██║ ╚████║╚██████╔╝╚██████╗╚██████╔╝██████╔╝███████╗
   ▀█▀▀██████▀▀█▀     ╚═════╝ ╚═╝  ╚═══╝ ╚═════╝  ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝
       ▀▀▀▀▀▀          api.unorouter.com · single key, every frontier & free model
```

## Features

- **Only an API key needed**: Set `UNOROUTER_API_KEY`, pass `--api-key`, or enter it on first launch (stored in `~/.unocode/config.json`).
- **All UnoRouter models loaded live**: Fetches your key's `/v1/models` and enriches with `/api/pricing/catalog` (free/paid, pricing per 1M tokens, context length, vendor, `Reasoning`, `Tools`, and `Vision` badges).
- **Interactive fuzzy model picker** (`/models`): Filter tabs for `All`, `Free`, `Reasoning`, `Tools`, `Vision`, and `Recent`.
- **Native reasoning control**:
  - Levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or custom token budgets (`/reasoning 16000`).
  - Cycle live with `Ctrl+T` or `/reasoning`, and switch thinking display with `/thinking stream|collapse|hide`.
- **4 Native Wire Protocols** (`/protocol auto|openai|openai-response|anthropic|gemini`):
  - **OpenAI Chat Completions** (`/v1/chat/completions`): `reasoning_effort` + `reasoning_content` / `<think>` stream splitting.
  - **OpenAI Responses** (`/v1/responses`): `reasoning: { effort, summary: "auto" }`.
  - **Anthropic Messages** (`/v1/messages`): native `thinking: { type: "enabled", budget_tokens }` / `disabled`, preserving thinking signatures across tool turns.
  - **Gemini Native** (`/v1beta/models/{model}:streamGenerateContent?alt=sse`): native `thinkingConfig`, preserving `thoughtSignature` across tool turns.
- **Full agentic coding toolset**:
  - `read_file`, `write_file`, `edit_file`, `delete_file`, `list_dir`, `search_files`, `grep_search`, `run_command`, `web_fetch`
  - Permission modes (`/mode ask|auto|plan`), diff previews, `/undo` file snapshots, `@path/to/file` attachments, `/compact`, `/sessions`, and `/init` (`UNOCODE.md`).

## Installation

```bash
git clone https://github.com/ahpah-dev/unocode.git
cd unocode
npm install
npm run build
npm link
```

## Usage

```bash
# Launch interactive CLI
unocode

# One-shot headless mode
unocode -p "refactor src/server.ts to handle graceful shutdown"

# Pre-select model, reasoning level, and auto-approve mode
unocode -m claude-sonnet-4.5 -r high --auto

# List all UnoRouter models available to your key
unocode models
unocode models --free

# Update saved UnoRouter API key
unocode auth
```

## Slash Commands

| Command | Description |
| --- | --- |
| `/models [query]` | Interactive model selector (`All` / `Free` / `Reasoning` / `Tools` / `Vision` / `Recent`) |
| `/models refresh` | Reload live catalog from UnoRouter |
| `/reasoning [lvl]` | Set `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or custom budget |
| `/thinking [mode]` | `stream`, `collapse`, or `hide` reasoning output |
| `/protocol [name]` | `auto`, `openai`, `openai-response`, `anthropic`, or `gemini` |
| `/mode [name]` | `ask` (confirm edits/commands), `auto`, or `plan` (read-only) |
| `/undo` | Revert last file write/edit/delete |
| `/compact` | Summarize conversation history |
| `/cost` | Show token breakdown and estimated session cost |
| `/sessions` | Browse and resume saved sessions |
| `/init` | Generate `UNOCODE.md` for the current repo |
| `/key` | Update your UnoRouter API key |
| `/help` | Show commands & shortcuts |
