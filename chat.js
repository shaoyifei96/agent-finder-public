// Chat mode: a Claude conversation run through the Claude Agent SDK instead of a terminal.
// The SDK starts the same `claude` program over pipes and writes the same conversation
// file, so a conversation can move between this and `claude --resume` in a terminal
// (but only one of them may run it at a time).
//
// One ChatSession per conversation id. It outlives the page's websocket: reloading the
// page reconnects to it, and Claude finishes what it was doing even if the tab closes.

let sdkP = null;
const sdk = () => (sdkP ||= import("@anthropic-ai/claude-agent-sdk"));

const sessions = new Map(); // id -> ChatSession

class ChatSession {
  constructor(id, opts) {
    this.id = id;
    this.opts = opts; // { cwd, resume, note, env }
    this.clients = new Set();
    this.queue = []; // user messages waiting for the generator
    this.wake = null;
    this.busy = false;
    this.partial = ""; // text Claude is writing right now (not yet in the log)
    this.tool = ""; // the tool call being written right now
    this.asks = new Map(); // request id -> { questions, resolve }
    this.ended = false;
    this.q = null;
    this.start();
  }

  emit(msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.clients) try { ws.send(s); } catch {}
  }

  hello(ws) {
    ws.send(JSON.stringify({
      t: "hello", busy: this.busy, partial: this.partial, tool: this.tool,
      asks: [...this.asks].map(([rid, a]) => ({ rid, questions: a.questions })),
    }));
  }

  async *input() {
    while (!this.ended) {
      if (this.queue.length) { yield this.queue.shift(); continue; }
      await new Promise((r) => (this.wake = r));
      this.wake = null;
    }
  }

  send(text) {
    if (this.ended) return;
    this.queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: this.id });
    this.busy = true;
    this.emit({ t: "busy", busy: true });
    if (this.wake) this.wake();
  }

  async start() {
    const { query } = await sdk();
    const o = this.opts;
    const options = {
      cwd: o.cwd,
      env: o.env,
      includePartialMessages: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      systemPrompt: { type: "preset", preset: "claude_code", ...(o.note ? { append: o.note } : {}) },
      ...(o.addDir ? { additionalDirectories: [o.addDir] } : {}),
      ...(o.resume ? { resume: this.id } : { sessionId: this.id }),
      // Questions (AskUserQuestion) go to the page; everything else is allowed, as in the terminal.
      canUseTool: (name, input, { signal }) => {
        if (name !== "AskUserQuestion") return Promise.resolve({ behavior: "allow", updatedInput: input });
        const rid = Math.random().toString(36).slice(2);
        return new Promise((resolve) => {
          this.asks.set(rid, { questions: input.questions || [], resolve: (answers) => {
            this.asks.delete(rid);
            this.emit({ t: "askdone", rid });
            resolve(answers ? { behavior: "allow", updatedInput: { ...input, answers } } : { behavior: "deny", message: "The user dismissed the question." });
          } });
          this.emit({ t: "ask", rid, questions: input.questions || [] });
          if (signal) signal.addEventListener("abort", () => { const a = this.asks.get(rid); if (a) a.resolve(null); });
        });
      },
    };
    try {
      this.q = query({ prompt: this.input(), options });
      for await (const m of this.q) this.handle(m);
    } catch (e) {
      this.emit({ t: "error", msg: String(e && e.message || e).slice(0, 400) });
    }
    this.finish();
  }

  handle(m) {
    if (m.type === "stream_event") {
      const e = m.event;
      if (m.parent_tool_use_id) return; // a subagent's own stream
      if (e.type === "content_block_start") {
        const b = e.content_block;
        if (b.type === "text") { this.partial = ""; this.tool = ""; this.emit({ t: "partial", text: "" }); }
        else if (b.type === "tool_use") { this.tool = b.name; this.emit({ t: "tool", name: b.name }); }
      } else if (e.type === "content_block_delta" && e.delta.type === "text_delta") {
        this.partial += e.delta.text;
        this.emit({ t: "delta", d: e.delta.text });
      }
      return;
    }
    if (m.type === "assistant" && !m.parent_tool_use_id) {
      // A whole message is now in the log; the page reads it from there.
      this.partial = ""; this.tool = "";
      this.emit({ t: "logged" });
      return;
    }
    if (m.type === "user" && !m.parent_tool_use_id) { this.emit({ t: "logged" }); return; }
    if (m.type === "result") {
      this.partial = ""; this.tool = "";
      if (!this.queue.length) this.busy = false;
      // Stopping it yourself ends the turn as an "error"; that's not worth a warning.
      const err = m.is_error && !this.interrupting ? (m.result || m.subtype || "").slice(0, 400) : null;
      this.interrupting = false;
      this.emit({ t: "result", busy: this.busy, error: err });
      if (!this.clients.size && !this.busy) this.close();
      return;
    }
    if (m.type === "system" && m.subtype === "compact_boundary") this.emit({ t: "logged" });
  }

  answer(rid, answers) { const a = this.asks.get(rid); if (a) a.resolve(answers); }
  async interrupt() {
    if (!this.busy) return;
    this.interrupting = true;
    for (const a of [...this.asks.values()]) a.resolve(null);
    try { await this.q.interrupt(); } catch {}
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    for (const a of [...this.asks.values()]) a.resolve(null);
    if (this.wake) this.wake();
    try { this.q && this.q.close(); } catch {}
  }

  finish() {
    this.ended = true;
    this.busy = false;
    sessions.delete(this.id);
    this.emit({ t: "ended" });
    for (const ws of this.clients) try { ws.close(); } catch {}
    if (this.onEnd) this.onEnd();
  }
}

// ws: a connected websocket. params: the URL's search params. ctx: helpers from server.js.
function attach(ws, params, ctx) {
  const id = params.get("id") || "";
  if (!/^[0-9a-f-]{36}$/.test(id)) { ws.close(); return; }
  let s = sessions.get(id);
  if (!s) {
    const mode = params.get("mode") || "resume"; // resume | new | chore
    let cwd = ctx.safeDir(params.get("cwd")) || ctx.HOME;
    let note = null, addDir = null;
    if (mode === "resume") {
      if (!ctx.safeDir(params.get("cwd"))) { ws.send(JSON.stringify({ t: "error", msg: "这个对话启动时所在的文件夹已经不存在了，没法接着它。" })); ws.close(); return; }
    } else {
      // New conversations start in ~ and are pointed at the folder (as in the terminal).
      if (mode === "chore") { const c = ctx.readChores(); c[id] = true; ctx.writeChores(c); }
      else if (cwd !== ctx.HOME) {
        addDir = cwd;
        note = `The user opened this conversation from ${cwd} in Agent Finder. Treat that folder as the working folder: ` +
          `read its CLAUDE.md (and any in the folders between it and the home folder) before starting, and use paths under it.`;
        ctx.recordLaunch(id, cwd);
      }
      cwd = ctx.HOME;
    }
    s = new ChatSession(id, { cwd, resume: mode === "resume", note, addDir, env: ctx.cleanEnv() });
    sessions.set(id, s);
  }
  s.clients.add(ws);
  s.hello(ws);
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.t === "send" && typeof m.text === "string" && m.text.trim()) s.send(m.text);
    else if (m.t === "answer") s.answer(m.rid, m.answers && typeof m.answers === "object" ? m.answers : null);
    else if (m.t === "interrupt") s.interrupt();
    else if (m.t === "stop") {
      // Hand the conversation back to a terminal: end this process, then say so.
      if (s.ended) { try { ws.send(JSON.stringify({ t: "ended" })); } catch {} return; }
      s.close();
    }
  });
  ws.on("close", () => {
    s.clients.delete(ws);
    if (!s.clients.size && !s.busy) s.close();
  });
}

const isRunning = (id) => sessions.has(id);
function stopAll() { for (const s of sessions.values()) s.close(); }

module.exports = { attach, isRunning, stopAll };
