# Agent Finder

A local, Finder-like browser for your folders and the Claude Code conversations that worked in them.

- **Folder tree with badges**: how many conversations focus on each folder (rolled up to parents), and a green dot when one was active in the last 2 minutes.
- **Folder view**: conversations focused here, in subfolders, and ones that only passed through; plus the folder's files.
- **Talk to a folder**: start a new `claude` in that folder, resume any past conversation, or open a plain shell. Terminals run in tabs on the right.
- **Unfiled**: chats that touched no files land in "未归档". Drag a card onto any folder in the tree to file it there.

## Where conversations start

New conversations, ▶ ticket work and + 杂事 all start `claude` in your home folder (`~`), the same as typing `claude` there. That way every conversation shares one memory, one set of settings, and one "trust this folder?" answer. A conversation opened from a folder gets `--add-dir <folder>` plus a note saying to treat that folder as the working folder and read its `CLAUDE.md` first. It shows under that folder (recorded in `~/.agent-finder/launch.json`) until its file activity points somewhere else. Remote locations work the same way: `claude` starts in that machine's `~`.

Trade-off: a folder's own `.claude/` settings, project skills and `.mcp.json` aren't loaded, since Claude Code reads those only from the folder it starts in. Resume still runs a conversation in the folder it was last working in. The first conversation started this way asks once whether you trust your home folder.

## Run

```bash
npm install
npm start
```

It opens `http://127.0.0.1:4777/#t=<token>` in your browser (`npm run dev` uses port 4778, so it can run next to the release app). The server only listens on 127.0.0.1, and every API call and terminal needs the per-run token, so other web pages can't reach it.

## Mac app: release and dev

There are two apps, so you can keep using one while changing the other:

| | Release | Dev |
|---|---|---|
| App | `~/Applications/Agent Finder.app` | `~/Applications/Agent Finder Dev.app` (DEV badge in the Dock) |
| Built from | a commit (default `main`) | your working tree, uncommitted changes included |
| Port | 4777 | 4778 |
| Build | `./mac/build-app.sh release` | `./mac/build-app.sh dev` (restarts the dev app if it is open) |

Day to day: edit, run `./mac/build-app.sh dev`, try it in the dev app. When you're happy, commit to `main` and run `./mac/build-app.sh release`, then quit and reopen Agent Finder. To roll back, build release from an older commit: `./mac/build-app.sh release <commit>`.

Both apps use the same data in `~/.agent-finder` (tickets, findings, filing, titles), so a bug in the dev version can change that data too. The dev app keeps its own index cache (`index-cache-dev.json`) and log (`server-dev.log`). Each app starts its server unless one is already running on its port, shows one window, and stops the server when it quits. The browser version: `npm start` (port 4777) or `npm run dev` (port 4778).

Findings are saved one file each in `~/.agent-finder/findings/<year>-W<week> (<Mon>–<Sun>)/`, with the date, time, folder and source conversation in each file. Set `findingsRoot` in `~/.agent-finder/config.json` to keep them elsewhere.

Tickets are saved one file each in `~/.agent-finder/tickets/` (or `ticketsRoot` in config.json), with `status: open` or `status: done`. Marking one done keeps the file and records the date; it can be reopened.

## Remote locations

Add machines you reach over SSH (key login) to `~/.agent-finder/config.json`:

```json
"remotes": [{ "name": "lambda", "host": "lambda", "roots": ["~"] }]
```

`host` is anything `ssh` accepts, such as an alias from `~/.ssh/config`. Each root shows in the tree as `🖥 lambda ~`. Folders are listed over SSH, and that machine's `~/.claude/projects` is copied to `~/.agent-finder/remote/<name>/` with rsync and indexed like local conversations. New conversations, resume, terminals and ▶ ticket work open over `ssh` in that folder. Remote files can't be opened with this Mac's apps.

## How "focus" is worked out

`indexer.js` reads `~/.claude/projects/*/*.jsonl` (including subagent logs). For each conversation it weighs every path it touched: writes 4, reads 1.5, searches and paths in shell commands 1. The focus is the deepest folder holding at least 60% of that weight. A chat that touched no files falls back to the folder it was started in, unless that was your home folder or a throwaway workspace. Hidden folders, `~/Library` and system paths are ignored.

Results are cached in `~/.agent-finder/index-cache.json`. Manual filing lives in `~/.agent-finder/assign.json`.
