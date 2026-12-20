# Agent logs viewer

A local web app for reading past sessions from Claude Code, Codex and
Antigravity (agy). Every prompt in a session is listed in an index beside the
transcript, so an earlier response is one click away however long the session
has grown.

## Run it

```sh
bunx agent-logs-viewer
```

This starts the viewer and opens it in your browser, from any directory. It
needs a one-time setup in this checkout:

```sh
bun link
```

`bun link` puts an `agent-logs-viewer` command on your PATH that points at this
folder, so it always runs the code that is checked out here. Typing
`agent-logs-viewer` without `bunx` does the same thing. `bun unlink` removes it.

Without the setup, or without Bun, run it from this folder:

```sh
node server.mjs --open
```

Needs Node 20 or newer; 22.5 or newer is better, because some Antigravity
session titles are only in a SQLite file that older versions can't read.
There is nothing to install and no build step.

| Option | Default | |
| --- | --- | --- |
| `--port <n>` | `4777` (or `$PORT`) | Port to listen on |
| `--host <addr>` | `127.0.0.1` | Address to bind |
| `--no-open` | | Start the server without opening a browser |
| `--keep-running` | | Don't stop when the last tab closes |

The viewer stops by itself about five seconds after you close its last tab, or
at once with Ctrl+C. Reloading the page doesn't stop it. If it is already
running, the command opens the running copy instead of starting a second one.

This package is not on npm. If `bunx agent-logs-viewer` ever starts downloading
something, the link is gone and `bunx` is looking the name up on npm instead:
stop it and run `bun link` again.

The first start reads every log once (about five seconds for 1.4 GB here) and
caches a small index in `~/.cache/agent-logs-viewer`. Later starts only read
what changed. Deleting that folder is always safe.

## Using it

- **Project picker** (top left) limits the list to one project. A project is
  the git repository a session ran in; subfolders and worktrees are folded into
  it. Sessions started outside any repository are grouped by folder.
- **Agent chips** switch Claude Code, Codex and agy on or off.
- **Search** matches session titles as you type and, from two characters on,
  the text of every prompt and response. Clicking a hit opens that session at
  that prompt.
- **Prompt index** (right) lists every prompt you typed. Click one to jump to
  it; the transcript opens at the latest prompt.
- **Find in this session** highlights matches and dims prompts without one.
  It searches prompts, responses and tool-call summaries, not tool output.
- Formulas written in LaTeX (`$...$`, `\(...\)`, `\[...\]`, `$$...$$`) are
  typeset. A command the viewer doesn't know is shown as its source.
- Tool calls and thinking are folded into one line between responses. Open a
  group to see the calls, and a call to see its input and output.
- Subagent runs are hidden from the list until you tick **Subagent runs**. A
  tool call that started a subagent links to its transcript.
- The address bar always points at the prompt on screen, so a reload or a
  bookmark returns to it. Clicking a prompt's number copies a link to it.
- An open session refreshes every few seconds while the agent is still working.

| Key | |
| --- | --- |
| `j` / `k` | Next / previous prompt |
| `/` | Search all sessions |
| `f` | Find in this session (`Enter` / `Shift+Enter` to step) |
| `Esc` | Clear the find box, close a panel |

## Where the logs come from

| Agent | Location | Override |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/*/*.jsonl` and `subagents/` | `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | `CODEX_HOME` |
| Antigravity | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl` | `AGY_HOME` |

The app only reads these files. It never writes to them and makes no network
requests.

## Privacy

Session logs hold everything you and the agents typed, including file contents
and command output. The server therefore listens on `127.0.0.1` only, serves
read-only `GET` requests, refuses requests whose `Host` is not a loopback name
and API requests that come from another site, and never takes a file path from
the browser. Keep `--host` at its default unless you mean to share your logs
with everyone who can reach that address.

## Known limits

- Antigravity conversations that have no `transcript_full.jsonl` (older ones
  are stored only as protobuf) are not listed.
- Codex keeps its reasoning encrypted, so only the summaries it wrote are shown.
- Sessions that Codex Desktop imported from Claude Code carry the import's
  timestamps, not the original ones. When the original Claude Code session
  still exists the import is hidden; tick **Imports that duplicate a session**
  to see it.
- A Claude Code session that was rewound shows the abandoned branch too, in
  the order it was written.
- A background tab that the browser unloads to save memory (Chrome's Memory
  Saver does this) counts as closed, so the viewer stops. Start it with
  `--keep-running` if that gets in the way.

## Development

```sh
npm test        # node --test: parsers, project grouping, markdown and math rendering
```

```
server.mjs          HTTP server and API
lib/claude.mjs      Claude Code log parser
lib/codex.mjs       Codex log parser
lib/agy.mjs         Antigravity log parser
lib/store.mjs       index, cache, open sessions, search
lib/projects.mjs    session folder -> project
public/             the page (plain JS and CSS); md.js renders Markdown, tex.js math
```
