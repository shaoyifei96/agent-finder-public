// Reads Claude Code session logs (~/.claude/projects) and works out, for each
// session, which folders it actually touched and where its "focus" is.
const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

const HOME = os.homedir();
const PROJECTS = path.join(HOME, ".claude", "projects");
const CACHE_DIR = path.join(HOME, ".agent-finder");
// A dev build (AF_CHANNEL=dev) keeps its own index cache, so it can change the cache
// format without fighting the release build over the same file. Everything else is shared.
const CACHE_NAME = process.env.AF_CHANNEL === "dev" ? "index-cache-dev.json" : "index-cache.json";
const CACHE_FILE = path.join(CACHE_DIR, CACHE_NAME);
const CACHE_VERSION = 13;

// Where a set of logs came from. The local machine by default; a remote location
// (see server.js) has its own home folder, and its paths are shown under a prefix
// like "/@lambda" so they never mix with this Mac's paths.
const LOCAL = { name: null, home: HOME, prefix: "", local: true };

// Paths that say nothing about what the user is working on.
const IGNORE_PREFIXES = [
  path.join(HOME, ".claude"),
  path.join(HOME, ".agent-finder"),
  path.join(HOME, "Library"),
  "/private", "/tmp", "/var", "/opt", "/usr", "/bin", "/sbin", "/etc",
  "/System", "/Library", "/Applications", "/dev", "/proc",
];

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read"]);
const SEARCH_TOOLS = new Set(["Glob", "Grep", "LS"]);

const REMOTE_IGNORE = ["/tmp", "/var", "/opt", "/usr", "/bin", "/sbin", "/etc", "/dev", "/proc", "/sys", "/run", "/snap", "/boot", "/lib", "/lib64"];

function ignored(p, ctx = LOCAL) {
  const home = ctx.home;
  if (!p || !p.startsWith("/")) return true;
  if (p === home || p === "/") return true;
  if (/[$*?{}\[\]]/.test(p)) return true; // shell variables and globs ([Rr]esearch*), not real paths
  // Hidden folders in home (~/.cache, ~/.local, ...) are tooling, not work.
  if (p.startsWith(home + "/") && p.slice(home.length + 1).split("/").some((c) => c.startsWith("."))) return true;
  const pre = ctx.local ? IGNORE_PREFIXES : REMOTE_IGNORE;
  return pre.some((x) => p === x || p.startsWith(x + "/"));
}

function expand(p, cwd, ctx = LOCAL) {
  if (!p || typeof p !== "string") return null;
  p = p.trim().replace(/^["']|["']$/g, "");
  if (p.startsWith("~/")) p = path.join(ctx.home, p.slice(2));
  else if (p === "~") p = ctx.home;
  else if (!p.startsWith("/")) {
    if (!cwd) return null;
    p = path.resolve(cwd, p);
  }
  return path.normalize(p).replace(/\/+$/, "") || "/";
}

// A path that points at a file counts toward its folder.
const dirCache = new Map();
// macOS ignores case in paths, so "~/Documents/Research" and "~/Documents/research"
// are one folder. Use the spelling that is actually on disk; keep the rest if it's gone.
const caseCache = new Map();
function trueCase(p) {
  if (caseCache.has(p)) return caseCache.get(p);
  let out = p;
  try { out = fs.realpathSync.native(p); } catch {
    const parentDir = path.dirname(p);
    if (parentDir !== p) { const fixed = trueCase(parentDir); out = path.join(fixed, path.basename(p)); }
  }
  caseCache.set(p, out);
  return out;
}

function folderOf(p, ctx = LOCAL) {
  // Remote files can't be checked from here: guess from the name.
  if (!ctx.local) return /\.[A-Za-z0-9]{1,8}$/.test(path.basename(p)) ? path.dirname(p) : p;
  if (dirCache.has(p)) return dirCache.get(p);
  let out;
  try {
    out = fs.statSync(p).isDirectory() ? p : path.dirname(p);
  } catch {
    // Gone or never existed: guess from whether it looks like a file name.
    out = /\.[A-Za-z0-9]{1,8}$/.test(path.basename(p)) ? path.dirname(p) : p;
  }
  dirCache.set(p, out);
  return out;
}

const ABS_PATH_RE = /(?:^|[\s"'=(:])((?:~|\/Users|\/home)\/[^\s"'`;|&<>()$*?]+)/g;
const CD_RE = /(?:^|[;&|]\s*|\n\s*)cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;

const QUOTED_PATH_RE = /"((?:~|\/Users|\/home)\/[^"\n]+)"|'((?:~|\/Users|\/home)\/[^'\n]+)'/g;
const ESCAPED_PATH_RE = /((?:~|\/Users|\/home)\/(?:\\ |[^\s"'`;|&<>()$*?])+)/g;

function pathsFromBash(cmd, cwd, ctx = LOCAL) {
  const out = [];
  if (typeof cmd !== "string") return out;
  // Quoted paths may contain spaces ("~/Documents/Obsidian Vault/x.md").
  for (const m of cmd.matchAll(QUOTED_PATH_RE)) out.push(expand(m[1] || m[2], cwd, ctx));
  cmd = cmd.replace(QUOTED_PATH_RE, " ");
  // Backslash-escaped spaces: ~/Documents/Obsidian\ Vault
  for (const m of cmd.matchAll(ESCAPED_PATH_RE)) if (m[1].includes("\\ ")) out.push(expand(m[1].replace(/\\ /g, " "), cwd, ctx));
  cmd = cmd.replace(ESCAPED_PATH_RE, (s) => (s.includes("\\ ") ? " " : s));
  for (const m of cmd.matchAll(ABS_PATH_RE)) out.push(expand(m[1], cwd, ctx));
  for (const m of cmd.matchAll(CD_RE)) if (!m[1].startsWith("~/") && !m[1].startsWith("/")) out.push(expand(m[1], cwd, ctx));
  return out.filter(Boolean);
}

function firstText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const c of content) if (c && c.type === "text" && c.text) return c.text;
  }
  return "";
}

function allText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((c) => c && c.type === "text" && c.text).map((c) => c.text).join("\n") : "";
}

function cleanPrompt(t) {
  return t
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function setRecap(s, text, ts) {
  text = (text || "").trim();
  if (!text) return;
  const t = Date.parse(ts) || 0;
  if (s.recapAt && t < s.recapAt) return;
  s.recap = text; s.recapAt = t;
}

async function scanFile(file, s, isSub, ctx = LOCAL) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    // Most lines are bookkeeping; skip them before paying for JSON.parse.
    if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"') &&
        !line.includes("-title") && !line.includes('"agent-name"') && !line.includes('"relocated"') &&
        !line.includes('"away_summary"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    // A fork starts with a copy of the original conversation, and the copied lines keep
    // the original's id. Remember where it came from; don't count those lines as its own.
    const copied = !isSub && d.sessionId && d.sessionId !== s.id;
    if (copied && !s.turns && !s.forkedFrom) s.forkedFrom = d.sessionId;
    // When the context runs out, the app continues in a new file whose first message is a
    // summary naming the old file: same conversation, continued.
    if (!isSub && d.isCompactSummary && !s.continues) {
      const m = (firstText(d.message && d.message.content) || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/);
      if (m && m[1] !== s.id) s.continues = m[1];
    }
    if (d.timestamp && !copied) {
      const t = Date.parse(d.timestamp);
      if (!isSub && t) {
        if (!s.start || t < s.start) s.start = t;
        if (!s.end || t > s.end) s.end = t;
      }
    }
    if (d.cwd && !isSub) { s.cwd = d.cwd; if (!s.firstCwd) s.firstCwd = d.cwd; }
    if (d.type === "relocated" && d.relocatedCwd && !isSub) s.cwd = d.relocatedCwd;
    if (d.type === "custom-title" && d.customTitle && !isSub) s.title = d.customTitle;
    if (d.type === "ai-title" && d.title && !isSub && !s.title) s.title = d.title;
    if (d.type === "agent-name" && d.agentName && !isSub) s.agentName = d.agentName;
    // Claude Code's own recap ("※ recap" when you come back to a session).
    if (d.type === "system" && d.subtype === "away_summary" && !isSub && !copied && typeof d.content === "string") {
      setRecap(s, d.content.replace(/\s*\(disable recaps in \/config\)\s*$/, ""), d.timestamp);
    }
    const msg = d.message;
    if (!msg) continue;
    // How the last turn ended: "end" = Claude finished and is waiting for you,
    // "tool" = it asked to run a tool, "work" = you (or a tool result) just spoke.
    if (!isSub && !copied && !d.isMeta && !d.isSidechain && (d.type === "user" || d.type === "assistant")) {
      const kinds = Array.isArray(msg.content) ? msg.content.map((c) => c && c.type) : ["text"];
      if (d.type === "assistant") {
        if (kinds.includes("tool_use")) s.lastState = "tool";
        else if (msg.stop_reason === "end_turn" || msg.stop_reason === "stop_sequence") s.lastState = "end";
      } else {
        const t = firstText(msg.content);
        s.lastState = typeof t === "string" && t.startsWith("[Request interrupted") ? "end" : "work";
      }
    }
    if (d.type === "user" && !isSub && !copied && !d.isMeta && !d.isCompactSummary) {
      const raw = firstText(msg.content);
      // Runs of a Claude scheduled task open with this tag; they're left out of the index.
      if (!s.turns && /^\s*<scheduled-task[\s>]/.test(allText(msg.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ""))) s.scheduled = true;
      const t = cleanPrompt(raw);
      if (t && !t.startsWith("Caveat:") && !t.startsWith("[Request interrupted")) {
        if (!s.firstPrompt) s.firstPrompt = t.slice(0, 300);
        s.lastPrompt = t.slice(0, 300);
        s.lastPromptAt = Date.parse(d.timestamp) || s.lastPromptAt;
        s.turns = (s.turns || 0) + 1;
      }
    }
    if (d.type === "assistant" && Array.isArray(msg.content)) {
      const cwd = d.cwd || s.cwd;
      for (const c of msg.content) {
        if (!c || c.type !== "tool_use") continue;
        const inp = c.input || {};
        const name = c.name || "";
        // The desktop app's end-of-turn recap (the "next step" box).
        if (name === "mcp__ccd_turn__wrap_up" && !isSub && !copied && typeof inp.recap === "string") setRecap(s, inp.recap, d.timestamp);
        let hits = [];
        let w = 1;
        if (WRITE_TOOLS.has(name)) { hits = [expand(inp.file_path || inp.notebook_path, cwd, ctx)]; w = 4; }
        else if (READ_TOOLS.has(name)) { hits = [expand(inp.file_path, cwd, ctx)]; w = 1.5; }
        else if (SEARCH_TOOLS.has(name)) { hits = [expand(inp.path, cwd, ctx)]; w = 1; }
        else if (name === "Bash") { hits = pathsFromBash(inp.command, cwd, ctx); w = 1; }
        else if (name === "mcp__ccd_directory__change_directory") { hits = [expand(inp.path, cwd, ctx)]; w = 3; }
        for (let h of hits) {
          if (!h) continue;
          if (ctx.local) h = trueCase(h);
          if (ignored(h, ctx)) continue;
          const f = folderOf(h, ctx);
          if (ignored(f, ctx)) continue;
          s.touch[f] = (s.touch[f] || 0) + w;
          if (w >= 4) s.writes[f] = (s.writes[f] || 0) + 1;
          // Individual files too (bit 1 = read/seen, bit 2 = written), capped per conversation.
          if (f !== h && (s.files[h] || Object.keys(s.files).length < 300)) s.files[h] = (s.files[h] || 0) | (w >= 4 ? 2 : 1);
        }
      }
    }
  }
}

// Focus: the deepest folder that holds most of the session's weighted activity.
function computeFocus(touch, home = HOME) {
  const total = Object.values(touch).reduce((a, b) => a + b, 0);
  if (!total) return null;
  const sub = {};
  for (const [f, w] of Object.entries(touch)) {
    let p = f;
    while (p && p !== "/" && p !== home) {
      sub[p] = (sub[p] || 0) + w;
      p = path.dirname(p);
    }
  }
  let best = null;
  for (const [f, w] of Object.entries(sub)) {
    if (w / total < 0.6) continue;
    if (!best || f.length > best.length) best = f;
  }
  return best;
}

function loadCache(file = CACHE_FILE) {
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (c.v === CACHE_VERSION) return c.files || {};
  } catch {}
  return {};
}

function saveCache(files, file = CACHE_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: CACHE_VERSION, files }));
}

function statSig(file) {
  const st = fs.statSync(file);
  return { mtime: st.mtimeMs, size: st.size };
}

// Put a remote location's prefix in front of every path a session recorded.
function prefixSession(s, ctx) {
  if (!ctx.prefix) return s;
  const pre = (p) => (p && p.startsWith("/") ? ctx.prefix + p : p);
  const remap = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [pre(k), v]));
  s.touch = remap(s.touch); s.writes = remap(s.writes); s.files = remap(s.files);
  s.focus = pre(s.focus); s.cwd = pre(s.cwd); s.firstCwd = pre(s.firstCwd);
  s.host = ctx.name;
  return s;
}

// opts: { projects, cacheFile, ctx } to index a remote location's mirrored logs.
async function buildIndex(onProgress, opts = {}) {
  const ctx = opts.ctx || LOCAL;
  const projects = opts.projects || PROJECTS;
  const cacheFile = opts.cacheFile || CACHE_FILE;
  const cache = loadCache(cacheFile);
  const next = {};
  let projectDirs = [];
  try { projectDirs = fs.readdirSync(projects); } catch { return { sessions: [] }; }
  const jobs = [];
  for (const pd of projectDirs) {
    const dir = path.join(projects, pd);
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const e of entries) if (e.endsWith(".jsonl")) jobs.push({ dir, file: path.join(dir, e), id: e.slice(0, -6) });
  }
  let done = 0;
  for (const job of jobs) {
    const subDir = path.join(job.dir, job.id, "subagents");
    let subs = [];
    try { subs = fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(subDir, f)); } catch {}
    const sig = [job.file, ...subs].map((f) => { try { const s = statSig(f); return `${s.mtime}:${s.size}`; } catch { return "x"; } }).join("|");
    const cached = cache[job.file];
    if (cached && cached.sig === sig) { next[job.file] = cached; done++; continue; }
    const s = { id: job.id, file: job.file, touch: {}, writes: {}, files: {} };
    try {
      await scanFile(job.file, s, false, ctx);
      for (const sf of subs) await scanFile(sf, s, true, ctx);
    } catch (e) { /* unreadable file: keep what we got */ }
    s.focus = computeFocus(s.touch, ctx.home);
    s.focusFrom = s.focus ? "files" : null;
    // A chat that touched no files still belongs where it was started, if that
    // was a real folder (not home, not a throwaway workspace).
    if (!s.focus && s.cwd && !ignored(s.cwd, ctx) && (!ctx.local || fs.existsSync(s.cwd))) { s.focus = s.cwd; s.focusFrom = "cwd"; }
    prefixSession(s, ctx);
    s.mtime = statSig(job.file).mtime;
    next[job.file] = { sig, s };
    done++;
    if (onProgress && done % 10 === 0) onProgress(done, jobs.length);
  }
  saveCache(next, cacheFile);
  const sessions = Object.values(next).map((x) => x.s).filter((s) => !s.scheduled && (s.turns || Object.keys(s.touch).length));
  return { sessions };
}

module.exports = { buildIndex, computeFocus, HOME, ignored, CACHE_NAME };

if (require.main === module) {
  (async () => {
    const t0 = Date.now();
    const { sessions } = await buildIndex((d, n) => process.stderr.write(`\r${d}/${n}`));
    console.error(`\nindexed ${sessions.length} sessions in ${Date.now() - t0}ms`);
    const byFocus = {};
    for (const s of sessions) byFocus[s.focus || "(none)"] = (byFocus[s.focus || "(none)"] || 0) + 1;
    console.log(Object.entries(byFocus).sort((a, b) => b[1] - a[1]).slice(0, 30));
    for (const s of sessions.sort((a, b) => b.end - a.end).slice(0, 12))
      console.log(new Date(s.end).toISOString().slice(0, 16), "|", (s.title || s.agentName || s.firstPrompt || "").slice(0, 50), "|", s.focus);
  })();
}
