// Agent Finder: a local Finder-like browser for folders and the Claude Code
// conversations that worked in them. Serves on 127.0.0.1 only.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { WebSocketServer } = require("ws");
const pty = require("node-pty");
const { buildIndex, HOME, CACHE_NAME } = require("./indexer");
const chat = require("./chat");

const PORT = Number(process.env.PORT || 4777);
const STATE_DIR = path.join(HOME, ".agent-finder");
// The access token is kept in a file only you can read, so it survives restarts
// and open tabs or bookmarks keep working.
const TOKEN = (() => {
  const f = path.join(STATE_DIR, "token");
  try { const t = fs.readFileSync(f, "utf8").trim(); if (/^[0-9a-f]{32}$/.test(t)) return t; } catch {}
  const t = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
})();
const ASSIGN_FILE = path.join(STATE_DIR, "assign.json");
const PUBLIC = path.join(__dirname, "public");
const ACTIVE_MS = 15 * 60 * 1000; // "running" = a message in the last 15 minutes

let index = { sessions: [], builtAt: 0 };
let localSessions = [];
let building = null;
let remoteBuilding = null;

function readAssign() {
  try { return JSON.parse(fs.readFileSync(ASSIGN_FILE, "utf8")); } catch { return {}; }
}
// The folder each conversation was opened from in Agent Finder. Conversations start in
// ~ (one memory, one set of settings, like plain `claude`), so this is how they still
// show up under that folder until their file activity says otherwise.
const LAUNCH_FILE = path.join(STATE_DIR, "launch.json");
function readLaunch() { try { return JSON.parse(fs.readFileSync(LAUNCH_FILE, "utf8")); } catch { return {}; } }
function recordLaunch(id, folder) {
  const l = readLaunch(); l[id] = folder;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(LAUNCH_FILE, JSON.stringify(l, null, 2));
}
// Codex, as freely as Claude runs here (Claude gets bypassPermissions). Tells you how to install it if missing.
// arg: an already-quoted first message, or "".
function codexCmd(arg = "") {
  return `if command -v codex >/dev/null 2>&1; then codex --dangerously-bypass-approvals-and-sandbox${arg ? " " + arg : ""}; else printf '\\033[33m没找到 codex 命令。先装：npm install -g @openai/codex（或 brew install codex）\\033[0m\\n'; false; fi`;
}

// Start claude in ~ and point it at the folder it was opened from.
function claudeInHome(id, folder, home) {
  if (!folder || folder === home) return `claude --session-id ${id} --permission-mode bypassPermissions`;
  const note = `The user opened this conversation from ${folder} in Agent Finder. Treat that folder as the working folder: ` +
    `read its CLAUDE.md (and any in the folders between it and the home folder) before starting, and use paths under it.`;
  return `claude --session-id ${id} --permission-mode bypassPermissions --add-dir ${shq(folder)} --append-system-prompt ${shq(note)}`;
}

function writeAssign(a) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(ASSIGN_FILE, JSON.stringify(a, null, 2));
}

// Triage: what was done with a finished conversation (filed, ticket, findings, dismissed).
// Names you give conversations in Agent Finder. Claude's own files are never changed.
const TITLES_FILE = path.join(STATE_DIR, "titles.json");
function readTitles() { try { return JSON.parse(fs.readFileSync(TITLES_FILE, "utf8")); } catch { return {}; } }
function writeTitles(t) { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(TITLES_FILE, JSON.stringify(t, null, 2)); }

const TRIAGE_FILE = path.join(STATE_DIR, "triage.json");
function readTriage() {
  try { return JSON.parse(fs.readFileSync(TRIAGE_FILE, "utf8")); } catch { return null; }
}
function writeTriage(t) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TRIAGE_FILE, JSON.stringify(t, null, 2));
}
function startOfDay(offsetDays = 0) {
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offsetDays); return d.getTime();
}
// Settings. `cutoff` (YYYY-MM-DD): conversations that ended before it are not
// shown or counted as pending at all, so the backlog doesn't start with months of history.
const CONFIG_FILE = path.join(STATE_DIR, "config.json");
function lastFriday() {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const back = ((d.getDay() - 5 + 7) % 7) || 7; // the Friday before today
  d.setDate(d.getDate() - back);
  return localDate(d);
}
function localDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function readConfig() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch {}
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.cutoff || "")) { c.cutoff = lastFriday(); writeConfig(c); }
  return c;
}
function writeConfig(c) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2));
}
// The folders the tree shows. Conversations focused anywhere else go under "其他位置".
// Remote locations add their own roots, shown as /@<name>/<path there>.
function roots(c = readConfig()) {
  const list = Array.isArray(c.roots) && c.roots.length ? c.roots : ["~/Downloads", "~/Documents"];
  const local = list.map((r) => String(r).replace(/^~(?=\/|$)/, HOME)).filter((r) => safeDir(r));
  const remote = [];
  for (const r of remotes(c)) {
    const home = (remoteState[r.name] || {}).home;
    if (!home) continue; // not reached yet
    for (const x of r.roots) remote.push(r.prefix + path.posix.normalize(x.replace(/^~(?=\/|$)/, home)));
  }
  return [...local, ...remote];
}

// ---------- Remote locations ----------
// config.json: "remotes": [{ "name": "lambda", "host": "lambda", "roots": ["~"] }]
// host is anything `ssh` accepts (an alias from ~/.ssh/config works; key login, no password).
// Its folders show in the tree as /@<name>/<path on that machine>. Its conversation logs are
// copied here with rsync and indexed like local ones; terminals there run over ssh.
const REMOTE_DIR = path.join(STATE_DIR, "remote");
const SSH_BASE = ["-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=30", "-o", "ControlMaster=auto",
  "-o", `ControlPath=${path.join(STATE_DIR, "ssh-%C")}`, "-o", "ControlPersist=10m"];
const SSH_OPTS = ["-o", "BatchMode=yes", ...SSH_BASE];
const remoteState = {}; // name -> { home, ok, error, syncedAt }
const remoteSessions = {}; // name -> sessions from its logs
function remotes(c = readConfig()) {
  if (!Array.isArray(c.remotes)) return [];
  return c.remotes.filter((r) => r && /^[\w.-]+$/.test(r.name || "") && typeof r.host === "string" && r.host && !r.host.startsWith("-"))
    .map((r) => ({ name: r.name, host: r.host, prefix: "/@" + r.name,
      roots: (Array.isArray(r.roots) && r.roots.length ? r.roots : ["~"]).map(String).filter((x) => x === "~" || x.startsWith("~/") || x.startsWith("/")) }));
}
// "/@lambda/home/me/x" -> { r, rp: "/home/me/x" } for a configured remote, else null.
function parseRemote(p) {
  const m = typeof p === "string" && p.match(/^\/@([\w.-]+)(\/.*)?$/);
  if (!m) return null;
  const r = remotes().find((x) => x.name === m[1]);
  return r ? { r, rp: path.posix.normalize(m[2] || "/").replace(/(.)\/+$/, "$1") } : null;
}
const shq = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
function sshRun(r, script, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile("ssh", [...SSH_OPTS, r.host, script], { timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, out, errOut) => (err ? reject(new Error(((errOut || "").trim() || err.message).slice(0, 300))) : resolve(out)));
  });
}
async function remoteHome(r) {
  const st = (remoteState[r.name] = remoteState[r.name] || {});
  if (!st.home) {
    const h = (await sshRun(r, 'printf %s "$HOME"', 15000)).trim();
    if (!h.startsWith("/")) throw new Error("no home folder");
    st.home = h;
  }
  return st.home;
}
// Folder listing on the remote side, cached briefly: the tree asks once per open folder.
const remoteLsCache = new Map();
async function remoteLs(r, rp, hidden) {
  const key = `${r.name}:${rp}:${hidden ? 1 : 0}`;
  const hit = remoteLsCache.get(key);
  if (hit && Date.now() - hit.at < 20000) return hit.entries;
  // %Y = type after following links (N = broken), %y = the entry's own type (l = symlink), %l = link target.
  const out = await sshRun(r, `cd -- ${shq(rp)} && find . -mindepth 1 -maxdepth 1 -printf '%Y\\t%y\\t%s\\t%T@\\t%C@\\t%l\\t%P\\0'`);
  const entries = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const [type, own, size, mt, ct, target, ...name] = rec.split("\t");
    const n = name.join("\t");
    if (!n || (!hidden && n.startsWith("."))) continue;
    const e = { name: n, isDir: type === "d", size: Number(size) || 0, mtime: Number(mt) * 1000 || 0, birth: Number(ct) * 1000 || 0 };
    if (own === "l") { e.link = target; if (type === "N" || type === "L") e.broken = true; }
    entries.push(e);
  }
  entries.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
  remoteLsCache.set(key, { at: Date.now(), entries });
  if (remoteLsCache.size > 500) remoteLsCache.delete(remoteLsCache.keys().next().value);
  return entries;
}
// Copy the remote ~/.claude/projects here and index it. Failures keep the last good result.
async function refreshRemote(r) {
  const st = (remoteState[r.name] = remoteState[r.name] || {});
  try {
    const home = await remoteHome(r);
    const dest = path.join(REMOTE_DIR, r.name, "projects");
    fs.mkdirSync(dest, { recursive: true });
    await new Promise((resolve, reject) => {
      execFile("rsync", ["-a", "--delete", "--timeout=30", "-e", ["ssh", ...SSH_OPTS].join(" "), `${r.host}:.claude/projects/`, dest + "/"],
        { timeout: 120000 }, (err, _o, errOut) => {
          // 23/24: some files vanished or were unreadable mid-copy; what arrived is still good.
          if (err && ![23, 24].includes(err.code)) reject(new Error(((errOut || "").trim() || err.message).slice(0, 300))); else resolve();
        });
    });
    const r2 = await buildIndex(null, { projects: dest, cacheFile: path.join(REMOTE_DIR, r.name, CACHE_NAME),
      ctx: { name: r.name, home, prefix: r.prefix, local: false } });
    remoteSessions[r.name] = r2.sessions;
    Object.assign(st, { ok: true, error: null, syncedAt: Date.now() });
  } catch (e) {
    Object.assign(st, { ok: false, error: String(e.message || e) });
    console.error(`remote ${r.name}:`, st.error);
  }
}
function remoteInfo() {
  return remotes().map((r) => {
    const st = remoteState[r.name] || {};
    return { name: r.name, host: r.host, prefix: r.prefix, home: st.home ? r.prefix + st.home : null, ok: !!st.ok, error: st.error || null, syncedAt: st.syncedAt || 0 };
  });
}

// Chores: quick conversations that belong to no folder. Started from "+ 杂事" in a fixed
// folder, recorded here by id; focus is never worked out for them.
const CHORE_DIR = path.join(STATE_DIR, "chores");
const CHORES_FILE = path.join(STATE_DIR, "chores.json");
function readChores() { try { return JSON.parse(fs.readFileSync(CHORES_FILE, "utf8")); } catch { return {}; } }
function writeChores(c) { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(CHORES_FILE, JSON.stringify(c, null, 2)); }

function cutoffMs(c) { const [y, m, d] = c.cutoff.split("-").map(Number); return new Date(y, m - 1, d, dayStartHour(c)).getTime(); }
// A "day" starts at this hour (default 5am), so a 2am session still belongs to the day before.
function dayStartHour(c = readConfig()) { const h = Number(c.dayStartHour); return Number.isInteger(h) && h >= 0 && h < 24 ? h : 5; }
function currentDayStart() {
  const h = dayStartHour(), d = new Date();
  if (d.getHours() < h) d.setDate(d.getDate() - 1);
  d.setHours(h, 0, 0, 0);
  return d.getTime();
}

// Earlier versions marked old conversations "baseline" to hide them; the cutoff does that now.
function dropBaseline() {
  const t = readTriage();
  if (!t) return;
  let n = 0;
  for (const [id, v] of Object.entries(t)) if (v.action === "baseline") { delete t[id]; n++; }
  if (n) writeTriage(t);
}

const NOTES_DIR = "agent-notes";
function slugify(s) {
  return (s || "untitled").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "untitled";
}
function today() { return new Date().toISOString().slice(0, 10); }

// A readable, size-capped version of a conversation for Claude to summarize.
function condensedTranscript(file) {
  const parts = [];
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return ""; }
  for (const line of text.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.isMeta || d.isSidechain) continue;
    const c = d.message && d.message.content;
    if (d.type === "user") {
      const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x && x.type === "text").map((x) => x.text).join("\n") : "";
      const clean = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
      if (clean) parts.push("USER: " + clean.slice(0, 2000));
    } else if (Array.isArray(c)) {
      for (const x of c) {
        if (x.type === "text" && x.text) parts.push("ASSISTANT: " + x.text.slice(0, 3000));
        else if (x.type === "tool_use") {
          const i = x.input || {};
          const arg = i.file_path || i.path || i.command || i.query || i.url || "";
          parts.push(`[tool ${x.name}${arg ? ": " + String(arg).slice(0, 200) : ""}]`);
        }
      }
    }
  }
  let all = parts.join("\n");
  if (all.length > 40000) all = all.slice(0, 6000) + "\n…(middle omitted)…\n" + all.slice(-34000);
  return all;
}

// What you and Claude said in a conversation (no tool output), for search.
// Cached by file size+mtime, so only conversations that changed are read again.
const searchCache = new Map();
function searchText(file) {
  let sig; try { const st = fs.statSync(file); sig = st.size + ":" + st.mtimeMs; } catch { return ""; }
  const c = searchCache.get(file);
  if (c && c.sig === sig) return c.text;
  const parts = [];
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return ""; }
  for (const line of raw.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.isMeta || d.isSidechain) continue;
    const m = d.message && d.message.content;
    if (typeof m === "string") parts.push(m);
    else if (Array.isArray(m)) for (const x of m) if (x && x.type === "text" && x.text) parts.push(x.text);
  }
  const text = parts.join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  searchCache.set(file, { sig, text });
  return text;
}

// ---------- Chat view: a conversation as turns (your message + Claude's reply) ----------
// Read-only, from the same log file the terminal's claude writes. Tool output is left out;
// only the names of the tools Claude used are kept.
const turnsCache = new Map(); // file -> { sig, turns }
// A few words about what a tool call does: its description, command, path or query.
function toolLabel(inp) {
  if (!inp || typeof inp !== "object") return "";
  const v = inp.description || inp.command || inp.file_path || inp.path || inp.query || inp.url || inp.pattern || inp.prompt || inp.recap || inp.content || "";
  return String(v).replace(/\s+/g, " ").slice(0, 140);
}
function readTurns(file) {
  let sig; try { const st = fs.statSync(file); sig = st.size + ":" + st.mtimeMs; } catch { return { sig: "", turns: [] }; }
  const c = turnsCache.get(file);
  if (c && c.sig === sig) return c;
  let raw = ""; try { raw = fs.readFileSync(file, "utf8"); } catch {}
  const turns = [];
  let cur = null;
  const strip = (t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  for (const line of raw.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.isSidechain || d.isMeta || d.isCompactSummary) continue;
    const m = d.message || {}, content = m.content;
    // Claude Code's own filler ("No response requested." after an interrupt), not the model's.
    if (d.type === "assistant" && m.model === "<synthetic>") continue;
    if (d.type === "user") {
      const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
      // A tool's result: keep its first line on the tool call, like the terminal's ⎿ line.
      if (cur) for (const b of blocks) {
        if (!b || b.type !== "tool_result") continue;
        const tl = cur.tools.find((x) => x.id === b.tool_use_id);
        if (!tl) continue;
        const c = b.content, txt = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x && x.type === "text").map((x) => x.text).join(" ") : "";
        tl.r = strip(txt).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
        if (b.is_error) tl.err = true;
      }
      const text = strip(blocks.filter((b) => b && b.type === "text" && b.text).map((b) => b.text).join("\n"));
      if (!text) continue; // tool results
      if (/^\[Request interrupted/.test(text)) { if (cur) { cur.interrupted = true; cur.done = true; } continue; }
      if (/^(<task-notification|\[SYSTEM NOTIFICATION|<local-command|Caveat:)/.test(text)) continue;
      const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
      const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
      const shown = cmd ? (cmd[1] + (args && args[1].trim() ? " " + args[1].trim() : "")) : text;
      cur = { uuid: d.uuid, at: Date.parse(d.timestamp) || 0, user: shown.slice(0, 8000), reply: "", tools: [], done: false };
      turns.push(cur);
    } else if (cur) {
      if (Array.isArray(content)) for (const b of content) {
        if (!b) continue;
        if (b.type === "text" && b.text && b.text.trim()) cur.reply += (cur.reply ? "\n\n" : "") + b.text.trim();
        else if (b.type === "tool_use") cur.tools.push({ id: b.id, n: (b.name || "?").replace(/^mcp__[^_]+__/, ""), l: toolLabel(b.input) });
      }
      cur.done = m.stop_reason === "end_turn";
      cur.interrupted = false;
      cur.end = Date.parse(d.timestamp) || cur.end;
    }
  }
  for (let i = 0; i < turns.length - 1; i++) turns[i].done = true;
  const r = { sig, turns };
  turnsCache.set(file, r);
  if (turnsCache.size > 50) turnsCache.delete(turnsCache.keys().next().value);
  return r;
}

// One-line versions of Claude's replies, written by Haiku and kept in summaries.json.
const SUMMARY_FILE = path.join(STATE_DIR, "summaries.json");
const SHORT_REPLY = 240; // replies this short are shown as they are
let summaries = null;
function readSummaries() {
  if (!summaries) { try { summaries = JSON.parse(fs.readFileSync(SUMMARY_FILE, "utf8")); } catch { summaries = {}; } }
  return summaries;
}
let summarySaveTimer = null;
function saveSummariesSoon() {
  clearTimeout(summarySaveTimer);
  summarySaveTimer = setTimeout(() => {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(SUMMARY_FILE, JSON.stringify(summaries));
  }, 1000);
}
const SUMMARY_PROMPT = `你会看到一段 AI 编程助手和用户的对话：前面几轮只给了用户的话和那轮回复的概括，最后一轮是用户的话和助手这次的完整回复。
把最后这次回复压缩成一两句话（中文不超过 60 个字）：只说这次新的结论、做了什么、需要用户做什么；前面概括里已经说过的不要重复。用原文的主要语言。不要加开头语，只输出这句话。`;
const summaryJobs = new Map(); // key -> Promise
let summaryRunning = 0;
const summaryWaiting = [];
function summarize(key, reply, context = "") {
  const have = readSummaries()[key];
  if (have) return Promise.resolve(have);
  if (summaryJobs.has(key)) return summaryJobs.get(key);
  const job = new Promise((resolve, reject) => {
    const run = () => {
      summaryRunning++;
      const child = execFile("claude", ["-p", "--model", "haiku", "--no-session-persistence", "--tools", "", "--strict-mcp-config",
        "--setting-sources", "", "--system-prompt", SUMMARY_PROMPT],
        { cwd: STATE_DIR, env: cleanEnv(), timeout: 90000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          summaryRunning--;
          if (summaryWaiting.length) summaryWaiting.shift()();
          if (err) return reject(new Error((stderr || err.message).slice(0, 300)));
          const out = stdout.trim();
          readSummaries()[key] = out; saveSummariesSoon(); resolve(out);
        });
      child.stdin.end((context ? context + "\n\n" : "") + "【这次的回复】\n" + reply.slice(0, 30000));
    };
    if (summaryRunning < 2) run(); else summaryWaiting.push(run);
  }).finally(() => summaryJobs.delete(key));
  summaryJobs.set(key, job);
  return job;
}

const DRAFT_PROMPTS = {
  ticket: `You turn a finished Claude Code conversation into a ticket for picking the work up later.
Write Markdown in the same language the user mostly wrote in. Output only the ticket:
# <short title>
## 背景 (or Background): 2-4 sentences: what this is about and why.
## 已完成 (or Done): bullets of what was actually done or decided.
## 下一步 (or Next): a checkbox list (- [ ]) of concrete next steps.
## 相关 (or Related): file paths, links and commands that matter.
Be concise. Do not invent anything not in the conversation.`,
  findings: `You turn a finished Claude Code conversation into findings worth keeping.
Write Markdown in the same language the user mostly wrote in. Output only:
# <short title>
then 3-10 bullets: facts learned, decisions and why, answers found, useful paths/links/commands.
Skip chit-chat and dead ends unless the dead end itself is a finding. Do not invent anything.`,
  merge: `You update an existing ticket with what a further Claude Code conversation adds.
You get the current ticket, then the conversation. Output the whole updated ticket in Markdown, same language
and same sections as the ticket (# title, 背景/Background, 已完成/Done, 下一步/Next as - [ ] checkboxes, 相关/Related).
Keep everything still true, add what's new, check off (- [x]) steps the conversation finished, add new steps.
Output only the ticket. Do not invent anything.`,
};

function draftWithClaude(kind, transcript, model = "sonnet") {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = execFile("claude", ["-p", DRAFT_PROMPTS[kind], "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--model", model],
      { cwd: STATE_DIR, env: cleanEnv(), timeout: 180000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).slice(0, 500))) : resolve(stdout.trim())));
    child.stdin.end("Conversation:\n\n" + transcript);
  });
}

// Where weekly findings folders live: with the rest of Agent Finder's data,
// unless config.json names another place.
function ticketsRoot() {
  return readConfig().ticketsRoot || path.join(STATE_DIR, "tickets");
}
// A ticket / finding file: front matter (key: value lines, kept in order) + Markdown body.
function readNote(file) {
  const text = fs.readFileSync(file, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = [];
  if (m) for (const line of m[1].split("\n")) { const i = line.indexOf(":"); if (i > 0) fm.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]); }
  return { fm, body: m ? text.slice(m[0].length) : text };
}
function writeNote(file, fm, body) {
  fs.writeFileSync(file, "---\n" + fm.map(([k, v]) => `${k}: ${v}`).join("\n") + "\n---\n" + body.replace(/^\n+/, "").replace(/\s*$/, "\n"));
}
const fmGet = (fm, k) => { const e = fm.find(([x]) => x === k); return e ? e[1] : undefined; };
function fmSet(fm, k, v) {
  const i = fm.findIndex(([x]) => x === k);
  if (v === undefined || v === null) { if (i >= 0) fm.splice(i, 1); return fm; }
  if (i >= 0) fm[i][1] = v; else fm.push([k, v]);
  return fm;
}
// A ticket's conversations: [{id, role: "source" | "work", at}]. Older tickets had one `session:`.
function noteSessions(fm) {
  const raw = fmGet(fm, "sessions");
  if (raw) { try { const a = JSON.parse(raw); if (Array.isArray(a)) return a; } catch {} }
  const one = fmGet(fm, "session");
  return one ? [{ id: one, role: "source", at: fmGet(fm, "created") || "" }] : [];
}
function setSessions(fm, list) { fmSet(fm, "session", undefined); return fmSet(fm, "sessions", JSON.stringify(list)); }
function isTicketPath(f) { return typeof f === "string" && f.endsWith(".md") && path.dirname(path.resolve(f)) === ticketsRoot() && fs.existsSync(f); }
function isFindingPath(f) { return typeof f === "string" && f.endsWith(".md") && path.dirname(path.dirname(path.resolve(f))) === findingsRoot() && fs.existsSync(f); }
// Put "# title" as the first line of a body (replacing one if Claude wrote its own).
function withHeading(title, body) { return `# ${title}\n\n` + body.replace(/^\s*#\s+.+\n+/, "").trim() + "\n"; }
const firstHeading = (t) => ((t || "").match(/^\s*#\s+(.+)$/m) || [])[1];

// Every ticket file, parsed. Small enough to read on each request.
function listTickets() {
  const root = ticketsRoot();
  const out = [];
  let files = [];
  try { files = fs.readdirSync(root).filter((f) => f.endsWith(".md")); } catch {}
  for (const f of files) {
    const full = path.join(root, f);
    try {
      const { fm, body } = readNote(full);
      const g = (k) => fmGet(fm, k);
      out.push({ path: full, title: unquote(g("title")) || f.slice(0, -3), status: g("status") || "open", created: g("created") || "", time: g("time") || "",
        done: g("done") || "", folder: g("folder") ? g("folder").replace(/^~/, HOME) : "", sessions: noteSessions(fm),
        session: (noteSessions(fm)[0] || {}).id || null, drafting: g("drafting") === "true", draftError: unquote(g("draft_error")) || "",
        body, preview: body.slice(0, 900) });
    } catch {}
  }
  out.sort((a, b) => (b.created + b.time).localeCompare(a.created + a.time));
  return out;
}
const inside = (f, dir) => f === dir || f.startsWith(dir + "/");

function findingsRoot() {
  return readConfig().findingsRoot || path.join(STATE_DIR, "findings");
}
// Weeks run Monday to Sunday: "2026-W47 (11.16–11.22)".
function weekFolder(d) {
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const mon = new Date(day); mon.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
  const thu = new Date(mon); thu.setDate(mon.getDate() + 3); // ISO week belongs to the year of its Thursday
  const jan1 = new Date(thu.getFullYear(), 0, 1);
  const week = Math.floor((thu - jan1) / 86400000 / 7) + 1;
  const md = (x) => `${x.getMonth() + 1}.${x.getDate()}`;
  return `${thu.getFullYear()}-W${String(week).padStart(2, "0")} (${md(mon)}–${md(sun)})`;
}
function tildePath(p) { return p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p; }
function safeName(s) { return s.replace(/[\/\\:*?"<>|#^\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "untitled"; }
function yamlStr(s) { return JSON.stringify(String(s)); }
function unquote(s) { if (!s) return s; try { return s.startsWith('"') ? JSON.parse(s) : s; } catch { return s; } }
function uniqueFile(dir, stem) {
  let f = path.join(dir, stem + ".md"), n = 2;
  while (fs.existsSync(f)) f = path.join(dir, `${stem} ${n++}.md`);
  return f;
}

function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const fm = {};
  if (m) for (const line of m[1].split("\n")) { const i = line.indexOf(":"); if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return fm;
}

// Drafts run as jobs, so a second request for the same draft (e.g. "save now, let
// Claude finish") waits on the same run instead of paying for another one.
const jobs = new Map();
function draftJob(key, kind, transcript) {
  if (!jobs.has(key)) {
    const pr = draftWithClaude(kind, transcript).finally(() => setTimeout(() => jobs.delete(key), 60000));
    pr.catch(() => {});
    jobs.set(key, pr);
  }
  return jobs.get(key);
}
function mergeInput(ticketFile, transcript) {
  return "Current ticket:\n\n" + readNote(ticketFile).body + "\n\n---\n\nConversation:\n\n" + transcript;
}
function sessionById(id) {
  const s0 = index.sessions.find((x) => x.id === id);
  if (!s0) return null;
  const t = readTitles()[id];
  return t ? { ...s0, title: t } : s0;
}

function combineIndex() {
  const keep = new Set(remotes().map((r) => r.name));
  for (const k of Object.keys(remoteSessions)) if (!keep.has(k)) delete remoteSessions[k];
  index = { sessions: [...localSessions, ...Object.values(remoteSessions).flat()], builtAt: Date.now() };
}
// Local logs and each remote location refresh separately, so a slow or unreachable
// machine never holds up this one.
async function refresh() {
  if (!remoteBuilding) {
    remoteBuilding = Promise.all(remotes().map(refreshRemote)).then(combineIndex).finally(() => { remoteBuilding = null; });
  }
  if (!building) {
    building = buildIndex().then((r) => { localSessions = r.sessions; combineIndex(); })
      .catch((e) => console.error("index failed:", e)).finally(() => { building = null; });
  }
  // Wait for the remotes too, but not for long.
  return Promise.all([building, Promise.race([remoteBuilding, new Promise((r) => setTimeout(r, 10000))])]);
}

function publicSession(s, assign, triage, titles = {}, launch = {}) {
  // No file activity yet: it belongs where it was opened from.
  if (!s.focus && launch[s.id]) s = { ...s, focus: launch[s.id], focusFrom: "launch" };
  const top = Object.entries(s.touch || {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([f, w]) => ({ f, w: Math.round(w) }));
  return {
    id: s.id,
    title: titles[s.id] || s.title || s.agentName || null,
    renamed: !!titles[s.id],
    originalTitle: s.title || s.agentName || null,
    firstPrompt: s.firstPrompt || "",
    lastPrompt: s.lastPrompt || "",
    start: s.start, end: s.end, turns: s.turns || 0,
    focus: s.focus || null, focusFrom: s.focusFrom || null,
    continues: s.continues || null, forkedFrom: s.forkedFrom || null,
    assigned: assign[s.id] || null,
    triage: (triage && triage[s.id]) || null,
    cwd: s.cwd || null,
    launchedFrom: launch[s.id] || null, // the folder you clicked to start it in Agent Finder
    touched: top,
    touchedAll: Object.keys(s.touch || {}),
    files: Object.entries(s.files || {}),
    // Active = a message in the last 15 minutes. Not file mtime: merely opening a
    // conversation with `claude --resume` writes to its file without any new message.
    active: Date.now() - (s.end || 0) < ACTIVE_MS,
    // Your turn: Claude ended its turn (done or asking), or asked for a tool a minute ago
    // and nothing came back (usually a permission prompt).
    turnOver: s.lastState === "end" || (s.lastState === "tool" && Date.now() - (s.end || 0) > 60000),
    // Summary = Claude Code's own latest recap. Stale once you've said something after it.
    summary: s.recap || "",
    summaryStale: !!(s.recap && s.lastPromptAt && s.lastPromptAt > (s.recapAt || 0)),
  };
}

// One conversation that ran out of context continues in a new file. Fold the earlier
// parts into the newest one: one card, its start, turns and decisions cover the whole thing.
// The earlier parts stay in the list marked continuedIn, so "显示全部历史" can still show them.
function mergeContinued(list) {
  const byId = new Map(list.map((x) => [x.id, x]));
  const next = new Map(); // old id -> the part that continues it
  for (const x of list) if (x.continues && byId.has(x.continues) && x.continues !== x.id) next.set(x.continues, x);
  const raw = new Map(list.map((x) => [x.id, { ...x }]));
  for (const head of list) {
    if (next.has(head.id) || !head.continues) continue; // only the newest part of a chain
    head.earlier = [];
    let o = byId.get(head.continues), guard = 0;
    while (o && guard++ < 50 && !head.earlier.includes(o.id)) {
      const r = raw.get(o.id);
      o.continuedIn = (next.get(o.id) || head).id;
      head.earlier.push(o.id);
      head.start = Math.min(head.start || Infinity, r.start || Infinity);
      head.turns += r.turns || 0;
      if (r.firstPrompt) head.firstPrompt = r.firstPrompt;
      if (!head.assigned && r.assigned) head.assigned = r.assigned;
      if (!head.triage && r.triage) head.triage = r.triage;
      if (!head.renamed && r.renamed) { head.title = r.title; head.renamed = true; }
      if (!head.summary && r.summary) { head.summary = r.summary; head.summaryStale = true; }
      if (!head.focus && r.focus) { head.focus = r.focus; head.focusFrom = r.focusFrom; }
      for (const f of r.touchedAll) if (!head.touchedAll.includes(f)) head.touchedAll.push(f);
      o = byId.get(r.continues);
    }
  }
  return list;
}

// A chore: started from "+ 杂事", or marked as one. A conversation with no focus folder
// also becomes a chore once its day is over (during the day a focus may still show up).
// Filing it into a folder (assign) makes it a normal conversation again.
function markChore(x, chores, dayStart) {
  x.chore = !x.assigned && (chores[x.id] === true || inside(x.cwd || "", CHORE_DIR) ||
    (chores[x.id] !== false && !x.focus && (x.start || x.end || 0) < dayStart));
  if (x.chore) { x.focus = null; x.focusFrom = null; x.touched = []; x.touchedAll = []; x.files = []; }
  return x;
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const STATIC = {
  "/xterm.js": require.resolve("@xterm/xterm/lib/xterm.js"),
  "/xterm.css": require.resolve("@xterm/xterm/css/xterm.css"),
  "/addon-fit.js": require.resolve("@xterm/addon-fit/lib/addon-fit.js"),
  "/addon-web-links.js": require.resolve("@xterm/addon-web-links/lib/addon-web-links.js"),
  "/marked.js": path.join(__dirname, "node_modules/marked/lib/marked.umd.js"),
  "/purify.js": path.join(__dirname, "node_modules/dompurify/dist/purify.min.js"),
};

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } });
  });
}

function safeDir(p) {
  if (typeof p !== "string" || !p.startsWith("/")) return null;
  // A remote folder can't be checked synchronously; any path on a configured remote is accepted.
  if (p.startsWith("/@")) { const rem = parseRemote(p); return rem ? rem.r.prefix + rem.rp : null; }
  const n = path.normalize(p);
  try { return fs.statSync(n).isDirectory() ? n : null; } catch { return null; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, "index.html")), MIME[".html"]);
  }
  if (req.method === "GET" && STATIC[p]) {
    return send(res, 200, fs.readFileSync(STATIC[p]), MIME[path.extname(STATIC[p])] || "text/plain");
  }
  if (req.method === "GET" && /^\/(app\.js|style\.css)$/.test(p)) {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, p.slice(1))), MIME[path.extname(p)]);
  }

  // Everything below can read your disk or start programs: token required.
  if (!p.startsWith("/api/")) return send(res, 404, { error: "not found" });
  if (req.headers["x-token"] !== TOKEN) return send(res, 403, { error: "bad token" });

  try {
    if (p === "/api/meta") return send(res, 200, { home: HOME, roots: roots(), remotes: remoteInfo() });

    if (p === "/api/chore" && req.method === "POST") {
      const { id, on } = await readBody(req);
      if (typeof id !== "string" || !/^[\w-]+$/.test(id)) return send(res, 400, { error: "bad id" });
      const c = readChores(); c[id] = !!on; writeChores(c);
      if (on) { const a = readAssign(); delete a[id]; writeAssign(a); }
      return send(res, 200, { ok: true });
    }

    if (p === "/api/index") {
      if (url.searchParams.get("refresh")) await refresh();
      const assign = readAssign();
      const triage = readTriage() || {};
      const titles = readTitles();
      // Tickets and findings files written through this app, by folder.
      const notes = {};
      const bump = (folder, k) => { const n = (notes[folder] = notes[folder] || { tickets: 0, findings: 0 }); n[k]++; };
      for (const t of Object.values(triage)) if (t.action === "findings" && t.folder) bump(t.folder, "findings");
      const allTickets = listTickets();
      for (const t of allTickets) if (t.status !== "done" && t.folder) bump(t.folder, "tickets");
      const openTickets = allTickets.filter((t) => t.status !== "done").length;
      const cfg = readConfig();
      const launch = readLaunch();
      const chores = readChores(), dayStart = currentDayStart();
      return send(res, 200, {
        builtAt: index.builtAt, today: dayStart, roots: roots(cfg), remotes: remoteInfo(), now: Date.now(), cutoff: cfg.cutoff, cutoffMs: cutoffMs(cfg), notes, openTickets,
        usage: readUsage(),
        sessions: mergeContinued(index.sessions
          .filter((s) => !inside(s.cwd || "", STATE_DIR) || inside(s.cwd || "", CHORE_DIR))
          .filter((s) => !(s.forkedFrom && !s.turns)) // a fork nobody said anything in is just a copy
          .map((s) => publicSession(s, assign, triage, titles, launch)))
          .map((x) => markChore(x, chores, dayStart)),
      });
    }

    if (p === "/api/rename" && req.method === "POST") {
      const { id, title } = await readBody(req);
      if (typeof id !== "string" || !/^[\w-]+$/.test(id)) return send(res, 400, { error: "bad id" });
      const t = readTitles();
      const name = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
      if (name) t[id] = name; else delete t[id]; // empty name = back to the original
      writeTitles(t);
      return send(res, 200, { ok: true });
    }

    if (p === "/api/config" && req.method === "POST") {
      const { cutoff } = await readBody(req);
      if (typeof cutoff !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) return send(res, 400, { error: "日期格式是 YYYY-MM-DD" });
      const c = readConfig(); c.cutoff = cutoff; writeConfig(c);
      return send(res, 200, { ok: true });
    }

    // The chat view: a conversation's turns. With ?sig= the same as last time, just {same:true}.
    if (p === "/api/turns") {
      const id = url.searchParams.get("id") || "";
      const s = index.sessions.find((x) => x.id === id);
      if (!s || !s.file) return send(res, 404, { error: "no such conversation" });
      const r = readTurns(s.file);
      if (url.searchParams.get("sig") === r.sig) return send(res, 200, { same: true });
      const sm = readSummaries();
      const turns = r.turns.map((t) => ({ ...t, short: t.reply.length <= SHORT_REPLY,
        summary: sm[id + ":" + t.uuid + ":" + t.reply.length] || null }));
      return send(res, 200, { sig: r.sig, turns });
    }
    // A finished reply's one-line version (made on first ask, then kept).
    if (p === "/api/turn-summary" && req.method === "POST") {
      const { id, uuid } = await readBody(req);
      const s = index.sessions.find((x) => x.id === id);
      if (!s || !s.file) return send(res, 404, { error: "no such conversation" });
      const all = readTurns(s.file).turns, i = all.findIndex((x) => x.uuid === uuid), t = all[i];
      if (!t || !t.done || t.reply.length <= SHORT_REPLY) return send(res, 400, { error: "nothing to summarize" });
      // Context: the earlier turns (up to 30), each as your message plus its summary (or the
      // start of the reply when there's none yet), then your message for this one.
      const sm = readSummaries(), cut = (x, n) => (x.length > n ? x.slice(0, n) + "…" : x).replace(/\s+/g, " ");
      const ctx = all.slice(Math.max(0, i - 30), i).map((x) => {
        const v = sm[id + ":" + x.uuid + ":" + x.reply.length] || (x.reply ? cut(x.reply, 200) : "（只用了工具）");
        return `用户：${cut(x.user, 300)}\n概括：${v}`;
      });
      const context = (ctx.length ? "【前面的对话】\n" + ctx.join("\n\n") + "\n\n" : "") + "【这次用户说】\n" + cut(t.user, 1500);
      try { return send(res, 200, { summary: await summarize(id + ":" + uuid + ":" + t.reply.length, t.reply, context) }); }
      catch (e) { return send(res, 500, { error: String(e.message || e) }); }
    }

    // Full-text search over the given conversations: [{id, snippet}] for the ones that match.
    if (p === "/api/search-sessions" && req.method === "POST") {
      const { q, ids } = await readBody(req);
      if (typeof q !== "string" || !q.trim() || !Array.isArray(ids)) return send(res, 400, { error: "bad request" });
      const needle = q.trim().toLowerCase(), want = new Set(ids.slice(0, 2000));
      const hits = [];
      for (const s of index.sessions) {
        if (!want.has(s.id) || !s.file) continue;
        const text = searchText(s.file), i = text.toLowerCase().indexOf(needle);
        if (i < 0) continue;
        const a = Math.max(0, i - 60), b = Math.min(text.length, i + needle.length + 100);
        hits.push({ id: s.id, snippet: (a ? "…" : "") + text.slice(a, b).replace(/\s+/g, " ").trim() + (b < text.length ? "…" : "") });
      }
      return send(res, 200, { hits });
    }

    if (p === "/api/triage" && req.method === "POST") {
      const { id, action } = await readBody(req);
      if (typeof id !== "string" || !/^[\w-]+$/.test(id)) return send(res, 400, { error: "bad id" });
      const t = readTriage() || {};
      if (action === null) delete t[id];
      else if (action === "dismissed" || action === "filed") t[id] = { action, at: Date.now() };
      else return send(res, 400, { error: "bad action" });
      writeTriage(t);
      return send(res, 200, { ok: true });
    }

    // Claude drafts a ticket, findings, or a merged ticket ({kind:"merge", ticket}).
    if (p === "/api/draft" && req.method === "POST") {
      const { id, kind, ticket } = await readBody(req);
      const s = index.sessions.find((x) => x.id === id);
      if (!s || !["ticket", "findings", "merge"].includes(kind)) return send(res, 400, { error: "bad request" });
      if (kind === "merge" && !isTicketPath(ticket)) return send(res, 400, { error: "not a ticket" });
      const transcript = condensedTranscript(s.file);
      if (!transcript) return send(res, 400, { error: "empty conversation" });
      const text = await draftJob(`${id}:${kind}:${ticket || ""}`, kind, kind === "merge" ? mergeInput(ticket, transcript) : transcript);
      return send(res, 200, { text, title: firstHeading(text) || "" });
    }

    // Save a ticket / findings / merge. With pending: true the body isn't ready yet:
    // the file is written now with a placeholder and filled in when Claude's draft lands.
    if (p === "/api/save" && req.method === "POST") {
      const { id, kind, folder, title: givenTitle, body, pending, ticket: mergeInto } = await readBody(req);
      if (!["ticket", "findings", "merge"].includes(kind)) return send(res, 400, { error: "bad kind" });
      if (!pending && (typeof body !== "string" || !body.trim())) return send(res, 400, { error: "内容是空的" });
      const dir = folder ? safeDir(folder) : null;
      if (folder && !dir) return send(res, 400, { error: "这个文件夹不存在" });
      const s = id ? sessionById(id) : null;
      if (pending && !s) return send(res, 400, { error: "没有对话可以起草" });
      const now = new Date();
      const convTitle = s ? (s.title || s.agentName || (s.firstPrompt || "").slice(0, 60)) : "";
      const userTitle = typeof givenTitle === "string" ? givenTitle.replace(/\s+/g, " ").trim() : "";
      const title = userTitle || firstHeading(body) || convTitle || "untitled";
      const placeholder = "_Claude 正在起草…_";
      let file;

      if (kind === "merge") {
        if (!isTicketPath(mergeInto)) return send(res, 400, { error: "选一个已有的 ticket" });
        file = mergeInto;
        const { fm, body: oldBody } = readNote(file);
        const list = noteSessions(fm);
        if (s && !list.some((x) => x.id === s.id)) list.push({ id: s.id, role: "source", at: localDate(now) });
        setSessions(fm, list);
        const keepTitle = unquote(fmGet(fm, "title")) || title;
        if (pending) fmSet(fm, "drafting", "true");
        writeNote(file, fm, pending ? oldBody : withHeading(keepTitle, body));
      } else {
        const meta = [["created", localDate(now)], ["time", now.toTimeString().slice(0, 5)], ["folder", dir ? tildePath(dir) : ""], ["title", yamlStr(title)]];
        if (s) meta.push(["sessions", JSON.stringify([{ id: s.id, role: "source", at: localDate(now) }])], ["conversation", yamlStr(convTitle)]);
        if (pending) meta.push(["drafting", "true"]);
        if (kind === "ticket") {
          const tdir = ticketsRoot();
          fs.mkdirSync(tdir, { recursive: true });
          file = uniqueFile(tdir, `${localDate(now)} ${safeName(title)}`);
          writeNote(file, [["type", "ticket"], ["status", "open"], ...meta], withHeading(title, pending ? placeholder : body));
        } else {
          const wdir = path.join(findingsRoot(), weekFolder(now));
          fs.mkdirSync(wdir, { recursive: true });
          file = uniqueFile(wdir, `${localDate(now).slice(5)} ${safeName(title)}`);
          const where = `> 📁 ${dir ? tildePath(dir) : "(没有文件夹)"} · 🕒 ${localDate(now)} ${now.toTimeString().slice(0, 5)}` + (s ? ` · 💬 ${convTitle}` : "");
          writeNote(file, [["type", "finding"], ...meta], withHeading(title, where + "\n\n" + (pending ? placeholder : body.replace(/^\s*#\s+.+\n+/, ""))));
        }
      }

      if (s) {
        const t = readTriage() || {};
        t[s.id] = { action: kind === "merge" ? "ticket" : kind, at: Date.now(), folder: dir, path: file };
        writeTriage(t);
        if (dir) { const a = readAssign(); a[s.id] = dir; writeAssign(a); }
      }

      // Fill the file in when the draft is done (reusing the run the editor already started).
      if (pending) {
        const transcript = condensedTranscript(s.file);
        const key = `${s.id}:${kind}:${kind === "merge" ? mergeInto : ""}`;
        const input = kind === "merge" ? mergeInput(mergeInto, transcript) : transcript;
        const target = file;
        draftJob(key, kind, input).then((text) => {
          if (!fs.existsSync(target)) return;
          const { fm, body: cur } = readNote(target);
          const t = unquote(fmGet(fm, "title")) || title;
          let finalTitle = t;
          if (!userTitle && kind !== "merge" && firstHeading(text)) { finalTitle = firstHeading(text); fmSet(fm, "title", yamlStr(finalTitle)); }
          fmSet(fm, "drafting", undefined); fmSet(fm, "draft_error", undefined);
          let nb;
          if (kind === "findings") {
            const where = (cur.match(/^>.*$/m) || [""])[0];
            nb = withHeading(finalTitle, (where ? where + "\n\n" : "") + text.replace(/^\s*#\s+.+\n+/, ""));
          } else nb = withHeading(finalTitle, text);
          writeNote(target, fm, nb);
        }).catch((e) => {
          if (!fs.existsSync(target)) return;
          const { fm, body: cur } = readNote(target);
          fmSet(fm, "drafting", undefined); fmSet(fm, "draft_error", yamlStr(String(e.message || e).slice(0, 200)));
          writeNote(target, fm, cur);
        });
      }
      return send(res, 200, { ok: true, path: file });
    }

    // Redo a failed or placeholder draft for a saved note.
    if (p === "/api/redraft" && req.method === "POST") {
      const { path: file } = await readBody(req);
      if (!isTicketPath(file) && !isFindingPath(file)) return send(res, 400, { error: "not a note" });
      const { fm, body } = readNote(file);
      const src = noteSessions(fm).find((x) => x.role === "source");
      const s = src && sessionById(src.id);
      if (!s) return send(res, 400, { error: "找不到原来的对话" });
      const kind = fmGet(fm, "type") === "finding" ? "findings" : "ticket";
      fmSet(fm, "drafting", "true"); fmSet(fm, "draft_error", undefined); writeNote(file, fm, body);
      draftJob(`${s.id}:${kind}:redo:${Date.now()}`, kind, condensedTranscript(s.file)).then((text) => {
        const n = readNote(file); fmSet(n.fm, "drafting", undefined);
        const t = unquote(fmGet(n.fm, "title")) || firstHeading(text) || "untitled";
        const where = kind === "findings" ? ((n.body.match(/^>.*$/m) || [""])[0]) : "";
        writeNote(file, n.fm, withHeading(t, (where ? where + "\n\n" : "") + text.replace(/^\s*#\s+.+\n+/, "")));
      }).catch((e) => { const n = readNote(file); fmSet(n.fm, "drafting", undefined); fmSet(n.fm, "draft_error", yamlStr(String(e.message || e).slice(0, 200))); writeNote(file, n.fm, n.body); });
      return send(res, 200, { ok: true });
    }

    // Tick or untick the Nth checkbox (- [ ] / - [x]) in a ticket.
    if (p === "/api/ticket-check" && req.method === "POST") {
      const { path: file, index: n, checked } = await readBody(req);
      if (!isTicketPath(file) || !Number.isInteger(n)) return send(res, 400, { error: "bad request" });
      const { fm, body } = readNote(file);
      let i = -1;
      const nb = body.replace(/^(\s*(?:[-*+]|\d+[.)]) +)\[( |x|X)\]/gm, (m, pre) => (++i === n ? `${pre}[${checked ? "x" : " "}]` : m));
      if (i < n) return send(res, 400, { error: "no such checkbox" });
      writeNote(file, fm, nb);
      return send(res, 200, { ok: true });
    }

    // Rename a ticket or finding: title, heading and file name together; links follow.
    if (p === "/api/note-rename" && req.method === "POST") {
      const { path: file, title } = await readBody(req);
      const isT = isTicketPath(file), isF = isFindingPath(file);
      if (!isT && !isF) return send(res, 400, { error: "not a note" });
      const name = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
      if (!name) return send(res, 400, { error: "名字是空的" });
      const { fm, body } = readNote(file);
      fmSet(fm, "title", yamlStr(name));
      const created = fmGet(fm, "created") || localDate(new Date());
      const stem = isT ? `${created} ${safeName(name)}` : `${created.slice(5)} ${safeName(name)}`;
      const dest = path.join(path.dirname(file), stem + ".md") === file ? file : uniqueFile(path.dirname(file), stem);
      writeNote(file, fm, withHeading(name, body));
      if (dest !== file) {
        fs.renameSync(file, dest);
        const t = readTriage() || {};
        let changed = false;
        for (const v of Object.values(t)) if (v.path === file) { v.path = dest; changed = true; }
        if (changed) writeTriage(t);
      }
      return send(res, 200, { ok: true, path: dest });
    }

    // Every finding, grouped by week folder, newest week first.
    if (p === "/api/findings") {
      const root = findingsRoot();
      const weeks = [];
      let dirs = [];
      try { dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort().reverse(); } catch {}
      for (const w of dirs) {
        const items = [];
        for (const f of fs.readdirSync(path.join(root, w)).filter((f) => f.endsWith(".md"))) {
          const full = path.join(root, w, f);
          try {
            const text = fs.readFileSync(full, "utf8");
            const fm = parseFrontmatter(text);
            const n = readNote(full);
            items.push({ path: full, title: unquote(fm.title) || f.slice(0, -3), created: fm.created || "", time: fm.time || "",
              folder: fm.folder ? fm.folder.replace(/^~/, HOME) : "", session: (noteSessions(n.fm)[0] || {}).id || null, conversation: unquote(fm.conversation) || "",
              drafting: fm.drafting === "true", draftError: unquote(fm.draft_error) || "", preview: n.body.slice(0, 1200) });
          } catch {}
        }
        items.sort((a, b) => (b.created + b.time).localeCompare(a.created + a.time));
        weeks.push({ week: w, items });
      }
      return send(res, 200, { root, weeks });
    }

    if (p === "/api/tickets") return send(res, 200, { root: ticketsRoot(), tickets: listTickets() });

    if (p === "/api/ticket-status" && req.method === "POST") {
      const { path: file, status } = await readBody(req);
      if (status !== "open" && status !== "done") return send(res, 400, { error: "bad status" });
      if (typeof file !== "string" || path.dirname(path.resolve(file)) !== ticketsRoot() || !file.endsWith(".md")) return send(res, 400, { error: "not a ticket" });
      let text = fs.readFileSync(file, "utf8");
      const m = text.match(/^---\n([\s\S]*?)\n---/);
      if (!m) return send(res, 400, { error: "no frontmatter" });
      let fm = m[1].split("\n").filter((l) => !/^(status|done):/.test(l));
      fm.splice(1, 0, `status: ${status}`);
      if (status === "done") fm.push(`done: ${localDate(new Date())}`);
      text = text.replace(m[0], "---\n" + fm.join("\n") + "\n---");
      fs.writeFileSync(file, text);
      // A finished ticket finishes all of its conversations.
      if (status === "done") {
        const t = readTriage() || {};
        for (const x of noteSessions(readNote(file).fm)) t[x.id] = { ...(t[x.id] || {}), action: "ticket", at: Date.now(), path: file };
        writeTriage(t);
      }
      return send(res, 200, { ok: true, sessions: noteSessions(readNote(file).fm).map((x) => x.id) });
    }

    if (p === "/api/notes") {
      const dir = safeDir(url.searchParams.get("path"));
      if (!dir) return send(res, 400, { error: "not a folder" });
      const tickets = listTickets().filter((t) => t.folder && inside(t.folder, dir));
      // Findings about this folder (or anything inside it), wherever their weekly folder is.
      const findings = [];
      for (const t of Object.values(readTriage() || {})) {
        if (t.action !== "findings" || !t.folder || !t.path) continue;
        if (!(t.folder === dir || t.folder.startsWith(dir + "/"))) continue;
        try {
          const text = fs.readFileSync(t.path, "utf8");
          const fm = parseFrontmatter(text);
          const n = readNote(t.path);
          findings.push({ path: t.path, title: unquote(fm.title) || path.basename(t.path, ".md"), created: fm.created || "", time: fm.time || "",
            folder: t.folder, week: path.basename(path.dirname(t.path)), session: (noteSessions(n.fm)[0] || {}).id || null,
            drafting: fm.drafting === "true", draftError: unquote(fm.draft_error) || "", preview: n.body.slice(0, 900) });
        } catch {}
      }
      findings.sort((a, b) => (b.created + b.time).localeCompare(a.created + a.time));
      return send(res, 200, { tickets, findings, findingsRoot: findingsRoot() });
    }

    if (p === "/api/ls") {
      const dir = safeDir(url.searchParams.get("path"));
      if (!dir) return send(res, 400, { error: "not a folder" });
      const hidden = url.searchParams.get("hidden") === "1";
      const rem = parseRemote(dir);
      if (rem) return send(res, 200, { path: dir, entries: await remoteLs(rem.r, rem.rp, hidden) });
      const out = [];
      for (const name of fs.readdirSync(dir)) {
        if (!hidden && name.startsWith(".")) continue;
        try {
          const full = path.join(dir, name);
          const lst = fs.lstatSync(full);
          if (lst.isSymbolicLink()) {
            // Symlinks: show what the target is, and say where it points.
            const link = fs.readlinkSync(full);
            let st = null; try { st = fs.statSync(full); } catch {}
            if (st) out.push({ name, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, birth: st.birthtimeMs || st.ctimeMs, link });
            else out.push({ name, isDir: false, size: 0, mtime: lst.mtimeMs, birth: lst.birthtimeMs || lst.ctimeMs, link, broken: true });
          } else out.push({ name, isDir: lst.isDirectory(), size: lst.size, mtime: lst.mtimeMs, birth: lst.birthtimeMs || lst.ctimeMs });
        } catch {}
      }
      out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
      return send(res, 200, { path: dir, entries: out });
    }

    if (p === "/api/assign" && req.method === "POST") {
      const { id, folder } = await readBody(req);
      if (typeof id !== "string" || !/^[\w-]+$/.test(id)) return send(res, 400, { error: "bad id" });
      const a = readAssign();
      if (folder === null) delete a[id];
      else { const d = safeDir(folder); if (!d) return send(res, 400, { error: "not a folder" }); a[id] = d; }
      writeAssign(a);
      // Filing a conversation into a folder counts as dealing with it.
      const t = readTriage() || {};
      if (folder !== null && (!t[id] || t[id].action === "baseline")) { t[id] = { action: "filed", at: Date.now(), folder: a[id] }; writeTriage(t); }
      if (folder === null && t[id] && t[id].action === "filed") { delete t[id]; writeTriage(t); }
      return send(res, 200, { ok: true });
    }

    if (p === "/api/open" && req.method === "POST") {
      const { target, reveal } = await readBody(req);
      const rem = parseRemote(target);
      if (rem) return send(res, 400, { error: `这在远程位置 ${rem.r.name} 上，不能在这台 Mac 上直接打开。可以用「终端」在那边看。` });
      if (typeof target !== "string" || !target.startsWith("/") || !fs.existsSync(target)) return send(res, 400, { error: "missing" });
      execFile("open", reveal ? ["-R", target] : [target], () => {});
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 500, { error: String(e.message || e) });
  }
});

// Terminals: one pty per websocket. Only this page (same origin + token) may connect.
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const origin = req.headers.origin || "";
  const okOrigin = origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
  if ((url.pathname !== "/pty" && url.pathname !== "/chat") || url.searchParams.get("t") !== TOKEN || !okOrigin) {
    socket.destroy();
    return;
  }
  if (url.pathname === "/chat") wss.handleUpgrade(req, socket, head, (ws) => chat.attach(ws, url.searchParams, { HOME, safeDir, cleanEnv, readChores, writeChores, recordLaunch }));
  else wss.handleUpgrade(req, socket, head, (ws) => startPty(ws, url.searchParams));
});

// If this server was itself started from inside a Claude session, its env says
// so; a fresh `claude` must not inherit that (it would think it is a child).
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC_BASE_URL$|AI_AGENT$)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function startPty(ws, params) {
  const shell = process.env.SHELL || "/bin/zsh";
  const mode = params.get("mode") || "new"; // new | resume | shell | chore | ticket | codex
  const id = params.get("id") || "";
  const okId = /^[0-9a-f-]{36}$/.test(id);
  let cwd = safeDir(params.get("cwd")) || HOME;
  let inner = null; // what to run before dropping to a shell; null = just a shell
  let prompt = null; // a first message for claude (ticket mode)
  let codexPrompt = null; // the same for codex, already placed in its command
  if (mode === "resume") {
    if (!okId) { ws.close(); return; }
    if (!safeDir(params.get("cwd"))) {
      // Claude finds a conversation by the folder it ran in; if that folder is gone it can't resume.
      inner = `printf '\\033[33m这个对话启动时所在的文件夹已经不存在了（多半是桌面 app 的临时文件夹），claude 无法从别处接着它。\\033[0m\\n'`;
    } else {
      inner = `claude --resume ${id} --permission-mode bypassPermissions`;
    }
  } else if (mode === "chore") {
    // "+ 杂事": in ~ like any other conversation; chores.json marks it as a chore.
    if (!okId) { ws.close(); return; }
    cwd = HOME;
    const c = readChores(); c[id] = true; writeChores(c);
    inner = `claude --session-id ${id} --permission-mode bypassPermissions`;
  } else if (mode === "shell") {
    inner = null;
  } else if (mode === "codex") {
    // A new Codex (OpenAI) conversation in the folder. Codex keeps its own records, so it
    // gets no status light and isn't indexed. kind=chore starts it in ~.
    if (params.get("kind") === "chore") cwd = HOME;
    inner = codexCmd();
  } else if (mode === "ticket") {
    // ▶ Start work: a fresh conversation seeded with the ticket, linked back to it.
    const file = params.get("path");
    if (!okId || !isTicketPath(file)) { ws.close(); return; }
    const { fm, body } = readNote(file);
    const folder = (fmGet(fm, "folder") || "").replace(/^~/, HOME);
    const target = safeDir(folder) || HOME;
    cwd = target;
    const codex = params.get("agent") === "codex";
    if (codex) {
      // Codex can't be linked to the ticket (it picks its own id), so nothing is recorded.
      const first = `请按这个 ticket 接着做，从"下一步"开始。` + (parseRemote(cwd) ? "" : `每完成一项，就把 ticket 文件里对应的 - [ ] 改成 - [x]。\nticket 文件：${file}`) + `\n\n${body}`;
      // The message goes inside codexCmd's if, so it's passed here rather than via prompt.
      if (parseRemote(cwd)) inner = codexCmd(shq(first));
      else { codexPrompt = first; inner = codexCmd('"$AF_PROMPT"'); }
    } else {
    const list = noteSessions(fm);
    const n = list.filter((x) => x.role === "work").length + 1;
    list.push({ id, role: "work", at: localDate(new Date()), n });
    setSessions(fm, list); writeNote(file, fm, body);
    const t = readTriage() || {}; t[id] = { action: "ticket", at: Date.now(), path: file }; writeTriage(t);
    prompt = parseRemote(cwd)
      // The ticket file lives on this Mac; Claude on the other machine can't tick its boxes.
      ? `请按这个 ticket 接着做，从"下一步"开始。\n\n${body}`
      : `请按这个 ticket 接着做，从"下一步"开始。每完成一项，就把 ticket 文件里对应的 - [ ] 改成 - [x]。\nticket 文件：${file}\n\n${body}`;
    inner = claudeInHome(id, parseRemote(target) ? parseRemote(target).rp : target, parseRemote(target) ? "~" : HOME);
    if (target !== HOME) recordLaunch(id, target);
    }
  } else if (mode === "new" && okId) {
    // A new conversation, started in ~ and pointed at the folder (see claudeInHome).
    const rem = parseRemote(cwd);
    inner = claudeInHome(id, rem ? rem.rp : cwd, rem ? "~" : HOME);
    if (cwd !== HOME) recordLaunch(id, cwd);
  } else {
    // A new conversation; with an id from the page, so its tab can show its status light.
    inner = `claude ${okId ? `--session-id ${id} ` : ""}--permission-mode bypassPermissions`;
  }

  const rem = parseRemote(cwd);
  const startInHome = mode === "chore" || (mode === "ticket" && params.get("agent") !== "codex") || (mode === "new" && okId);
  let file, args, extraEnv = {};
  if (rem) {
    // On a remote location: ssh in, go to the folder, run it in the login shell there.
    const run = inner ? `${inner}${prompt ? " " + shq(prompt) : ""}; exec "$SHELL" -l` : null;
    const remoteCmd = (startInHome ? "cd; " : `cd -- ${shq(rem.rp)} 2>/dev/null || cd; `) + (run ? `exec "$SHELL" -lc ${shq(run)}` : `exec "$SHELL" -l`);
    file = "ssh"; args = [...SSH_BASE, "-tt", rem.r.host, remoteCmd];
    cwd = HOME;
  } else {
    if (prompt || codexPrompt) extraEnv.AF_PROMPT = prompt || codexPrompt;
    const cmd = inner ? `${inner}${prompt ? ' "$AF_PROMPT"' : ""}; exec ${shell} -l` : `exec ${shell} -l`;
    file = shell; args = ["-l", "-c", cmd];
    if (startInHome) cwd = HOME;
  }
  const term = pty.spawn(file, args, {
    name: "xterm-256color",
    cols: Number(params.get("cols")) || 100,
    rows: Number(params.get("rows")) || 30,
    cwd,
    env: { ...cleanEnv(), ...extraEnv, TERM: "xterm-256color", COLORTERM: "truecolor" },
  });
  term.onData((d) => { try { ws.send(d); } catch {} });
  term.onExit(() => { try { ws.close(); } catch {} });
  ws.on("message", (raw) => {
    const s = raw.toString();
    if (s.startsWith("\x00resize:")) {
      const [c, r] = s.slice(8).split("x").map(Number);
      if (c > 0 && r > 0) term.resize(c, r);
      return;
    }
    term.write(s);
  });
  ws.on("close", () => { try { term.kill(); } catch {} });
}

// ---------- Plan usage (5-hour and weekly limits) ----------
// Written by ~/.agent-finder/statusline.sh from what Claude Code hands its status line.
function readUsage() {
  try {
    const u = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "usage.json"), "utf8"));
    return { at: u.at, five: u.rate_limits && u.rate_limits.five_hour || null, week: u.rate_limits && u.rate_limits.seven_day || null };
  } catch { return null; }
}

server.listen(PORT, "127.0.0.1", async () => {
  const link = `http://127.0.0.1:${PORT}/#t=${TOKEN}`;
  console.log(`Agent Finder indexing conversations...`);
  await refresh();
  dropBaseline();
  readConfig();
  console.log(`Indexed ${index.sessions.length} conversations.`);
  console.log(`Open: ${link}`);
  if (!process.env.NO_OPEN) execFile("open", [link], () => {});
  setInterval(refresh, 15000);
});
