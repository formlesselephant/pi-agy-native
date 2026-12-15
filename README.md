# pi-agy-native

Native Antigravity (`agy acp`) TUI bridge extension for [Pi Coding Agent](https://github.com/earendil-works/pi-mono).

Bridges standard `agy acp` directly into Pi's terminal UI while keeping AGY's official prompts, rules, plugins, and built-in tools intact—rendering streaming thinking, tool calls, Markdown replies, permissions, elicitation prompts, local image attachments, and dual-window quota status inside one Pi terminal.

## Features

- **Native `agy acp` Bridge**: Streams thoughts, tool calls, and Markdown output directly inside Pi.
- **Model Directory & Effort Control**: Syncs available `agy/*` models via `agy models` / ACP directory with independent thinking depth control.
- **Permission & Elicitation Prompts**: Surfaces ACP permission requests and `rpiv-ask-user-question` style questionnaires directly in Pi's UI.
- **Quota Monitoring**: Tracks dual-window AGY quota (`5h` / `7d`) in the footer and `/agy quota` view.
- **Visor UI API v1 Producer**: Emits live structured tool/turn snapshots over `pi-agy-native:ui-discover:v1` / `pi-agy-native:ui-ready:v1` for compatible UI consumers such as `pi-visor`, with fallback to standalone rendering.
- **AGY Session Resume**: Filters and resumes AGY sessions via `/agy resume`.

## Install

```bash
pi install git:github.com/formlesselephant/pi-agy-native
```

Requires Node.js >= 22.19.0 and the `agy` CLI installed and authenticated on your machine.

## Commands

- `/agy on` — Enable AGY mode
- `/agy off` — Disable AGY mode and restore your Pi model
- `/agy model [id] [effort]` — Pick or switch `agy/*` model & thinking depth (`Shift+Tab` also cycles effort)
- `/agy mode [name]` — Set AGY mode (`default | accept-edits | auto | plan`)
- `/agy permission [policy]` — Set CLI `toolPermission` (`always-proceed | request-review | strict | proceed-in-sandbox`)
- `/agy quota [remaining|used]` — Refresh quota details or switch status bar mode
- `/agy status` — Show connection, model, mode, permissions, and session ID
- `/agy new` — Reset backend ACP conversation for the next prompt
- `/agy resume [last|all|query]` — Resume an AGY-only session
- `/agy stop` — Cancel the currently running AGY turn
- `/agy reset` — Restart the background `agy acp` process
- `/agy help` — Show command help

## Development

```bash
npm install
npm run check
npm test
```

## License

MIT
