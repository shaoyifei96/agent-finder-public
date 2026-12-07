/* Agent Finder UI: folder tree with conversation badges, a folder view, daily triage, and terminals. */
(() => {
  const UNFILED = "::unfiled";
  const PENDING = "::pending";
  const FINDINGS = "::findings";
  const TICKETS = "::tickets";
  const RUNNING = "::running";
  const CHORES = "::chores";
  const OTHER = "::other";
  const token = (() => {
    const m = location.hash.match(/t=([0-9a-f]+)/);
    try {
      if (m) { sessionStorage.setItem("af-token", m[1]); history.replaceState(null, "", "/"); return m[1]; }
      return sessionStorage.getItem("af-token") || "";
    } catch { return m ? m[1] : ""; }
  })();

  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  const state = {
    home: "", roots: [], remotes: [], all: [], sessions: [], byId: new Map(), today: 0, notes: {},
    sub: new Map(), direct: new Map(), lightSub: new Map(), lightDirect: new Map(), leftSub: new Map(), touchSub: new Set(), noteSub: new Map(), ticketSub: new Map(), findingSub: new Map(),
    fileTouch: new Map(), triageId: null, seen: pref("seen", {}),
    expanded: new Set(), selected: null, selFile: false, query: "",
    activeOnly: pref("activeOnly", false), showAll: false, lsCache: new Map(),
    sort: pref("sort", { key: "name", dir: 1 }),
  };

  function pref(k, dflt) { try { const v = localStorage.getItem("af-" + k); return v == null ? dflt : JSON.parse(v); } catch { return dflt; } }
  function setPref(k, v) { try { localStorage.setItem("af-" + k, JSON.stringify(v)); } catch {} }

  const SORTS = { name: "名称", mtime: "最近修改", birth: "最近添加", size: "大小" };
  // Sort keys for a folder's entries; folders stay above files like Finder does.
  function cmpEntries(a, b) {
    const { key, dir } = state.sort;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let r;
    if (key === "name") r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    else r = (a[key] || 0) - (b[key] || 0);
    if (key !== "name") r = -r; // newest / biggest first
    return (r || a.name.localeCompare(b.name)) * dir;
  }

  async function lsOf(p) {
    let ls = state.lsCache.get(p);
    if (!ls) {
      try { ls = (await api("/api/ls?path=" + encodeURIComponent(p))).entries; } catch { ls = []; }
      state.lsCache.set(p, ls);
    }
    return ls;
  }

  // The listing entry for a path (from its parent's cached listing), e.g. to see if it's a symlink.
  const entryOf = (f) => (state.lsCache.get(parent(f)) || []).find((e) => e.name === base(f)) || null;
  // A small ↪ after a symlink's name; hover shows where it points.
  function linkMark(e) {
    if (!e || !e.link) return null;
    const m = el("span", "linkmark" + (e.broken ? " broken" : ""), e.broken ? "↪ 断开" : "↪");
    m.title = (e.broken ? "断开的符号链接（指向的东西不存在）\n" : "符号链接\n") + "→ " + e.link;
    return m;
  }

  // Order full paths under folder p by the current sort, using what the disk says about them.
  function sortPaths(p, paths, isDir) {
    const meta = new Map((state.lsCache.get(p) || []).map((e) => [e.name, e]));
    return paths
      .map((f) => meta.get(base(f)) || { name: base(f), isDir, mtime: 0, birth: 0, size: 0 })
      .map((e, i) => ({ ...e, isDir, full: paths[i] }))
      .sort(cmpEntries)
      .map((e) => e.full);
  }

  async function api(p, body) {
    const r = await fetch(p, {
      method: body ? "POST" : "GET",
      headers: { "x-token": token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 403) throw new Error("访问令牌不对（服务器可能换了令牌）。请用终端里 Agent Finder 打印的 Open: 链接重新打开。");
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    return r.json();
  }

  const eff = (s) => s.assigned || s.focus;
  // Where a conversation started: the folder clicked in Agent Finder, else the folder
  // claude was started in (unless that's just the home folder).
  // Only folders the tree shows count (not the desktop app's hidden scratch folders).
  const origin = (s) => { const o = s.launchedFrom || (s.cwd && s.cwd !== homeOf(s.cwd) ? s.cwd : null); return o && inRoots(o) && !o.includes("/Library/") ? o : null; };
  // An open conversation whose focus wandered out of the folder it started in (you
  // didn't move it there yourself). Its light moved too; the start folder keeps a ↗ trail.
  const drifted = (s) => { const o = origin(s), f = eff(s); return !s.assigned && !s.chore && !!o && !!f && !inTree(f, o); };
  const parent = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
  const base = (p) => p.slice(p.lastIndexOf("/") + 1) || p;
  // Remote locations: their paths look like "/@lambda/home/me/x" and are shown as "lambda:~/x".
  const isRemote = (p) => typeof p === "string" && p.startsWith("/@");
  const remoteOf = (p) => (isRemote(p) ? state.remotes.find((r) => p === r.prefix || p.startsWith(r.prefix + "/")) || null : null);
  const homeOf = (p) => { const r = remoteOf(p); return r ? r.home : state.home; };
  const tilde = (p) => {
    if (!p) return p;
    const r = remoteOf(p);
    if (r) return r.name + ":" + (r.home && (p === r.home || p.startsWith(r.home + "/")) ? "~" + p.slice(r.home.length) : p.slice(r.prefix.length) || "/");
    return p.startsWith(state.home) ? "~" + p.slice(state.home.length) : p;
  };
  // "lambda:~/x" or "~/x" typed back into a folder field -> a full path.
  const untilde = (f) => {
    const m = f.match(/^([\w.-]+):(.*)$/);
    const r = m && state.remotes.find((x) => x.name === m[1]);
    if (r) { const rest = m[2] || "/"; return rest.startsWith("~") ? (r.home || r.prefix) + rest.slice(1) : r.prefix + rest; }
    return f.startsWith("~") ? state.home + f.slice(1) : f;
  };
  // Open a file or folder with this Mac's apps; remote ones can't be.
  const openPath = (target, reveal) => isRemote(target)
    ? flash("这在远程位置 " + (remoteOf(target) || { name: "?" }).name + " 上，不能在这台 Mac 上打开。可以点「终端」在那边看。")
    : api("/api/open", reveal ? { target, reveal: true } : { target });
  const inTree = (f, root) => f === root || f.startsWith(root + "/");
  const inRoots = (f) => state.roots.some((r) => inTree(f, r));
  // Focused somewhere outside the folders the tree shows.
  const elsewhere = (s) => !s.chore && eff(s) && !inRoots(eff(s));

  // Status light. Blinking green: Claude is working. Yellow: your turn (it finished,
  // or is asking you something) and you haven't looked yet. Solid green: open, nothing new.
  // Purple: the conversation selected in the terminal pane on the right (wins, so you can spot it).
  const RANK = { view: 4, viewwork: 4, attn: 3, work: 2, open: 1 };
  function light(s) {
    const termOpen = terms.some((t) => t.sessionId === s.id);
    if (!s.active && !termOpen) return null;
    if (viewing(s.id)) return s.active && !s.turnOver ? "viewwork" : "view";
    if (!s.turnOver) return s.active ? "work" : "open";
    return (state.seen[s.id] || 0) >= (s.end || 0) ? "open" : "attn";
  }
  const LIGHT_TITLE = { view: "右边终端里选中的对话", viewwork: "右边终端里选中的对话（Claude 正在干活）", work: "Claude 正在干活", attn: "轮到你了（做完了或在问你），还没看", open: "开着，没有新动静" };
  const isView = (l) => l === "view" || l === "viewwork";
  // A purple dot on its own (no number) for the conversation selected on the right.
  function viewDot(l, ring, title) {
    const r = el("span", "running"); r.append(el("span", LIGHT_CLS[l] + (ring ? " ring" : ""))); r.title = title; return r;
  }
  // Lights for a list of conversations: the purple one alone, then the rest by most urgent color.
  function listLights(list, title) {
    const lit = list.map(light).filter(Boolean);
    const out = [];
    const v = lit.find(isView); if (v) out.push(viewDot(v, false, "右边终端里选中的对话"));
    const rest = lit.filter((l) => !isView(l));
    if (rest.length) {
      const best = rest.sort((a, b) => RANK[b] - RANK[a])[0];
      const r = el("span", "running"); r.append(el("span", LIGHT_CLS[best]), String(rest.length)); r.title = title(rest.length); out.push(r);
    }
    return out;
  }
  const LIGHT_CLS = { view: "dot view", viewwork: "dot view blink", work: "dot blink", attn: "dot attn", open: "dot" };
  function dotFor(s) {
    const l = light(s);
    if (!l) return null;
    const d = el("span", LIGHT_CLS[l]); d.title = LIGHT_TITLE[l]; return d;
  }
  // The conversation in the selected terminal tab, while the terminal pane is open.
  const viewing = (id) => !!id && !!activeTerm && activeTerm.sessionId === id && !$("#terms").classList.contains("hidden");
  function markSeen(id) {
    if (!id) return;
    state.seen[id] = Date.now();
    const cut = Date.now() - 14 * 86400000;
    for (const [k, v] of Object.entries(state.seen)) if (v < cut) delete state.seen[k];
    setPref("seen", state.seen);
  }
  // Finished before today and nobody has decided what to do with it yet.
  // Recent = ended within the last 24 hours. Older than that, after the cutoff
  // date, and nobody decided what to do with it yet = pending (red).
  const recentStart = () => state.today; // start of the current day (5am by default)
  // Judged by when the conversation STARTED, so picking an old one back up doesn't
  // move it out of pending; only dealing with it (ticket / findings / file / dismiss) does.
  const started = (s) => s.start || s.end || 0;
  const pending = (s) => !s.continuedIn && !s.triage && started(s) < recentStart() && started(s) >= state.cutoffMs;
  // What the 待处理 list shows: pending ones you're not in the middle of. A resumed old
  // conversation sits under 进行中 while it's going, and comes back here once it's quiet.
  const inPending = (s) => pending(s) && !s.active;
  // Turned into a ticket or findings, or dismissed: that conversation is finished, so it
  // leaves the normal views (the ticket / finding keeps a link back to it). It only comes
  // back if you chat in it again afterwards (except "不用管"), and it's always there under "显示全部历史".
  // "不用管" stays gone even if you chat in it again; only "显示全部历史" shows it.
  const closed = (s) => !!s.triage && (s.triage.action === "dismissed" ||
    (["ticket", "findings"].includes(s.triage.action) && !((s.end || 0) > (s.triage.at || 0) + 60000)));
  const visible = (s) => state.showAll || (!s.continuedIn &&!closed(s) && (s.active || started(s) >= recentStart() || pending(s)));

  function ago(t) {
    if (!t) return "";
    const s = (Date.now() - t) / 1000;
    if (s < 90) return "刚刚";
    if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`;
    return new Date(t).toLocaleDateString();
  }

  function addUp(map, f, n = 1) {
    let p = f;
    while (true) {
      map.set(p, (map.get(p) || 0) + n);
      if (p === homeOf(p) || p === "/" || !p.includes("/")) break;
      p = parent(p);
    }
  }

  function rebuildCounts() {
    state.sub.clear(); state.direct.clear(); state.lightSub.clear(); state.lightDirect.clear(); state.leftSub.clear(); state.touchSub.clear(); state.noteSub.clear(); state.ticketSub.clear(); state.findingSub.clear(); state.fileTouch.clear();
    for (const s of state.sessions) {
      for (const [fp, flag] of s.files || []) {
        const e = state.fileTouch.get(fp) || { n: 0, wrote: false, ids: [] };
        e.n++; e.wrote = e.wrote || !!(flag & 2); e.ids.push(s.id);
        state.fileTouch.set(fp, e);
      }
      for (const t of s.touchedAll) {
        let p = t;
        while (p.startsWith(homeOf(p) + "/") && !state.touchSub.has(p)) { state.touchSub.add(p); p = parent(p); }
      }
      const f = eff(s);
      if (!f) continue;
      state.direct.set(f, (state.direct.get(f) || 0) + 1);
      addUp(state.sub, f);
      const l = light(s);
      if (l) {
        // The purple one (selected on the right) is kept apart, so it doesn't swallow the others' color.
        const bump = (map, p) => {
          const e = map.get(p) || { n: 0, best: null, view: null };
          if (isView(l)) e.view = l;
          else { e.n++; if (!e.best || RANK[l] > RANK[e.best]) e.best = l; }
          map.set(p, e);
        };
        bump(state.lightDirect, f);
        let p = f;
        while (true) { bump(state.lightSub, p); if (p === homeOf(p) || p === "/" || !p.includes("/")) break; p = parent(p); }
        // ↗ trail: on the start folder and its parents, up to where the light is visible again.
        if (drifted(s)) {
          let q = origin(s);
          while (!inTree(f, q)) {
            const list = state.leftSub.get(q) || []; list.push(s); state.leftSub.set(q, list);
            if (q === homeOf(q) || q === "/" || !q.includes("/")) break;
            q = parent(q);
          }
        }
      }
    }
    for (const [f, n] of Object.entries(state.notes)) {
      addUp(state.noteSub, f, n.tickets + n.findings); // any note: keeps the folder in the tree
      if (n.tickets) addUp(state.ticketSub, f, n.tickets);
      if (n.findings) addUp(state.findingSub, f, n.findings);
    }
  }

  async function load(refresh) {
    const d = await api("/api/index" + (refresh ? "?refresh=1" : ""));
    state.lsCache.clear(); // pick up files added, renamed or deleted since last look
    state.today = d.today; state.now = d.now; state.cutoff = d.cutoff; state.cutoffMs = d.cutoffMs;
    state.notes = d.notes || {};
    state.openTickets = d.openTickets || 0;
    if (d.roots) state.roots = d.roots;
    if (d.remotes) state.remotes = d.remotes;
    // The conversation in the terminal you're looking at counts as seen.
    if (activeTerm && viewing(activeTerm.sessionId)) markSeen(activeTerm.sessionId);
    state.all = d.sessions.sort((a, b) => (b.end || 0) - (a.end || 0));
    state.byId = new Map(state.all.map((s) => [s.id, s]));
    state.sessions = state.all.filter(visible);
    rebuildCounts();
    renderTabs(); // tab lights
    const np = state.all.filter(inPending).length;
    const nt = state.all.filter((s) => started(s) >= recentStart()).length;
    const nr = state.all.filter((s) => s.active && !closed(s)).length;
    renderUsage(d.usage);
    $("#status").textContent = (state.showAll ? `全部 ${state.all.length} 个对话` : `今天开始 ${nt} 个 · 待处理 ${np} 个`) + ` · 进行中 ${nr} 个`;
    if (state.editing) return;
    renderTree();
    if (!$("#modal")) {
      // Keep the reader's place when the background refresh redraws the page.
      const fp = $("#folder"), st = fp.scrollTop, sel = state.selected;
      await renderFolder();
      if (state.selected === sel) fp.scrollTop = st;
    }
  }

  /* ---------- tree ---------- */
  async function childDirs(p) {
    const fromIndex = new Set();
    for (const f of state.sub.keys()) if (parent(f) === p && f !== p) fromIndex.add(f);
    for (const f of state.touchSub) if (parent(f) === p && f !== p) fromIndex.add(f);
    for (const f of state.noteSub.keys()) if (parent(f) === p && f !== p) fromIndex.add(f);
    for (const f of state.leftSub.keys()) if (parent(f) === p && f !== p) fromIndex.add(f);
    const ls = await lsOf(p);
    if (state.activeOnly) return sortPaths(p, [...fromIndex], true);
    const all = new Set(ls.filter((e) => e.isDir).map((e) => (p === "/" ? "" : p) + "/" + e.name));
    for (const f of fromIndex) all.add(f);
    return sortPaths(p, [...all], true);
  }

  async function childFiles(p) {
    const touched = [...state.fileTouch.keys()].filter((f) => parent(f) === p);
    const ls = await lsOf(p);
    if (state.activeOnly) return sortPaths(p, touched, false);
    const all = new Set(ls.filter((e) => !e.isDir).map((e) => (p === "/" ? "" : p) + "/" + e.name));
    for (const f of touched) all.add(f);
    return sortPaths(p, [...all], false);
  }

  function fileBadge(fp) {
    const b = el("span", "badge");
    const e = state.fileTouch.get(fp);
    if (e) {
      if (e.wrote) { const w = el("span", "wrote", "✎"); w.title = "有对话改过这个文件"; b.append(w); }
      const c = el("span", "count link", String(e.n)); c.title = `${e.n} 个对话碰过这个文件，点一下看是哪些`;
      c.addEventListener("click", (ev) => { ev.stopPropagation(); select(fp, true); });
      c.addEventListener("dblclick", (ev) => ev.stopPropagation());
      b.append(c);
    }
    return b;
  }

  // Running conversations: ● here, ○ somewhere below (open the folder to find them).
  // Color = the most urgent one: yellow > blinking green > green.
  function runningLights(p) {
    const out = [];
    const hd = state.lightDirect.get(p), sb = state.lightSub.get(p);
    const here = hd ? hd.n : 0, below = (sb ? sb.n : 0) - here;
    if (hd && hd.view) out.push(viewDot(hd.view, false, "右边终端里选中的对话在这个文件夹里"));
    if (here) { const r = el("span", "running"); r.append(el("span", LIGHT_CLS[hd.best]), String(here)); r.title = `${here} 个对话开在这个文件夹里`; out.push(r); }
    if (sb && sb.view && !(hd && hd.view)) out.push(viewDot(sb.view, true, "右边终端里选中的对话在子文件夹里"));
    if (below) { const r = el("span", "running below"); r.append(el("span", LIGHT_CLS[sb.best] + " ring"), String(below)); r.title = `${below} 个对话开在子文件夹里，展开往下找`; out.push(r); }
    const left = state.leftSub.get(p);
    if (left) {
      const r = el("span", "running left", "↗" + left.length);
      r.title = left.map((s) => `「${s.title || s.firstPrompt.slice(0, 30)}」从 ${tilde(origin(s))} 开始，现在在 ${tilde(eff(s))}`).join("\n") + "\n点一下跳过去";
      r.addEventListener("click", (ev) => { ev.stopPropagation(); select(eff(left[0])); });
      r.addEventListener("dblclick", (ev) => ev.stopPropagation());
      out.push(r);
    }
    return out;
  }

  function badge(p) {
    const b = el("span", "badge");
    const tk = state.ticketSub.get(p), fd = state.findingSub.get(p);
    if (tk) { const n = el("span", "notes", "🎫" + tk); n.title = `${tk} 个进行中的 ticket（这里和子文件夹）`; b.append(n); }
    if (fd) { const n = el("span", "notes fnotes", "📝" + fd); n.title = `${fd} 条 findings（这里和子文件夹）`; b.append(n); }
    b.append(...runningLights(p));
    const n = state.sub.get(p);
    if (n) {
      const c = el("span", "count" + (state.direct.get(p) ? " direct" : ""), String(n));
      c.title = `${state.direct.get(p) || 0} 个对话聚焦在这里，子文件夹里共 ${n} 个`;
      b.append(c);
    } else if (state.touchSub.has(p)) {
      const g = el("span", "count ghost", "路过");
      g.title = "有对话在这里读写过文件，但它们主要在别处工作";
      b.append(g);
    }
    return b;
  }

  function makeDropTarget(node, folder) {
    node.addEventListener("dragover", (e) => { e.preventDefault(); node.classList.add("drop"); });
    node.addEventListener("dragleave", () => node.classList.remove("drop"));
    node.addEventListener("drop", async (e) => {
      e.preventDefault(); node.classList.remove("drop");
      const id = e.dataTransfer.getData("text/x-session");
      if (!id) return;
      if (folder === CHORES) await api("/api/chore", { id, on: true });
      else await api("/api/assign", { id, folder: folder === UNFILED ? null : folder });
      if (state.triageId === id) await afterTriage([id]); else await load(false);
    });
  }

  async function renderNode(p, depth, host) {
    const row = el("div", "node" + (state.selected === p ? " sel" : ""));
    row.style.paddingLeft = 6 + depth * 14 + "px";
    const kids = await childDirs(p);
    const files = await childFiles(p);
    const open = state.expanded.has(p);
    const tw = el("span", "twisty", kids.length || files.length ? (open ? "▾" : "▸") : "");
    tw.addEventListener("click", (e) => { e.stopPropagation(); open ? state.expanded.delete(p) : state.expanded.add(p); renderTree(); });
    const rr = remoteOf(p);
    const label = p === state.home ? "~ 个人文件夹" : rr && p === rr.home ? "🖥 " + rr.name + " ~" : depth === 0 ? (rr ? "🖥 " : "") + tilde(p) : base(p);
    const pe = depth > 0 ? entryOf(p) : null;
    row.append(tw, el("span", "name" + (pe && pe.link ? " islink" : ""), label));
    const lm = linkMark(pe); if (lm) row.append(lm);
    row.append(badge(p));
    row.title = tilde(p) + (pe && pe.link ? "\n符号链接 → " + pe.link : "");
    row.addEventListener("click", () => {
      // First click opens the folder; clicking the open folder again folds it.
      if (state.selected === p && !state.selFile) {
        state.expanded.has(p) ? state.expanded.delete(p) : state.expanded.add(p);
        renderTree();
      } else select(p);
    });
    makeDropTarget(row, p);
    host.append(row);
    if (!open) return;
    for (const k of kids) await renderNode(k, depth + 1, host);
    for (const f of files.slice(0, 300)) {
      const r = el("div", "node file-node" + (state.selected === f ? " sel" : ""));
      r.style.paddingLeft = 6 + (depth + 1) * 14 + "px";
      const fe = entryOf(f);
      r.append(el("span", "twisty", ""), el("span", "ficon", "📄"), el("span", "name" + (fe && fe.link ? " islink" : ""), base(f)));
      const flm = linkMark(fe); if (flm) r.append(flm);
      r.append(fileBadge(f));
      r.title = tilde(f) + "\n单击用默认程序打开；点右边的数字看哪些对话碰过它";
      r.addEventListener("click", () => openPath(f));
      host.append(r);
    }
  }

  // Status light + how many are open, for a list of conversations (most urgent color wins).
  function lightBadge(list) {
    const parts = listLights(list, (n) => `${n} 个对话开着`);
    if (!parts.length) return null;
    const r = el("span", "lights"); r.append(...parts); return r;
  }

  function specialNode(key, label, n, cls, list) {
    const row = el("div", "node special " + (cls || "") + (state.selected === key ? " sel" : ""));
    row.style.paddingLeft = "6px";
    row.append(el("span", "twisty", ""), el("span", "name", label));
    const b = el("span", "badge");
    const lb = list && lightBadge(list); if (lb) b.append(lb);
    if (n !== "") b.append(el("span", "count" + (cls === "red" && n ? " redc" : cls === "green" && n ? " greenc" : ""), String(n))); row.append(b);
    row.addEventListener("click", () => select(key));
    return row;
  }

  let treeSeq = 0;
  async function renderTree() {
    const seq = ++treeSeq;
    const host = document.createDocumentFragment();
    host.append(specialNode(PENDING, "🔴 待处理", state.all.filter(inPending).length, "red"));
    host.append(specialNode(RUNNING, "🟢 进行中", state.all.filter((s) => s.active && !closed(s)).length, "green"));
    host.append(specialNode(TICKETS, "🎫 Tickets", state.openTickets || ""));
    host.append(specialNode(FINDINGS, "📝 Findings", Object.values(state.notes).reduce((a, n) => a + n.findings, 0) || ""));
    const choreList = state.sessions.filter((s) => s.chore);
    const ch = specialNode(CHORES, "💬 杂事", choreList.length || "", null, choreList);
    makeDropTarget(ch, CHORES);
    host.append(ch);
    const unfList = state.sessions.filter((s) => !eff(s) && !s.chore), nu = unfList.length;
    if (nu) { const unf = specialNode(UNFILED, "📥 今天还没有文件夹的", nu, null, unfList); makeDropTarget(unf, UNFILED); host.append(unf); }
    for (const r of state.roots) await renderNode(r, 0, host);
    const otherList = state.sessions.filter(elsewhere);
    host.append(specialNode(OTHER, "🗂 其他位置", otherList.length || "", null, otherList));
    if (seq !== treeSeq) return;
    $("#tree").replaceChildren(host);
  }

  function select(p, isFile = false, keepTerm = false) {
    if (p !== PENDING) state.triageId = null;
    state.selected = p;
    state.selFile = isFile;
    state.query = ""; $("#search").value = "";
    if (!p.startsWith("::")) { if (!isFile) state.expanded.add(p); let q = parent(p); while (inRoots(q)) { state.expanded.add(q); q = parent(q); } }
    if (!keepTerm && document.body.classList.contains("term-open") && innerWidth <= 1100) showTerms(false);
    renderTree(); renderFolder();
  }

  /* ---------- cards ---------- */
  const TRIAGE_LABEL = { ticket: "✓ 已变成 ticket", findings: "✓ 已写 findings", filed: "✓ 已归档", dismissed: "不用管" };

  function card(s, here) {
    const isPending = pending(s);
    const c = el("div", "card" + (isPending ? " red" : "") + (state.triageId === s.id ? " current" : ""));
    // In 🔴 待处理, clicking a card opens that conversation (triage mode).
    if (isPending && state.selected === PENDING) { c.addEventListener("click", () => startTriage(s)); c.style.cursor = "pointer"; }
    else if (light(s) === "attn") c.addEventListener("click", () => { markSeen(s.id); load(false); });
    c.draggable = true;
    c.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/x-session", s.id));
    const t = el("div", "t");
    const dot = dotFor(s); if (dot) t.append(dot);
    const tt = el("span", "title", s.title || s.firstPrompt.slice(0, 60) || "(无标题)");
    if (s.renamed) tt.title = "原名：" + (s.originalTitle || "(无)");
    const pen = el("button", "rename", "✎"); pen.title = "改名（只在 Agent Finder 里）";
    pen.addEventListener("click", (e) => { e.stopPropagation(); renameInline(s, tt, pen); });
    t.append(tt, pen);
    c.append(t);
    if (s.summary) {
      const sm = el("div", "summary", s.summary.trim());
      if (s.summaryStale) sm.title = "之后又聊过，这是之前的 recap；Claude 下次写 recap 时会更新";
      c.append(sm);
    } else {
      const prompt = s.lastPrompt || s.firstPrompt;
      if (prompt) c.append(el("div", "p", prompt));
    }
    const m = el("div", "meta");
    if (isPending) m.append(el("span", "tag redtag", "待处理"));
    m.append(el("span", null, "开始于 " + fmtDate(started(s))));
    if ((s.end || 0) - started(s) > 3600000) m.append(el("span", null, "· 最后 " + ago(s.end)));
    m.append(el("span", null, `· ${s.turns} 轮`));
    const f = eff(s);
    if (f && f !== here) {
      const w = el("span", "tag where", tilde(f)); w.title = "跳到这个文件夹";
      w.addEventListener("click", (e) => { e.stopPropagation(); select(f); });
      m.append(w);
    }
    if (s.triage && TRIAGE_LABEL[s.triage.action]) {
      const tg = el("span", "tag done", TRIAGE_LABEL[s.triage.action]);
      if (s.triage.path) { tg.title = "打开 " + tilde(s.triage.path); tg.style.cursor = "pointer"; tg.addEventListener("click", (e) => { e.stopPropagation(); api("/api/open", { target: s.triage.path }); }); }
      m.append(tg);
    } else if (s.focusFrom === "cwd" && !s.assigned) m.append(el("span", "tag", "按启动目录"));
    if (s.chore && state.selected !== CHORES) m.append(el("span", "tag", "💬 杂事"));
    if (s.earlier && s.earlier.length) { const g = el("span", "tag", `接续 ${s.earlier.length} 段`); g.title = "上下文用完后，app 在新文件里接着这个对话；前面的部分已经合到这张卡片里"; m.append(g); }
    if (s.continuedIn) { const g = el("span", "tag", "前半段"); g.title = "这个对话后来在新文件里接着聊了，看最新那一段"; m.append(g); }
    if (s.forkedFrom) {
      const src = state.byId.get(s.forkedFrom);
      const g = el("span", "tag", "⑂ 分支" + (src ? "自：" + (src.title || src.firstPrompt.slice(0, 30)) : ""));
      g.title = "从另一个对话分出来的；只算分出来以后的消息";
      m.append(g);
    }
    c.append(m);

    const row = el("div", "row");
    const btn = (label, cls, fn, title) => { const b = el("button", cls, label); if (title) b.title = title; b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); row.append(b); return b; };
    btn("继续对话", isPending ? null : "primary", () => openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: s.title || "对话" }));
    btn("🎫 变成 ticket", isPending ? "primary" : null, () => openEditor({ kind: "ticket", session: s }));
    btn("📝 写 findings", isPending ? "primary" : null, () => openEditor({ kind: "findings", session: s }));
    if (!s.triage || s.triage.action === "baseline") btn("不用管", "ghost", async () => {
      if (!(await okToClose([s.id]))) return;
      await api("/api/triage", { id: s.id, action: "dismissed" }); await afterTriage([s.id]);
    }, "从待处理里拿掉，不留任何记录");
    else if (s.triage.action === "dismissed") btn("撤销", "ghost", async () => { await api("/api/triage", { id: s.id, action: null }); load(false); });
    c.append(row);
    c.title = `拖到左边的文件夹上可以归档\n启动目录：${tilde(s.cwd) || "?"}\n碰过：${s.touched.map((x) => tilde(x.f)).join("\n      ") || "无"}`;
    return c;
  }

  // Click ✎: the title becomes a text box. Enter saves, Esc cancels, empty = original name.
  function renameInline(s, span, pen) {
    const input = el("input", "rename-input");
    input.value = s.title || "";
    input.placeholder = s.originalTitle || "名字";
    span.replaceWith(input); pen.style.display = "none";
    state.editing = true;
    input.focus(); input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true; state.editing = false;
      if (save && input.value.trim() !== (s.title || "")) {
        try { await api("/api/rename", { id: s.id, title: input.value }); } catch (e) { flash("没改成：" + e.message); }
      }
      await load(false);
    };
    input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dragstart", (e) => e.preventDefault());
  }

  function cards(list, here, emptyText) {
    if (!list.length) return el("div", "empty", emptyText);
    const g = el("div", "cards");
    for (const s of list.slice(0, 200)) g.append(card(s, here));
    return g;
  }

  const h2 = (t, n) => { const e = el("h2", null, t); if (n !== "" && n != null) e.append(el("span", "muted", String(n))); return e; };

  /* ---------- folder pane ---------- */
  async function renderFolder() {
    const host = $("#folder");
    const out = document.createDocumentFragment();
    if (state.query) {
      // Search covers tickets and findings (title and text), and the conversations still
      // in play (not dismissed or filed): their titles, prompts, recaps and full text.
      const q = state.query.toLowerCase(), asked = state.query;
      const pool = state.all.filter((s) => !s.continuedIn && !closed(s) && (state.showAll || s.active || started(s) >= recentStart() || pending(s)));
      const [tk, fd, ss] = await Promise.all([api("/api/tickets"), api("/api/findings"),
        api("/api/search-sessions", { q: asked, ids: pool.flatMap((s) => [s.id, ...(s.earlier || [])]) }).catch(() => ({ hits: [] }))]);
      if (state.query !== asked) return;
      const hit = (x) => [x.title, x.body || x.preview, x.folder].some((v) => v && v.toLowerCase().includes(q));
      const tickets = tk.tickets.filter(hit);
      const findings = fd.weeks.flatMap((w) => w.items.map((it) => ({ ...it, week: w.week }))).filter(hit);
      // A continued conversation's earlier parts count as the conversation itself.
      const headOf = new Map(pool.flatMap((s) => [[s.id, s.id], ...(s.earlier || []).map((e) => [e, s.id])]));
      const snip = new Map();
      for (const h of ss.hits) { const id = headOf.get(h.id); if (id && !snip.has(id)) snip.set(id, h.snippet); }
      const meta = (s) => [s.title, s.firstPrompt, s.lastPrompt, s.summary, s.cwd, eff(s)].some((v) => v && v.toLowerCase().includes(q));
      const convos = pool.filter((s) => meta(s) || snip.has(s.id)).sort((a, b) => (b.end || 0) - (a.end || 0));
      out.append(el("h1", null, `搜索 “${asked}”`), el("div", "muted", "搜的是还没处理掉的对话（全文）、tickets 和 findings。"));
      out.append(h2("💬 对话", convos.length));
      if (convos.length) {
        const g = cards(convos, null, "");
        // Show where in the conversation it matched.
        [...g.children].forEach((c, i) => { const t = snip.get(convos[i].id); if (t && !meta(convos[i])) c.insertBefore(el("div", "hitsnip", t), c.children[1] || null); });
        out.append(g);
      } else out.append(el("div", "empty", "没有"));
      out.append(h2("🎫 Tickets", tickets.length), tickets.length ? ticketCards(tickets, null) : el("div", "empty", "没有"));
      out.append(h2("📝 Findings", findings.length), findings.length ? findingCards(findings, null) : el("div", "empty", "没有"));
      host.replaceChildren(out); return;
    }
    const p = state.selected || state.home;
    if (p === PENDING) {
      const list = state.all.filter(inPending);
      const cut = el("label", "cutoff");
      cut.append("不看这天之前开始的对话：");
      const di = el("input"); di.type = "date"; di.value = state.cutoff;
      di.addEventListener("change", async () => {
        try { await api("/api/config", { cutoff: di.value }); await load(false); flash("从 " + di.value + " 开始算"); }
        catch (e) { flash("没改成：" + e.message); }
      });
      cut.append(di);
      out.append(el("h1", null, "🔴 待处理"),
        el("div", "muted", "今天之前开始、还没处理的对话（一天从早上 5 点算起）。接着聊的时候它在「进行中」里，停下 15 分钟后回到这里，直到你处理它。点一个卡片会在右边打开它；处理完（ticket、findings、拖进文件夹、不用管）会自动关掉它、打开下一个。"),
        cut, h2("", list.length), cards(list, null, "🎉 全部处理完了"));
      host.replaceChildren(out); return;
    }
    if (p === RUNNING) {
      const list = state.all.filter((s) => s.active && !closed(s));
      out.append(el("h1", null, "🟢 进行中"), el("div", "muted", "最近 15 分钟内有新消息的对话。"), h2("", list.length), cards(list, null, "现在没有正在进行的对话"));
      host.replaceChildren(out); return;
    }
    if (p === TICKETS) {
      host.replaceChildren(el("div", "muted", "读取中…"));
      return renderTickets(host).catch((e) => host.replaceChildren(el("div", "empty", "读不到：" + e.message)));
    }
    if (p === FINDINGS) {
      host.replaceChildren(el("div", "muted", "读取中…"));
      return renderFindings(host).catch((e) => host.replaceChildren(el("div", "empty", "读不到：" + e.message)));
    }
    if (p === UNFILED) {
      out.append(el("h1", null, "📥 今天还没有文件夹的对话"),
        el("div", "muted", "今天开始的、还没碰过文件夹的对话。聊着聊着可能就有了；到明天早上 5 点还没有，就自动归到 💬 杂事。也可以把卡片拖到左边的文件夹上。"));
      out.append(h2("", ""), cards(state.sessions.filter((s) => !eff(s) && !s.chore), null, "没有"));
      host.replaceChildren(out); return;
    }
    if (p === CHORES) {
      const actions = el("div", "actions");
      const b = el("button", "primary", "＋ 杂事"); b.addEventListener("click", () => newChore()); actions.append(b);
      const cb = el("button", null, "＋ Codex 杂事"); cb.title = "⌥⇧⌘N"; cb.addEventListener("click", () => newChore("codex")); actions.append(cb);
      out.append(el("h1", null, "💬 杂事"),
        el("div", "muted", "不属于任何文件夹的对话：「＋ 杂事」开的，和没找出文件夹、已经过了当天的。它们不算 focus。变成正经活了，就把卡片拖到左边的文件夹上。"),
        actions, h2("", ""), cards(state.sessions.filter((s) => s.chore), null, "没有"));
      host.replaceChildren(out); return;
    }
    if (p === OTHER) {
      out.append(el("h1", null, "🗂 其他位置"), el("div", "muted", "聚焦在 " + state.roots.map(tilde).join("、") + " 以外的对话，按文件夹列出。"));
      const groups = new Map();
      for (const s of state.sessions.filter(elsewhere)) { const f = eff(s); if (!groups.has(f)) groups.set(f, []); groups.get(f).push(s); }
      for (const [f, list] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
        const hh = h2(tilde(f) + " ", list.length); hh.classList.add("linkish"); hh.title = "打开这个文件夹"; hh.addEventListener("click", () => select(f));
        out.append(hh, cards(list, f, ""));
      }
      if (!groups.size) out.append(el("div", "empty", "没有"));
      host.replaceChildren(out); return;
    }

    if (state.selFile) {
      const e = state.fileTouch.get(p);
      const list = e ? e.ids.map((id) => state.byId.get(id)).filter(Boolean) : [];
      const crumbs = el("div", "crumbs");
      const a = el("a", null, tilde(parent(p))); a.addEventListener("click", () => select(parent(p))); crumbs.append(a);
      out.append(crumbs, el("h1", null, "📄 " + base(p)));
      const actions = el("div", "actions");
      const act = (label, cls, fn) => { const b = el("button", cls, label); b.addEventListener("click", fn); actions.append(b); };
      if (isRemote(p)) act("终端（在这个文件的文件夹）", "primary", () => openTerm({ mode: "shell", cwd: parent(p), label: "终端 · " + base(parent(p)) }));
      else {
        act("打开", "primary", () => openPath(p));
        act("在 Finder 中显示", null, () => openPath(p, true));
      }
      act("＋ 在它的文件夹开新对话", null, () => newConvo(parent(p)));
      out.append(actions);
      out.append(h2("碰过这个文件的对话" + (state.showAll ? "" : "（今天开始的 + 待处理）"), list.length),
        cards(list, null, state.showAll ? "没有对话碰过它" : "最近 24 小时和待处理的对话都没碰过它。勾选顶部的“显示全部历史”看以前的。"));
      host.replaceChildren(out); return;
    }

    const crumbs = el("div", "crumbs");
    const parts = tilde(p).split("/");
    const ph = homeOf(p), pr = remoteOf(p);
    const underHome = !!ph && (p === ph || p.startsWith(ph + "/"));
    let acc = underHome ? ph : pr ? pr.prefix : "";
    parts.forEach((part, i) => {
      if (i > 0) { crumbs.append(el("span", null, "/")); acc = acc + "/" + part; }
      const target = i === 0 && underHome ? ph : i === 0 && pr ? pr.prefix : acc;
      const a = el("a", null, part); a.addEventListener("click", () => select(target)); crumbs.append(a);
    });
    const title = el("h1", null, p === state.home ? "~ 个人文件夹" : pr && p === pr.home ? "🖥 " + pr.name + " ~" : base(p));
    title.append(...runningLights(p));
    out.append(crumbs, title);
    if (pr) {
      const st = state.remotes.find((r) => r.name === pr.name) || {};
      out.append(el("div", "muted", `🖥 远程位置 ${pr.name}（ssh ${pr.host}）` + (st.ok ? `，对话记录 ${ago(st.syncedAt)}同步` : st.error ? `，连不上：${st.error}` : "")));
    }

    const actions = el("div", "actions");
    const act = (label, cls, fn) => { const b = el("button", cls, label); b.addEventListener("click", fn); actions.append(b); return b; };
    act("＋ 在这里开新对话", "primary", () => newConvo(p)).title = "⌘N";
    act("🎫 新 ticket", null, () => openEditor({ kind: "ticket", folder: p }));
    act("终端", null, () => openTerm({ mode: "shell", cwd: p, label: "终端 · " + base(p) }));
    act("＋ Codex 新对话", null, () => newConvo(p, "codex")).title = "用 Codex（OpenAI）在这里开新对话（⌥⌘N）";
    if (!pr) act("在 Finder 中显示", null, () => openPath(p, true));
    out.append(actions);

    // Tickets (things to do) sit on top as one-line rows; findings (mostly for
    // Claude to read later) go at the bottom, folded.
    const ticketHost = el("div");
    const findingHost = el("div");
    out.append(ticketHost);

    const direct = state.sessions.filter((s) => eff(s) === p);
    const below = state.sessions.filter((s) => eff(s) && eff(s) !== p && inTree(eff(s), p));
    const visitors = state.sessions.filter((s) => !(eff(s) && inTree(eff(s), p)) && s.touchedAll.some((f) => inTree(f, p)));
    const when = state.showAll ? "" : "（今天开始的 + 待处理）";
    // Conversations focused on this folder itself go above the file list; ones in
    // subfolders and visitors stay below it.
    const here = el("div");
    // Open conversations that started here but whose focus has since moved elsewhere.
    const left = state.leftSub.get(p) || [];
    if (left.length) {
      const box = el("div", "leftbox");
      for (const s of left) {
        const r = el("div", "leftrow");
        const d = dotFor(s); if (d) r.append(d);
        r.append(el("span", "lt", s.title || s.firstPrompt.slice(0, 60) || "对话"), el("span", "muted", tilde(origin(s)) === tilde(p) ? "从这里开始，现在在" : `从 ${tilde(origin(s))} 开始，现在在`));
        const go = el("span", "tag where", "→ " + tilde(eff(s))); r.append(go);
        r.title = "跳到它现在所在的文件夹";
        r.addEventListener("click", () => select(eff(s)));
        box.append(r);
      }
      here.append(h2("从这里出发、跑到别处的对话", left.length), box);
    }
    if (direct.length) here.append(h2("聚焦在这里的对话" + when, direct.length), cards(direct, p, ""));
    const convos = el("div");
    if (below.length) convos.append(h2("子文件夹里的对话", below.length), cards(below, p, ""));
    if (visitors.length) convos.append(h2("路过这里的对话（主要在别处）", visitors.length), cards(visitors, p, ""));

    // Then the files, like Finder; subfolder conversations follow.
    const files = el("div", "files");
    // Column headers sort the list (and the tree); clicking the active one flips the order.
    const head = el("div", "file fhead");
    for (const [key, label, cls] of [["name", "名称", "fname"], ["size", "大小", "fmeta c-size"], ["mtime", "修改时间", "fmeta c-mtime"], ["birth", "添加时间", "fmeta c-birth"]]) {
      const on = state.sort.key === key;
      const hcell = el("span", cls + " sorth" + (on ? " on" : ""), label + (on ? (state.sort.dir === 1 ? (key === "name" ? " ↑" : " ↓") : (key === "name" ? " ↓" : " ↑")) : ""));
      hcell.addEventListener("click", () => setSort(key, on ? -state.sort.dir : 1));
      if (key === "name") { head.append(el("span", null, " ")); }
      head.append(hcell);
    }
    files.append(head);
    out.append(here, files, convos, findingHost);
    host.replaceChildren(out);

    api("/api/notes?path=" + encodeURIComponent(p)).then((n) => {
      if ((state.selected || state.home) !== p) return;
      const open = n.tickets.filter((t) => t.status !== "done");
      if (open.length) ticketHost.append(ticketRows(open, p));
      if (n.findings.length) {
        const det = el("details", "findbox");
        det.append(el("summary", null, `📝 关于这里的 Findings（${n.findings.length}）`), findingRows(n.findings, p));
        findingHost.append(det);
      }
    }).catch(() => {});

    try {
      const entries = [...(await lsOf(p))].sort(cmpEntries);
      if ((state.selected || state.home) !== p) return;
      if (!entries.length) files.append(el("div", "file muted", "空文件夹"));
      for (const e of entries.slice(0, 500)) {
        const full = (p === "/" ? "" : p) + "/" + e.name;
        const r = el("div", "file" + (e.isDir ? " dir" : ""));
        r.append(el("span", null, e.isDir ? "📁" : "📄"), el("span", "fname" + (e.link ? " islink" : ""), e.name));
        if (e.link) { const lm = linkMark(e); lm.append(el("span", "linkto", " " + e.link)); r.append(lm); }
        r.append(e.isDir ? badge(full) : fileBadge(full));
        r.append(el("span", "fmeta c-size", e.isDir ? "—" : fmtSize(e.size)), el("span", "fmeta c-mtime", fmtDate(e.mtime)), el("span", "fmeta c-birth", fmtDate(e.birth)));
        if (e.isDir) { r.addEventListener("click", () => select(full)); makeDropTarget(r, full); }
        else {
          r.title = "单击用默认程序打开；点数字看哪些对话碰过它";
          r.style.cursor = "pointer";
          r.addEventListener("click", () => openPath(full));
        }
        files.append(r);
      }
      if (entries.length > 500) files.append(el("div", "file muted", `还有 ${entries.length - 500} 项未显示`));
    } catch (e) {
      files.append(el("div", "file muted", "读不到这个文件夹：" + e.message));
    }
  }

  // Finder-style dates: today/yesterday with time, otherwise the date.
  function fmtDate(t) {
    if (!t) return "";
    const d = new Date(t), hm = d.toTimeString().slice(0, 5);
    if (t >= state.today) return "今天 " + hm;
    if (t >= state.today - 86400000) return "昨天 " + hm;
    return d.getFullYear() === new Date().getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日` : d.toLocaleDateString();
  }

  function setSort(key, dir) {
    state.sort = { key, dir };
    setPref("sort", state.sort);
    $("#sortSel").value = key;
    renderTree(); renderFolder();
  }

  /* ---------- tickets & findings ---------- */
  const doneTicket = async (t) => {
    const ids = (t.sessions || []).map((x) => x.id);
    if (!(await okToClose(ids))) return;
    const r = await api("/api/ticket-status", { path: t.path, status: "done" });
    closeTermsFor(r.sessions || ids);
    await load(false); flash("已完成：" + t.title);
  };
  const reopenTicket = async (t) => { await api("/api/ticket-status", { path: t.path, status: "open" }); await load(false); };

  // ▶ Start work: a fresh conversation seeded with the ticket.
  function startWork(t, agent) {
    const running = (t.sessions || []).map((x) => state.byId.get(x.id)).filter((s) => s && s.active);
    if (running.length && !confirm(`已经有 ${running.length} 个对话正在做这个 ticket。再开一个，两个 Claude 可能会同时改同一批文件。仍然开始？`)) return;
    const n = (t.sessions || []).filter((x) => x.role === "work").length + 1;
    if (agent === "codex") openTerm({ mode: "ticket", agent, id: crypto.randomUUID(), path: t.path, cwd: t.folder, label: `▶ Codex · ${t.title}` });
    else openTerm({ mode: "ticket", id: crypto.randomUUID(), path: t.path, cwd: t.folder, label: `▶ ${t.title}（第 ${n} 次）` });
    setTimeout(() => load(false), 1500);
  }

  // Ticket / finding text rendered as Markdown (sanitized). The "# title" and the
  // "> 📁 folder · time" line are shown elsewhere, so they're left out here.
  // In open tickets the task-list checkboxes are clickable and write back to the file.
  function noteBody(text, file, checkable) {
    const box = el("div", "nbody md");
    const md = text.replace(/^\s*#\s+.+\n+/, "").replace(/^>\s*📁.*\n+/, "").trim();
    let html;
    try { html = DOMPurify.sanitize(marked.parse(md, { gfm: true, breaks: true })); }
    catch { box.textContent = md; return box; }
    box.innerHTML = html;
    for (const a of box.querySelectorAll("a[href]")) { a.target = "_blank"; a.rel = "noopener"; a.addEventListener("click", (e) => e.stopPropagation()); }
    [...box.querySelectorAll('input[type="checkbox"]')].forEach((cb, idx) => {
      const li = cb.closest("li");
      if (li) { li.classList.add("task"); li.classList.toggle("checked", cb.checked); }
      if (!checkable) { cb.disabled = true; return; }
      cb.disabled = false;
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", async () => {
        if (li) li.classList.toggle("checked", cb.checked);
        try { await api("/api/ticket-check", { path: file, index: idx, checked: cb.checked }); }
        catch (e) { flash("没改成：" + e.message); cb.checked = !cb.checked; if (li) li.classList.toggle("checked", cb.checked); }
      });
    });
    return box;
  }

  // The conversations a ticket came from or that worked on it.
  function sessionList(t) {
    const box = el("div", "tsess");
    for (const x of t.sessions || []) {
      const s = state.byId.get(x.id);
      const r = el("div", "tsrow");
      const dot = s && dotFor(s); if (dot) r.append(dot);
      r.append(el("span", "tsrole", x.role === "work" ? `▶ 第 ${x.n || ""} 次` : "来源"));
      r.append(el("span", "tstitle", s ? (s.title || s.firstPrompt.slice(0, 50) || "(无标题)") : "（对话还没开始或找不到）"));
      r.append(el("span", "nwhen", x.at ? x.at.slice(5) : ""));
      if (s) { const b = el("button", "nbtn", "继续"); b.addEventListener("click", (e) => { e.stopPropagation(); openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: t.title }); }); r.append(b); }
      box.append(r);
    }
    return box;
  }

  // Rename a ticket or finding in place (title, heading and file name).
  function renameNote(file, span, pen) {
    const input = el("input", "rename-input");
    input.value = span.textContent;
    span.replaceWith(input); if (pen) pen.style.display = "none";
    state.editing = true; input.focus(); input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true; state.editing = false;
      if (save && input.value.trim() && input.value.trim() !== span.textContent) {
        try { await api("/api/note-rename", { path: file, title: input.value }); } catch (e) { flash("没改成：" + e.message); }
      }
      await load(false);
    };
    input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (e) => e.stopPropagation());
  }
  function titleWithPen(text, file, cls) {
    const wrap = el("span", "twrap " + (cls || ""));
    const tt = el("span", "ttitle", text);
    const pen = el("button", "rename", "✎"); pen.title = "改名";
    pen.addEventListener("click", (e) => { e.stopPropagation(); renameNote(file, tt, pen); });
    wrap.append(tt, pen);
    return { wrap, tt };
  }
  function draftState(n, host) {
    if (n.drafting) host.append(el("span", "drafting", "Claude 起草中…"));
    else if (n.draftError) {
      const e = el("span", "drafterr", "起草失败"); e.title = n.draftError; host.append(e);
      const b = el("button", "nbtn", "重新起草");
      b.addEventListener("click", async (ev) => { ev.stopPropagation(); await api("/api/redraft", { path: n.path }); await load(false); });
      host.append(b);
    }
  }

  // Findings as cards.
  function findingCards(list, here) {
    const g = el("div", "tickets");
    for (const f of list) {
      const r = el("div", "ticket finding");
      const top = el("div", "tt");
      top.append(el("span", "status fstatus", "📝 finding"), titleWithPen(f.title, f.path).wrap, el("span", "muted", `${f.created} ${f.time}`));
      draftState(f, top);
      r.append(top);
      const m = el("div", "meta");
      if (f.week) m.append(el("span", "tag", f.week));
      if (f.folder && f.folder !== here) {
        const w = el("span", "tag where", tilde(f.folder)); w.title = "跳到这个文件夹";
        w.addEventListener("click", () => select(f.folder)); m.append(w);
      }
      r.append(m, noteBody(f.body || f.preview, f.path, false));
      const row = el("div", "row");
      const o = el("button", null, "打开"); o.addEventListener("click", () => api("/api/open", { target: f.path })); row.append(o);
      const s = f.session && state.byId.get(f.session);
      if (s) { const rb = el("button", null, "继续原来的对话"); rb.addEventListener("click", () => openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: f.title })); row.append(rb); }
      r.append(row);
      g.append(r);
    }
    return g;
  }

  // Compact one-line rows for the folder view. Click the title to unfold the text.
  function noteRow(n, cls, icon, when, here, buttons, extra) {
    const wrap = el("div", "nrow-wrap");
    const r = el("div", "nrow " + cls);
    r.append(el("span", "nicon", icon));
    const { wrap: tw, tt } = titleWithPen(n.title, n.path, "ntitle-wrap");
    tt.classList.add("ntitle"); tt.title = "点开看内容";
    r.append(tw);
    draftState(n, r);
    if (extra) r.append(extra);
    if (n.folder && n.folder !== here) {
      const w = el("span", "tag where", tilde(n.folder).split("/").slice(-2).join("/")); w.title = tilde(n.folder);
      w.addEventListener("click", (e) => { e.stopPropagation(); select(n.folder); }); r.append(w);
    }
    r.append(el("span", "nwhen", when));
    for (const [label, fn, primary] of buttons) {
      const b = el("button", "nbtn" + (primary ? " primary" : ""), label);
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); r.append(b);
    }
    const pv = el("div", "nprev");
    pv.append(noteBody(n.body || n.preview, n.path, cls === "tk"));
    if (cls === "tk" && (n.sessions || []).length) pv.append(sessionList(n));
    pv.hidden = true;
    tt.addEventListener("click", () => { pv.hidden = !pv.hidden; });
    wrap.append(r, pv);
    return wrap;
  }

  function runningBadge(t) {
    const live = (t.sessions || []).map((x) => state.byId.get(x.id)).filter((s) => s && light(s));
    const parts = listLights(live, (n) => `${n} 个对话正在做这个 ticket`);
    if (!parts.length) return null;
    const r = el("span", "lights"); r.append(...parts); return r;
  }

  function ticketRows(list, here) {
    const box = el("div", "nrows");
    for (const t of list) {
      const buttons = [["▶ 开始做", () => startWork(t), true], ["▶ Codex", () => startWork(t, "codex")], ["✓ 完成", () => doneTicket(t)], ["打开", () => api("/api/open", { target: t.path })]];
      box.append(noteRow(t, "tk", "🎫", t.created.slice(5), here, buttons, runningBadge(t)));
    }
    return box;
  }

  function findingRows(list, here) {
    const box = el("div", "nrows");
    for (const f of list) {
      const s = f.session && state.byId.get(f.session);
      const buttons = [["打开", () => api("/api/open", { target: f.path })]];
      if (s) buttons.push(["继续", () => openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: f.title })]);
      box.append(noteRow(f, "fd", "📝", f.created.slice(5), here, buttons));
    }
    return box;
  }

  // Ticket cards: checklist, its conversations, and start / done / reopen.
  function ticketCards(list, here) {
    const g = el("div", "tickets");
    for (const t of list) {
      const isDone = t.status === "done";
      const r = el("div", "ticket" + (isDone ? " done" : ""));
      const top = el("div", "tt");
      top.append(el("span", "status", isDone ? "已完成" : "进行中"), titleWithPen(t.title, t.path).wrap);
      const rb = runningBadge(t); if (rb) top.append(rb);
      top.append(el("span", "muted", isDone && t.done ? "完成于 " + t.done : t.created));
      draftState(t, top);
      r.append(top);
      if (t.folder && t.folder !== here) {
        const m = el("div", "meta");
        const w = el("span", "tag where", tilde(t.folder)); w.title = "跳到这个文件夹";
        w.addEventListener("click", () => select(t.folder)); m.append(w); r.append(m);
      }
      r.append(noteBody(t.body || t.preview, t.path, !isDone));
      if ((t.sessions || []).length) r.append(sessionList(t));
      const row = el("div", "row");
      const btn = (label, cls, fn) => { const b = el("button", cls, label); b.addEventListener("click", fn); row.append(b); };
      if (!isDone) { btn("▶ 开始做", "primary", () => startWork(t)); btn("▶ 用 Codex 做", null, () => startWork(t, "codex")); btn("✓ 完成", null, () => doneTicket(t)); }
      btn("打开", null, () => api("/api/open", { target: t.path }));
      if (isDone) btn("↺ 重新打开", null, () => reopenTicket(t));
      r.append(row);
      g.append(r);
    }
    return g;
  }

  async function renderTickets(host) {
    const d = await api("/api/tickets");
    const out = document.createDocumentFragment();
    out.append(el("h1", null, "🎫 Tickets"));
    const sub = el("div", "muted");
    sub.append("存在 " + tilde(d.root) + "。做完点 “✓ 完成”，它会收进下面的“已完成”，不会删除。 ");
    const o = el("button", "linkish", "在 Finder 中打开"); o.addEventListener("click", () => api("/api/open", { target: d.root })); sub.append(o);
    out.append(sub);
    const open = d.tickets.filter((t) => t.status !== "done"), done = d.tickets.filter((t) => t.status === "done");
    out.append(h2("进行中", open.length), open.length ? ticketCards(open, null) : el("div", "empty", "没有进行中的 ticket。在对话卡片上点 “🎫 变成 ticket”。"));
    if (done.length) {
      const det = el("details", "donebox");
      det.append(el("summary", null, `已完成（${done.length}）`), ticketCards(done.sort((a, b) => (b.done || "").localeCompare(a.done || "")), null));
      out.append(det);
    }
    if (state.selected === TICKETS) host.replaceChildren(out);
  }

  async function renderFindings(host) {
    const out = document.createDocumentFragment();
    out.append(el("h1", null, "📝 Findings"));
    const d = await api("/api/findings");
    const sub = el("div", "muted");
    sub.append("每周一个文件夹，存在 " + tilde(d.root) + "。 ");
    const o = el("button", "linkish", "在 Finder 中打开"); o.addEventListener("click", () => api("/api/open", { target: d.root })); sub.append(o);
    out.append(sub);
    if (!d.weeks.length) out.append(el("div", "empty", "还没有 findings。在任意对话卡片上点 “📝 写 findings”。"));
    for (const w of d.weeks) {
      for (const it of w.items) it.week = "";
      out.append(h2(w.week, w.items.length), findingCards(w.items, null));
    }
    if (state.selected === FINDINGS) host.replaceChildren(out);
  }

  function fmtSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(1) + " GB";
  }

  /* ---------- ticket / findings editor ---------- */
  // kind: "ticket" | "findings" | "merge" (fold this conversation into an existing ticket).
  async function openEditor({ kind, session, folder }) {
    closeEditor();
    let openTickets = [];
    if (session) { try { openTickets = (await api("/api/tickets")).tickets.filter((t) => t.status !== "done"); } catch {} }
    const back = el("div", "modal-back"); back.id = "modal";
    const box = el("div", "modal");
    back.append(box);
    const head = el("div", "mhead");
    const kinds = el("div", "seg");
    const kb = {};
    const choices = [["ticket", "🎫 新 Ticket"], ["findings", "📝 Findings"]];
    if (session && openTickets.length) choices.push(["merge", "➕ 并入已有 Ticket"]);
    for (const [k, label] of choices) {
      const b = el("button", null, label); kb[k] = b;
      b.addEventListener("click", () => {
        if (k === kind) return;
        const redo = session && (!touched || confirm("你改过内容了。要按新类型让 Claude 重新起草吗？（取消 = 保留现在的内容）"));
        kind = k; paint(); if (redo) draft();
      });
      kinds.append(b);
    }
    head.append(kinds, el("span", "muted mfrom", session ? "来自：" + (session.title || session.firstPrompt.slice(0, 40)) : "手写一个新的"));
    box.append(head);

    // Which ticket to merge into (merge only).
    const ml = el("label", "flabel", "并入哪个 ticket");
    const msel = el("select", "finput");
    for (const t of openTickets) { const o = el("option", null, t.title); o.value = t.path; msel.append(o); }
    ml.append(msel);
    msel.addEventListener("change", () => { if (kind === "merge") draft(); });
    box.append(ml);

    const tl = el("label", "flabel", "标题");
    const tin = el("input", "finput titlein");
    let titleTouched = false;
    tin.addEventListener("input", () => { titleTouched = true; });
    tl.append(tin);
    box.append(tl);

    const fl = el("label", "flabel", "关于哪个文件夹（可以空着）");
    const fin = el("input", "finput"); fin.setAttribute("list", "folderlist");
    fin.value = tilde(folder || (session && eff(session)) || (state.selected && !state.selected.startsWith("::") ? state.selected : "") || "");
    const dl = el("datalist"); dl.id = "folderlist";
    for (const f of [...state.sub.keys(), ...state.touchSub].slice(0, 400)) { const o = el("option"); o.value = tilde(f); dl.append(o); }
    const where = el("div", "muted small");
    fl.append(fin, dl, where);
    box.append(fl);

    const ta = el("textarea", "editor");
    let touched = false;
    ta.addEventListener("input", () => { touched = true; });
    box.append(ta);

    const foot = el("div", "mfoot");
    const status = el("span", "muted");
    const redo = el("button", null, "✨ 重新起草");
    const cancel = el("button", null, "取消");
    const save = el("button", "primary", "保存");
    foot.append(status, redo, cancel, save);
    box.append(foot);
    if (!session) redo.style.display = "none";

    function paint() {
      for (const [k, b] of Object.entries(kb)) b.classList.toggle("on", k === kind);
      const f = fin.value.trim();
      ml.style.display = kind === "merge" ? "" : "none";
      tl.style.display = kind === "merge" ? "none" : "";
      save.textContent = kind === "ticket" ? "保存为 Ticket" : kind === "findings" ? "保存为 Findings" : "并入这个 Ticket";
      where.textContent = kind === "ticket"
        ? `会存进 ~/.agent-finder/tickets/，并记下日期时间${f ? "和 " + f : ""}`
        : kind === "findings" ? `会存进 ~/.agent-finder/findings/ 里这周的文件夹，并记下日期时间${f ? "和 " + f : ""}`
        : "Claude 会把这个对话的新内容合并进选中的 ticket（补背景、勾掉做完的、加新的下一步）";
      if (!session && !ta.value) ta.value = kind === "ticket" ? "## 背景\n\n## 下一步\n- [ ] \n" : "- \n";
    }
    fin.addEventListener("input", paint);

    let draftSeq = 0, drafting = false;
    async function draft() {
      const seq = ++draftSeq;
      drafting = true;
      ta.value = ""; ta.disabled = true; touched = false;
      status.textContent = "Claude 正在起草…（20–60 秒；现在点保存也行，它会在后台写完）";
      try {
        const { text, title } = await api("/api/draft", { id: session.id, kind, ticket: kind === "merge" ? msel.value : undefined });
        if (seq !== draftSeq) return;
        ta.value = text.replace(/^\s*#\s+.+\n+/, "");
        if (!titleTouched && title) tin.value = title;
        status.textContent = "可以直接改，然后保存。";
      } catch (e) {
        if (seq !== draftSeq) return;
        status.textContent = "起草失败：" + e.message + "。可以自己写。";
      } finally {
        if (seq === draftSeq) { ta.disabled = false; drafting = false; }
      }
    }
    redo.addEventListener("click", draft);
    cancel.addEventListener("click", closeEditor);
    back.addEventListener("click", (e) => { if (e.target === back) closeEditor(); });
    save.addEventListener("click", async () => {
      let f = fin.value.trim();
      f = untilde(f);
      const pendingDraft = drafting && !!session;
      if (!pendingDraft && !ta.value.trim()) { status.textContent = "内容是空的"; return; }
      if (session && !(await okToClose([session.id]))) return;
      save.disabled = true; status.textContent = "保存中…";
      try {
        const r = await api("/api/save", {
          id: session ? session.id : null, kind, folder: f || null, title: tin.value.trim(),
          body: pendingDraft ? null : (kind === "merge" ? ta.value : ta.value), pending: pendingDraft,
          ticket: kind === "merge" ? msel.value : undefined,
        });
        closeEditor();
        flash((pendingDraft ? "已保存，Claude 写完会自动填进去：" : "已保存：") + tilde(r.path));
        if (session) await afterTriage([session.id]); else await load(false);
      } catch (e) { status.textContent = "没存上：" + e.message; save.disabled = false; }
    });

    document.body.append(back);
    paint();
    if (session) draft(); else { tin.focus(); }
  }
  function closeEditor() { const m = $("#modal"); if (m) m.remove(); }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeEditor(); });

  function flash(msg) {
    const f = el("div", "flash", msg); document.body.append(f);
    setTimeout(() => f.remove(), 3500);
  }

  /* ---------- after a conversation is dealt with ---------- */
  // Ask before closing a conversation that Claude is still working in.
  async function okToClose(ids) {
    const busy = ids.map((id) => state.byId.get(id)).filter((s) => s && s.active && !s.turnOver && terms.some((t) => t.sessionId === s.id));
    return !busy.length || confirm("这个对话里 Claude 好像还在干活。关掉它的终端吗？");
  }
  function closeTermsFor(ids) {
    for (const t of [...terms]) if (t.sessionId && ids.includes(t.sessionId)) closeTerm(t);
  }
  // Close its terminal, refresh, and in triage mode open the next pending one.
  async function afterTriage(ids) {
    closeTermsFor(ids);
    const wasCurrent = state.triageId && ids.includes(state.triageId);
    await load(false);
    if (wasCurrent) {
      const next = state.all.filter(inPending).find((s) => !s.active);
      if (next) startTriage(next);
      else { state.triageId = null; showTerms(false); flash("🎉 待处理全部处理完了"); renderFolder(); }
    }
  }
  function startTriage(s) {
    state.triageId = s.id;
    if (!s.active) openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: s.title || "对话" });
    else flash("这个对话还在进行中，没有自动打开");
    renderFolder();
  }

  /* ---------- plan usage ---------- */
  function renderUsage(u) {
    const host = $("#usage");
    if (!host) return;
    host.replaceChildren();
    if (!u || (!u.five && !u.week)) { host.textContent = "额度：等命令行 claude 对话跑一次后显示"; host.className = "usage muted"; return; }
    host.className = "usage";
    const now = Date.now();
    const part = (label, w) => {
      const sp = el("span", "uitem");
      if (!w) return null;
      const resetMs = (w.resets_at || 0) * 1000;
      if (resetMs && resetMs < now) { sp.textContent = `${label} 已重置`; return sp; }
      const pct = Math.round(w.used_percentage || 0);
      sp.textContent = `${label} ${pct}%`;
      sp.classList.toggle("warn", pct >= 80);
      const d = new Date(resetMs);
      sp.title = resetMs ? `${label}额度已用 ${pct}%，${d.toLocaleString()} 重置` : `${label}额度已用 ${pct}%`;
      return sp;
    };
    for (const x of [part("5h", u.five), part("本周", u.week)]) if (x) host.append(x);
    host.append(el("span", "muted small", "· " + ago(u.at)));
    host.title = "订阅额度（来自命令行 claude 的 status line，" + ago(u.at) + "更新）";
  }

  /* ---------- terminals ---------- */
  const terms = [];
  let activeTerm = null;

  // SF Mono (the Mac's own monospace, same as Terminal.app and Xcode) instead of Menlo;
  // PingFang covers Chinese. Colors match the app's dark panels instead of plain black.
  const openLink = (uri) => { if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank"); };
const WHEEL_SPEED = 1; // wheel events per line of scroll while Claude Code has the mouse
const TERM_FONT = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, "PingFang SC", monospace';
  const TERM_THEME = {
    background: "#1c1c1e", foreground: "#e5e5ea", cursor: "#e5e5ea", cursorAccent: "#1c1c1e",
    selectionBackground: "#3a5a8c", selectionForeground: "#ffffff",
    black: "#1c1c1e", red: "#ff6b6b", green: "#4cd98a", yellow: "#f2c55c", blue: "#5ea8ff", magenta: "#d18cff", cyan: "#5fd4e0", white: "#d1d1d6",
    brightBlack: "#6e6e73", brightRed: "#ff8a8a", brightGreen: "#7be6a8", brightYellow: "#ffd98a", brightBlue: "#8cc2ff", brightMagenta: "#e0b0ff", brightCyan: "#8ce6ef", brightWhite: "#ffffff",
  };
  function openTerm({ mode, id, cwd, label, path: notePath, quiet, kind, agent }) {
    if (mode === "resume") {
      const existing = terms.find((t) => t.sessionId === id);
      if (existing) return focusTerm(existing);
      const s = state.byId.get(id);
      if (s && s.active && !quiet && !confirm("这个对话最近 15 分钟内还有动静，可能正在别的窗口里运行。仍然在这里继续吗？")) return;
    }
    const wrap = el("div", "termwrap");
    $("#termhost").append(wrap);
    // Claude conversations get the chat view on top (read-only, from the log); the terminal below.
    const tbox = el("div", "termbox");
    const chat = id && mode !== "codex" && agent !== "codex" ? makeChat(id, wrap, () => t) : null;
    // Chat mode (Claude run through the Agent SDK, typed into from the page) for local
    // conversations; the terminal is one click away. Remote ones and tickets stay terminals.
    const chatFirst = chat && !isRemote(cwd || "") && ["resume", "new", "chore"].includes(mode) && pref("chat-sdk", true);
    if (chat) wrap.append(chat.el, chat.split);
    wrap.append(tbox);
    // Option-drag selects even while Claude Code is using the mouse itself.
    const term = new Terminal({ linkHandler: { activate: (e, uri) => openLink(uri), allowNonHttpProtocols: false }, fontSize: 13, lineHeight: 1.2, fontFamily: TERM_FONT, cursorBlink: true, theme: TERM_THEME, scrollback: 5000,
      macOptionClickForcesSelection: true, altClickMovesCursor: false, rightClickSelectsWord: false,
      allowProposedApi: true }); // for decorations (the read-aloud highlight)
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    // Plain URLs in the output, plus OSC 8 hyperlinks that Claude Code prints. In the Mac app
    // window.open is routed to NSWorkspace, so links open in the default browser.
    term.loadAddon(new WebLinksAddon.WebLinksAddon((e, uri) => openLink(uri)));
    term.open(tbox);
    const t = { term, fit, wrap, chat, label, sessionId: id || null, ws: null, startDir: mode === "chore" || kind === "chore" ? CHORES : cwd || null,
      // Where claude runs this conversation: new ones start in ~ (see claudeInHome on the server).
      runCwd: mode === "resume" ? cwd : state.home, startMode: mode, startCwd: cwd || "" };
    terms.push(t);
    showTerms(true);
    if (chatFirst) wrap.classList.add("chatmode");
    focusTerm(t);
    if (chatFirst) chat.connect(mode, cwd || "");
    else { fit.fit(); connectPty(t, { mode, cwd: cwd || "", path: notePath || "", kind: kind || "", agent: agent || "" }); }
    term.onData((d) => t.ws && t.ws.readyState === 1 && t.ws.send(d));
    // OSC 52: a program in the terminal asking to set the clipboard. Claude Code does this
    // when you select text in it (it draws that selection itself, so ⌘C has nothing to copy).
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(";") + 1);
      if (!b64 || b64 === "?") return true; // reading the clipboard: not allowed
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const text = new TextDecoder().decode(bytes);
        if (text) copyText(text);
      } catch {}
      return true;
    });
    // ⌘C copies the terminal's selection (with nothing selected it does nothing; ⌃C still interrupts).
    // When Claude Code owns the mouse, xterm sends just one wheel event per scroll gesture
    // event (and damps trackpad deltas), so long output scrolls slowly. Send one event per
    // line the wheel actually moved instead.
    let wheelAcc = 0;
    term.attachCustomWheelEventHandler((e) => {
      const core = term._core, mouse = core?.coreMouseService;
      if (term.modes.mouseTrackingMode === "none" || !mouse || e.shiftKey || !e.deltaY) return true;
      const cellH = core._renderService?.dimensions?.css?.cell?.height || 16;
      const cellW = core._renderService?.dimensions?.css?.cell?.width || 8;
      const lines = e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * term.rows : e.deltaY / cellH;
      wheelAcc += lines * WHEEL_SPEED;
      const n = Math.trunc(wheelAcc);
      if (n) {
        wheelAcc -= n;
        const r = term.element.querySelector(".xterm-screen").getBoundingClientRect();
        const col = Math.max(0, Math.min(term.cols - 1, Math.floor((e.clientX - r.left) / cellW)));
        const row = Math.max(0, Math.min(term.rows - 1, Math.floor((e.clientY - r.top) / cellH)));
        for (let i = 0; i < Math.min(Math.abs(n), 40); i++)
          mouse.triggerMouseEvent({ col, row, x: e.clientX - r.left, y: e.clientY - r.top, button: 4, action: n < 0 ? 0 : 1, ctrl: false, alt: false, shift: false });
      }
      e.preventDefault();
      return false;
    });
    term.attachCustomKeyEventHandler((e) => {
      // Esc while reading aloud stops the reading (and doesn't reach Claude).
      if (e.type === "keydown" && e.key === "Escape" && tts.term === term) { ttsStop(); e.preventDefault(); return false; }
      if (e.type === "keydown" && e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "c" && term.hasSelection()) {
        copyText(term.getSelection()); e.preventDefault(); return false;
      }
      return true;
    });
    tbox.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); termMenu(e, term); });
    // Scrolling the terminal folds the chat view away, to give the terminal the room.
    if (chat) tbox.addEventListener("wheel", () => chat.fold(true), { capture: true, passive: true });
    // Refit whenever the terminal's box changes size (chat folded / unfolded / dragged).
    // Kept on t: an observer nothing refers to can be garbage-collected and stop firing.
    // Fits again a moment later too: the first fit can land before the layout has settled.
    let roT = 0;
    const refitNow = () => { if (wrap.classList.contains("on")) try { fit.fit(); } catch {} };
    t.ro = new ResizeObserver(() => { refitNow(); clearTimeout(roT); roT = setTimeout(refitNow, 120); });
    t.ro.observe(tbox);
    // ⌥-click (no drag) reads aloud from the clicked sentence on; ⌥-drag still selects.
    let altDown = null;
    tbox.addEventListener("mousedown", (e) => { altDown = e.altKey && e.button === 0 ? { x: e.clientX, y: e.clientY } : null; }, true);
    tbox.addEventListener("mouseup", (e) => {
      if (!altDown || !e.altKey || Math.hypot(e.clientX - altDown.x, e.clientY - altDown.y) > 4) return;
      altDown = null; ttsFromClick(term, e);
    }, true);
    term.onResize(({ cols, rows }) => t.ws && t.ws.readyState === 1 && t.ws.send(`\x00resize:${cols}x${rows}`));
    renderTabs();
  }
  function connectPty(t, p) {
    const qs = new URLSearchParams({ t: token, id: t.sessionId || "", ...p, cols: t.term.cols, rows: t.term.rows });
    const ws = new WebSocket(`ws://${location.host}/pty?${qs}`);
    t.ws = ws;
    ws.onmessage = (e) => t.term.write(e.data);
    ws.onclose = () => { if (t.ws === ws) t.term.write("\r\n\x1b[90m[已结束]\x1b[0m\r\n"); };
  }
  // Moving a conversation between chat mode and the terminal: only one of them may run it.
  async function termToChat(t) {
    const working = t.chat.working();
    if (working && !confirm("Claude 正在终端里干活。切到聊天模式会停下它正在做的事。继续吗？")) return;
    const ws = t.ws; t.ws = null; try { ws && ws.close(); } catch {}
    t.term.reset();
    t.wrap.classList.add("chatmode");
    // Give the terminal's claude a moment to exit before the SDK opens the same conversation.
    await new Promise((r) => setTimeout(r, 400));
    const started = t.chat.hasTurns();
    t.chat.connect(started ? "resume" : t.startMode, started ? t.runCwd : t.startCwd);
  }
  async function chatToTerm(t) {
    if (t.chat.working() && !confirm("Claude 正在干活。切到终端会停下它正在做的事。继续吗？")) return;
    const started = t.chat.hasTurns();
    await t.chat.disconnect();
    t.wrap.classList.remove("chatmode");
    requestAnimationFrame(() => {
      try { t.fit.fit(); } catch {}
      connectPty(t, started ? { mode: "resume", cwd: t.runCwd || "" } : { mode: t.startMode, cwd: t.startCwd });
      t.term.focus();
    });
  }


  /* ---------- chat view (above a Claude terminal) ---------- */
  // Read-only: built from the conversation's log, which the claude in the terminal writes.
  // Each reply shows a one-line version (by Haiku) until you expand it. Your message sticks
  // to the top while you scroll through its reply, and the next one pushes it away.
  const mdHtml = (text) => { try { return DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true })); } catch { return ""; } };
  function toolList(tools, skipped) {
    const ul = el("div", "toollist");
    if (skipped) ul.append(el("div", "more", `…前面还有 ${skipped} 个`));
    for (const x of tools) {
      const r = el("div", "tl"); r.append(el("span", "tn", x.n), el("span", "tlab", x.l || "")); ul.append(r);
      if (x.r) ul.append(el("div", "tres" + (x.err ? " err" : ""), "⎿ " + x.r));
    }
    return ul;
  }
  // The text Claude is writing right now, read off the terminal screen: the log only gets it
  // once the whole answer is done. Claude Code marks each block with "⏺"; tool calls look like
  // "⏺ Name(…)". Takes the last block above the input box if it's text, else nothing.
  function screenDraft(term) {
    const buf = term.buffer.active, end = buf.length - 1, start = Math.max(0, end - 300);
    const lines = [];
    for (let y = start; y <= end; y++) { const l = buf.getLine(y); lines.push(l ? l.translateToString(true) : ""); }
    // The input box sits under the last horizontal rule.
    let bottom = lines.length;
    const rule = (l) => /^\s*[─━╭╰]{8,}|^\s*[╭╰][─━]/.test(l);
    for (let i = lines.length - 1; i >= 0; i--) if (rule(lines[i])) {
      bottom = i;
      // The box's top edge: another rule a few lines up (the prompt line sits between them).
      for (let j = i - 1; j >= Math.max(0, i - 8); j--) if (rule(lines[j])) { bottom = j; break; }
      break;
    }
    let head = -1;
    for (let i = bottom - 1; i >= 0; i--) {
      if (/^[⏺●]/.test(lines[i])) { head = i; break; }
      if (/^[>❯] /.test(lines[i])) return ""; // reached your message: nothing written yet this turn
    }
    if (head < 0 || /^[⏺●] [\w .:-]+\(/.test(lines[head]) || /^[⏺●] (Read|Update|Write|Search|Fetch|Bash|Web|Task|Agent)\b/.test(lines[head])) return "";
    const out = [];
    for (let i = head; i < bottom; i++) {
      const l = lines[i];
      if (i > head && /^\S/.test(l) && !/^[⏺●]/.test(l)) break; // a spinner / status line
      out.push(i === head ? l.replace(/^[⏺●]\s?/, "") : l.replace(/^  /, ""));
    }
    return out.join("\n").replace(/\s+$/, "");
  }
  function makeChat(id, wrap, getT) {
    const box = el("div", "chat");
    const bar = el("div", "chatbar");
    const scroller = el("div", "chatscroll");
    const split = el("div", "chatsplit"); split.title = "拖动调整高度，双击恢复";
    // Chat mode only: a box to type into, and Claude's questions as buttons.
    const askBox = el("div", "askbox"); askBox.hidden = true;
    const inRow = el("div", "chatinput");
    const ta = el("textarea"); ta.rows = 1; ta.placeholder = "给 Claude 发消息（Enter 发送，⇧Enter 换行，Esc 打断）";
    const sendB = el("button", "send", "发送"), stopB = el("button", "stopb", "■ 停");
    stopB.title = "打断 Claude（Esc）";
    inRow.append(ta, stopB, sendB);
    box.append(bar, scroller, askBox, inRow);
    let live = null; // chat mode: { ws, busy, partial, tool, asks, ended, sentAt, pending }
    let pendingNode = null; // your message, sent but not in the log yet
    const nodes = new Map(); // uuid -> {sec, me, reply, meta, key}
    const open = new Set(); // replies expanded to full
    const asked = new Set(); // summaries requested
    const seenLive = new Set(); // replies seen while Claude was still writing them: they stay open when done
    // How tall each turn's sticky message is, so the reply's summary can stick just under it.
    const meRO = new ResizeObserver((es) => { for (const e of es) e.target.parentElement && e.target.parentElement.style.setProperty("--meh", e.target.offsetHeight + "px"); });
    const untilSummary = new Set(); // ...but only until their short version arrives
    let sig = "", folded = false, lastUser = "", timer = 0, stopped = false, working = false;
    const savedH = pref("chat-h", null);
    if (savedH) box.style.height = savedH + "%";

    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { const u = e.target.dataset.uuid; io.unobserve(e.target); askSummary(u); }
    }, { root: scroller });
    async function askSummary(uuid) {
      if (asked.has(uuid)) return; asked.add(uuid);
      try {
        const r = await api("/api/turn-summary", { id, uuid }); const n = nodes.get(uuid);
        // A reply you watched being written folds to its short version once that's ready.
        if (untilSummary.delete(uuid) && r.summary) open.delete(uuid);
        if (n) { n.turn.summary = r.summary; paint(n); }
      }
      catch { asked.delete(uuid); }
    }
    function paint(n) {
      const t = n.turn;
      if (!t.done) seenLive.add(t.uuid);
      else if (seenLive.delete(t.uuid) && t.reply && !t.short) {
        for (const u of [...open]) { open.delete(u); const o = nodes.get(u); if (o && o !== n) paint(o); }
        open.add(t.uuid); untilSummary.add(t.uuid);
      }
      const full = open.has(t.uuid) || t.short;
      // While Claude is still working the whole reply so far is shown, in the green frame;
      // once it's done it folds to the short version (unless you expanded it).
      n.reply.classList.toggle("full", open.has(t.uuid) || !t.done);
      n.reply.classList.toggle("working", !t.done);
      n.reply.classList.toggle("clickable", !!(t.done && t.reply && !t.short));
      if (!t.done) {
        // Claude writes its text mostly at the end, so show what it's doing meanwhile.
        n.reply.innerHTML = (t.reply ? mdHtml(t.reply) : "");
        const tt = getT(), isLast = n === lastNode();
        const draft = !isLast ? "" : live ? live.partial : tt ? screenDraft(tt.term) : "";
        if (draft) n.reply.insertAdjacentHTML("beforeend", `<div class="draft">${mdHtml(draft)}</div>`);
        if (isLast && live && live.tool) n.reply.append(el("div", "tl now", `正在用 ${live.tool}…`));
        if (t.tools.length) n.reply.append(toolList(t.tools.slice(-6), t.tools.length > 6 ? t.tools.length - 6 : 0));
        n.reply.insertAdjacentHTML("beforeend", `<div class="typing"><span></span><span></span><span></span></div>`);
      } else if (!t.reply) n.reply.innerHTML = `<span class="muted">（这次只用了工具，没写文字）</span>`;
      else if (full) {
        n.reply.innerHTML = mdHtml(t.reply);
        // A long reply shown in full still gets its short version, on top.
        if (!t.short) {
          if (t.summary) n.reply.prepend(el("div", "sum", t.summary));
          else askSummary(t.uuid);
        }
        if (open.has(t.uuid) && t.tools.length) { const d = el("details", "toolsall"); d.append(el("summary", null, `用了 ${t.tools.length} 个工具`), toolList(t.tools, 0)); n.reply.append(d); }
      }
      else if (t.summary) n.reply.textContent = t.summary;
      else { n.reply.innerHTML = `<span class="muted">正在概括…</span>`; n.reply.dataset.uuid = t.uuid; io.observe(n.reply); }
      n.meta.replaceChildren();
      if (t.tools.length) { const s = el("span", "tools", `🔧 ${t.tools.length}`); s.title = [...new Set(t.tools.map((x) => x.n))].join("、"); n.meta.append(s); }
      if (t.done && t.reply && !t.short) {
        const b = el("button", "expand", open.has(t.uuid) ? "收起" : "展开");
        b.addEventListener("click", () => toggle(n));
        n.meta.append(b);
      }
      if (t.interrupted) n.meta.append(el("span", "muted", "已打断"));
    }
    // Expand / fold a finished long reply. One open at a time: opening this one closes the others.
    function toggle(n) {
      const t = n.turn;
      if (!t.done || !t.reply || t.short) return;
      untilSummary.delete(t.uuid);
      if (open.has(t.uuid)) { open.delete(t.uuid); paint(n); return; }
      for (const u of [...open]) { open.delete(u); const o = nodes.get(u); if (o) paint(o); }
      open.add(t.uuid); paint(n);
    }
    const lastNode = () => { if (pendingNode) return pendingNode; let l = null; for (const v of nodes.values()) l = v; return l; };
    function add(t) {
      const sec = el("section", "turn");
      const me = el("div", "me"), mb = el("div", "bubble", t.user);
      mb.title = "点一下看全部"; mb.addEventListener("click", () => mb.classList.toggle("all"));
      me.append(mb);
      const them = el("div", "them"), reply = el("div", "bubble reply"), meta = el("div", "meta");
      // A click anywhere on a reply expands or folds it (links open; selecting text doesn't count).
      reply.addEventListener("click", (e) => {
        const a = e.target.closest("a"); if (a) { e.preventDefault(); openLink(a.href); return; }
        if (e.target.closest("details, pre, code")) return;
        const sel = window.getSelection(); if (sel && !sel.isCollapsed && reply.contains(sel.anchorNode)) return;
        const n = [...nodes.values()].find((x) => x.reply === reply); if (n) toggle(n);
      });
      them.append(reply, meta);
      sec.append(me, them);
      meRO.observe(me);
      const n = { sec, me, reply, meta, turn: t };
      nodes.set(t.uuid, n); paint(n);
      return sec;
    }
    function render(turns) {
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
      if (!turns.length) scroller.replaceChildren(el("div", "chatempty", "还没有对话内容。"));
      else if (scroller.querySelector(".chatempty")) scroller.replaceChildren();
      for (const t of turns) {
        const n = nodes.get(t.uuid);
        if (!n) { scroller.append(add(t)); continue; }
        const k = (x) => [x.reply.length, x.done, x.summary, x.tools.length, x.interrupted].join("|");
        if (k(n.turn) !== k(t)) { if (!t.summary && n.turn.summary) t.summary = n.turn.summary; n.turn = t; paint(n); }
      }
      const last = turns[turns.length - 1];
      lastUser = last ? last.user : "";
      if (pendingNode && turns.length > live.sentAt) { pendingNode.sec.remove(); pendingNode = null; }
      if (pendingNode) { scroller.append(pendingNode.sec); lastUser = pendingNode.turn.user; }
      paintBar();
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    }
    function paintBar() {
      const modeB = el("button", "modeb", live ? "⌨ 终端" : "💬 聊天");
      modeB.title = live ? "换回终端里的 claude 接着这个对话" : "换成聊天模式：在这里打字，Claude 的提问变成按钮";
      modeB.addEventListener("click", (e) => { e.stopPropagation(); const t = getT(); if (t) (live ? chatToTerm(t) : termToChat(t)); });
      bar.replaceChildren(...(live ? [] : [el("span", "arrow", folded ? "▸" : "▾")]), el("span", "who", "我："), el("span", "txt", lastUser || "…"), modeB);
      bar.title = live ? "" : folded ? "鼠标停在这里或点一下展开对话" : "点一下收起对话";
    }
    async function poll() {
      if (stopped) return;
      const t = getT();
      if (t && wrap.classList.contains("on") && !document.hidden) {
        try {
          const r = await api(`/api/turns?id=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`);
          if (!r.same) { sig = r.sig; render(r.turns); working = (live && live.busy) || (r.turns.length > 0 && !r.turns[r.turns.length - 1].done); }
          else if (live) working = live.busy;
          else if (working) { const n = lastNode(); if (n && !n.turn.done) { const b = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40; paint(n); if (b) scroller.scrollTop = scroller.scrollHeight; } }
        } catch (e) { if (!nodes.size) scroller.replaceChildren(el("div", "chatempty", "等对话记录出来…")); }
      }
      timer = setTimeout(poll, working ? 1000 : 2500);
    }
    const pollNow = () => { clearTimeout(timer); poll(); };
    const refit = () => requestAnimationFrame(() => { const t = getT(); if (t) try { t.fit.fit(); } catch {} });
    function fold(on) {
      if (folded === on || (on && live)) return;
      folded = on; box.classList.toggle("folded", on); split.classList.toggle("hidden", on); paintBar(); refit();
      if (!on) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
    }
    // Nothing up here takes typing, so after any click the keyboard goes back to the terminal
    // (unless you just selected some text to copy).
    box.addEventListener("mouseup", () => setTimeout(() => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && box.contains(sel.anchorNode)) return;
      if (live) { if (document.activeElement !== ta) ta.focus(); return; }
      const t = getT(); if (t) t.term.focus();
    }, 0));
    box.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.target === ta || e.target.closest(".askbox")) return;
      if (live) { ta.focus(); return; }
      const t = getT(); if (t) { t.term.focus(); }
    });
    bar.addEventListener("click", () => { if (!live) fold(!folded); });
    bar.addEventListener("wheel", (e) => { if (e.deltaY < 0) fold(false); }, { passive: true });
    // Resting the mouse on the folded bar for a moment unfolds it (a quick pass over it doesn't).
    let hoverT = 0;
    bar.addEventListener("mouseenter", () => { if (folded) hoverT = setTimeout(() => fold(false), 250); });
    bar.addEventListener("mouseleave", () => clearTimeout(hoverT));
    // Drag the line between chat and terminal.
    split.addEventListener("pointerdown", (e) => {
      e.preventDefault(); split.setPointerCapture(e.pointerId); document.body.classList.add("resizing");
      const top = wrap.getBoundingClientRect();
      // The terminal keeps at least ~9 rows, so Claude Code's input box always fits.
      const maxPct = Math.max(15, ((top.height - 170) / top.height) * 100);
      const move = (ev) => { const pct = Math.max(15, Math.min(maxPct, ((ev.clientY - top.top) / top.height) * 100)); box.style.height = pct + "%"; refit(); };
      const up = () => {
        split.releasePointerCapture(e.pointerId); document.body.classList.remove("resizing");
        split.removeEventListener("pointermove", move); split.removeEventListener("pointerup", up);
        setPref("chat-h", Math.round(parseFloat(box.style.height)));
      };
      split.addEventListener("pointermove", move); split.addEventListener("pointerup", up);
    });
    split.addEventListener("dblclick", () => { box.style.height = ""; setPref("chat-h", null); refit(); });
    /* --- chat mode: Claude through the Agent SDK, over /chat --- */
    let repaintQ = false;
    function repaintLive() {
      if (repaintQ) return; repaintQ = true;
      requestAnimationFrame(() => {
        repaintQ = false;
        const n = lastNode(); if (!n || n.turn.done) return;
        const b = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
        paint(n); if (b) scroller.scrollTop = scroller.scrollHeight;
      });
    }
    function paintInput() {
      box.classList.toggle("busy", !!(live && live.busy));
      stopB.hidden = !(live && live.busy);
      sendB.disabled = !live; // after a dropped connection, sending reconnects
    }
    function connect(mode, cwd) {
      const qs = new URLSearchParams({ t: token, id, mode, cwd: cwd || "" });
      const ws = new WebSocket(`ws://${location.host}/chat?${qs}`);
      live = { ws, mode, cwd, busy: false, partial: "", tool: "", asks: new Map(), ended: false, sentAt: 0 };
      const L = live;
      fold(false); paintBar(); paintInput();
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === "hello") {
          L.busy = m.busy; L.partial = m.partial || ""; L.tool = m.tool || "";
          for (const a of m.asks || []) L.asks.set(a.rid, a.questions);
          renderAsks(); paintInput(); pollNow();
        } else if (m.t === "busy") { L.busy = m.busy; working = m.busy; paintInput(); pollNow(); }
        else if (m.t === "partial") { L.partial = m.text; repaintLive(); }
        else if (m.t === "delta") { L.partial += m.d; L.tool = ""; repaintLive(); }
        else if (m.t === "tool") { L.tool = m.name; repaintLive(); }
        else if (m.t === "logged") { L.partial = ""; L.tool = ""; pollNow(); }
        else if (m.t === "result") {
          L.busy = m.busy; L.partial = ""; L.tool = "";
          if (m.error) sysNote("出错了：" + m.error);
          paintInput(); pollNow();
        }
        else if (m.t === "ask") { L.asks.set(m.rid, m.questions); renderAsks(); }
        else if (m.t === "askdone") { L.asks.delete(m.rid); renderAsks(); }
        else if (m.t === "error") sysNote(m.msg);
        else if (m.t === "ended") L.ended = true;
      };
      ws.onclose = () => {
        L.ended = true; L.busy = false; L.asks.clear();
        if (L.onEnd) return L.onEnd();
        if (live !== L) return;
        renderAsks(); paintInput();
        if (!stopped) {
          // The server ends a quiet conversation's process when nobody is connected, and a
          // restart drops the connection: reconnect on the next message you send.
          L.dropped = true;
        }
      };
      requestAnimationFrame(() => ta.focus());
    }
    function sysNote(text) { scroller.append(el("div", "chatsys", text)); scroller.scrollTop = scroller.scrollHeight; }
    function disconnect() {
      return new Promise((resolve) => {
        const L = live; if (!L) return resolve();
        live = null; renderAsks(); paintInput(); paintBar();
        if (pendingNode) { pendingNode.sec.remove(); pendingNode = null; }
        if (L.ws.readyState > 1) return resolve();
        L.onEnd = resolve;
        try { L.ws.send(JSON.stringify({ t: "stop" })); } catch { resolve(); }
        setTimeout(resolve, 5000);
      });
    }
    function sendText() {
      const text = ta.value.replace(/\s+$/, "");
      if (!text.trim() || !live) return;
      if (live.ended || live.ws.readyState !== 1) {
        // Reconnect (as a resume now that the conversation exists), then send.
        connect(nodes.size || live.sentAt ? "resume" : live.mode, nodes.size || live.sentAt ? getT().runCwd : live.cwd);
        const L = live; L.ws.addEventListener("open", () => { L.ws.send(JSON.stringify({ t: "send", text })); }, { once: true });
      } else live.ws.send(JSON.stringify({ t: "send", text }));
      live.busy = true; live.sentAt = nodes.size; live.partial = ""; live.tool = "";
      working = true;
      ta.value = ""; autoGrow(); paintInput();
      if (pendingNode) pendingNode.sec.remove();
      pendingNode = null;
      const sec = add({ uuid: "__pending", user: text, reply: "", tools: [], done: false });
      pendingNode = nodes.get("__pending"); nodes.delete("__pending");
      scroller.append(sec); lastUser = text; paintBar();
      scroller.scrollTop = scroller.scrollHeight;
    }
    function autoGrow() { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 200) + "px"; }
    ta.addEventListener("input", autoGrow);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendText(); }
      else if (e.key === "Escape" && live && live.busy) { e.preventDefault(); live.ws.send(JSON.stringify({ t: "interrupt" })); }
      e.stopPropagation();
    });
    sendB.addEventListener("click", sendText);
    stopB.addEventListener("click", () => live && live.ws.readyState === 1 && live.ws.send(JSON.stringify({ t: "interrupt" })));
    // Claude's AskUserQuestion: each question with its options as buttons, and a box for your own answer.
    function renderAsks() {
      askBox.replaceChildren();
      const first = live && [...live.asks][0];
      askBox.hidden = !first;
      if (!first) return;
      const [rid, questions] = first;
      const picked = questions.map(() => new Set()), other = questions.map(() => "");
      const submit = () => {
        const answers = {};
        questions.forEach((q, i) => { const v = [...picked[i], ...(other[i].trim() ? [other[i].trim()] : [])]; if (v.length) answers[q.question] = v.join(", "); });
        if (Object.keys(answers).length < questions.length) return flash("每个问题都要选一个");
        live.ws.send(JSON.stringify({ t: "answer", rid, answers }));
        live.asks.delete(rid); renderAsks();
      };
      const single = questions.length === 1 && !questions[0].multiSelect;
      questions.forEach((q, i) => {
        const qd = el("div", "askq");
        const h = el("div", "askh"); if (q.header) h.append(el("span", "chip", q.header)); h.append(el("span", null, q.question)); qd.append(h);
        const opts = el("div", "askopts");
        for (const o of q.options || []) {
          const b = el("button", "askopt"); b.append(el("b", null, o.label)); if (o.description) b.append(el("span", null, o.description));
          b.addEventListener("click", () => {
            if (q.multiSelect) { picked[i].has(o.label) ? picked[i].delete(o.label) : picked[i].add(o.label); b.classList.toggle("on"); return; }
            picked[i] = new Set([o.label]); other[i] = "";
            opts.querySelectorAll(".askopt").forEach((x) => x.classList.toggle("on", x === b));
            if (single) submit();
          });
          opts.append(b);
        }
        const oi = el("input", "askother"); oi.placeholder = "或者自己写…";
        oi.addEventListener("input", () => { other[i] = oi.value; if (!q.multiSelect && oi.value) { picked[i].clear(); opts.querySelectorAll(".askopt").forEach((x) => x.classList.remove("on")); } });
        oi.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && !e.isComposing) submit(); });
        opts.append(oi);
        qd.append(opts); askBox.append(qd);
      });
      const row = el("div", "askrow");
      const skip = el("button", null, "不回答"); skip.addEventListener("click", () => { live.ws.send(JSON.stringify({ t: "answer", rid, answers: null })); live.asks.delete(rid); renderAsks(); });
      row.append(skip);
      if (!single) { const ok = el("button", "primary", "提交"); ok.addEventListener("click", submit); row.append(ok); }
      askBox.append(row);
      scroller.scrollTop = scroller.scrollHeight;
    }
    paintBar(); paintInput();
    setTimeout(poll, 0); // after the terminal object exists
    return { el: box, split, fold, connect, disconnect, focus: () => ta.focus(),
      working: () => working || !!(live && live.busy), hasTurns: () => nodes.size > 0 || !!pendingNode,
      stop() { stopped = true; clearTimeout(timer); io.disconnect(); meRO.disconnect(); if (live) { try { live.ws.close(); } catch {} } } };
  }

  // Clipboard: through the Mac app's native bridge when there is one, else the browser API.
  const clipBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.clip;
  // Old-style copy through a hidden text box; works in browsers that block the clipboard API.
  function execCopy(text) {
    const back = document.activeElement;
    const ta = el("textarea"); ta.value = text;
    Object.assign(ta.style, { position: "fixed", top: "0", left: "0", opacity: "0" });
    document.body.append(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch {}
    ta.remove(); if (back && back.focus) back.focus();
    return ok;
  }
  async function copyText(text) {
    try {
      if (clipBridge) await clipBridge.postMessage({ op: "copy", text });
      else if (!execCopy(text)) await navigator.clipboard.writeText(text);
      flash("已拷贝");
    } catch (err) { flash("没拷贝成功：" + err.message); }
  }
  async function readClipboard() {
    return clipBridge ? await clipBridge.postMessage({ op: "read" }) : await navigator.clipboard.readText();
  }

  /* ---------- read aloud (⌥-click in a terminal) ---------- */
  // macOS's own speech voices through the Web Speech API: no server, works offline.
  // Better voices: System Settings → Accessibility → Spoken Content → System voice → Manage Voices.
  const tts = { term: null, queue: [], i: 0, decos: [], hl: null };
  const ttsBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.tts;
  const CJK = /[㐀-鿿豈-﫿]/;
  const SPEAKABLE = /[\p{L}\p{N}]/u;
  // Box drawing, bullets and Claude Code's UI glyphs: shown, not read.
  const JUNK = /[─-▟⠀-⣿⏺●•◦▪■□▸▹►▶✻✶✳✢✽⎿⎡⎣⎤⎦…·|`*#>_~]/g;
  function pickVoice(zh) {
    const vs = speechSynthesis.getVoices().filter((v) => zh ? /^zh(-|_)?(CN|Hans)?/i.test(v.lang) && !/HK|TW/i.test(v.lang) : /^en(-|_)US/i.test(v.lang));
    // Best first: downloaded Premium/Enhanced/Siri voices, then the standard readers; never the joke voices.
    const NOVELTY = /Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Wobble|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Zarvox|Grandma|Grandpa|Rocko|Junior|Ralph|Fred|Kathy/i;
    const GOOD = /Tingting|Lili|Lilian|Yu-?shu|Samantha|Ava|Allison|Susan|Zoe|Evan|Nathan|Tom/i;
    const score = (v) => (NOVELTY.test(v.name) ? -10 : 0) + (/premium/i.test(v.name) ? 6 : /enhanced|siri/i.test(v.name) ? 5 : 0) + (GOOD.test(v.name) ? 3 : 0) + (v.default ? 1 : 0);
    return vs.sort((a, b) => score(b) - score(a))[0] || null;
  }
  // One wrapped line group of the buffer, as text plus each character's cell, starting at row y.
  function logicalLine(buf, y, cols) {
    let start = y; while (start > 0 && buf.getLine(start) && buf.getLine(start).isWrapped) start--;
    let end = y; while (buf.getLine(end + 1) && buf.getLine(end + 1).isWrapped) end++;
    const chars = [];
    for (let r = start; r <= end; r++) {
      const line = buf.getLine(r);
      for (let x = 0; x < cols; x++) {
        const c = line.getCell(x); if (!c) continue;
        const w = c.getWidth(); if (w === 0) continue; // second half of a wide character
        chars.push({ ch: c.getChars() || " ", r, x, w });
      }
    }
    return { start, end, chars };
  }
  // Split a logical line into sentences (ends at 。！？；!?; or ". "), each with its cells.
  // Split a stream of characters into sentences: ends at 。！？；!?; or ". " / ": ".
  // Very long runs (code, tables) are also cut at line ends so nothing reads forever.
  function sentencesOf(chars) {
    const out = []; let cur = [];
    const flush = () => { if (cur.length) out.push(cur); cur = []; };
    chars.forEach((c, k) => {
      cur.push(c);
      const nx = chars[k + 1];
      if ("。！？；!?;".includes(c.ch) || (".:：".includes(c.ch) && (!nx || nx.ch === " "))) flush();
      else if (c.eol && cur.length > 300) flush();
    });
    flush();
    return out.map((cs) => {
      const text = cs.map((c) => c.ch).join("").replace(JUNK, " ").replace(/\s+/g, " ").trim()
        .replace(/^(?:[-+]|\d+[.)、])\s+/, ""); // list markers aren't read
      return { cells: cs.filter((c) => !c.virtual), text };
    });
  }
  // Claude Code wraps its own text (real line breaks), so a sentence often spans several
  // lines. Lines are joined into paragraphs; a paragraph ends at a blank line, a rule, or
  // a line that starts a new item (⏺ bullet, list marker, heading, quote).
  const ITEM_START = /^\s*([⏺●•◦▪■▸►*>#-]|\d+[.)、]\s|⎿)/;
  const lineText = (L) => L.chars.map((c) => c.ch).join("");
  const isRule = (L, cols) => L.chars.filter((c) => /[─━═]/.test(c.ch)).length > cols / 2;
  const isBlank = (L) => !SPEAKABLE.test(lineText(L).replace(JUNK, ""));
  function trimmedCells(L) {
    let a = 0, b = L.chars.length;
    while (a < b && /\s/.test(L.chars[a].ch)) a++;
    while (b > a && /\s/.test(L.chars[b - 1].ch)) b--;
    return L.chars.slice(a, b);
  }
  function ttsFromClick(term, e) {
    if (!ttsBridge && !window.speechSynthesis) return flash("这里不支持朗读");
    const screen = term.element.querySelector(".xterm-screen");
    const rect = screen.getBoundingClientRect();
    const col = Math.floor((e.clientX - rect.left) / (rect.width / term.cols));
    const row = Math.floor((e.clientY - rect.top) / (rect.height / term.rows));
    if (col < 0 || row < 0 || col >= term.cols || row >= term.rows) return;
    const buf = term.buffer.active, cols = term.cols;
    const y = buf.viewportY + row;
    // Walk back to the start of the clicked paragraph.
    let L0 = logicalLine(buf, y, cols);
    while (L0.start > 0 && !ITEM_START.test(lineText(L0)) && !isBlank(L0) && !isRule(L0, cols)) {
      const prev = logicalLine(buf, L0.start - 1, cols);
      if (isBlank(prev) || isRule(prev, cols)) break;
      L0 = prev;
    }
    // Then read forward, paragraph by paragraph, to the end (or Claude Code's input box).
    const all = [];
    let para = [];
    const endPara = () => { for (const s of sentencesOf(para)) if (SPEAKABLE.test(s.text)) all.push(s); para = []; };
    let ly = L0.start;
    while (ly < buf.length) {
      const L = logicalLine(buf, ly, cols);
      ly = L.end + 1;
      if (isRule(L, cols)) { if (L.start > y) break; endPara(); continue; }
      if (isBlank(L)) { endPara(); continue; }
      if (ITEM_START.test(lineText(L))) endPara();
      const cells = trimmedCells(L);
      if (para.length && cells.length) {
        const last = para[para.length - 1].ch, next = cells[0].ch;
        // Chinese joins straight on; anything else gets a space between the lines.
        if (!(CJK.test(last) && CJK.test(next))) para.push({ ch: " ", virtual: true });
      }
      para.push(...cells);
      if (para.length) para[para.length - 1] = { ...para[para.length - 1], eol: true };
    }
    endPara();
    // Start at the clicked sentence (or the first one after the click, if it hit a gap).
    const hit = (c) => c.r === y && col >= c.x && col < c.x + c.w;
    const after = (c) => c.r > y || (c.r === y && c.x >= col);
    let k = all.findIndex((s) => s.cells.some(hit));
    if (k < 0) k = all.findIndex((s) => s.cells.length && after(s.cells[0]));
    const queue = k < 0 ? [] : all.slice(k);
    if (!queue.length) return flash("这里没有能读的字");
    ttsStop();
    tts.term = term; tts.queue = queue; tts.i = 0;
    ttsButton(true);
    // The voice list loads in the background; wait for it so the good voices get picked.
    if (ttsBridge || speechSynthesis.getVoices().length) ttsNext();
    else {
      let started = false;
      const go = () => { if (!started && tts.queue === queue) { started = true; ttsNext(); } };
      speechSynthesis.addEventListener("voiceschanged", go, { once: true });
      setTimeout(go, 1500);
    }
  }
  // A "■ 停止朗读" button over the terminal while reading (Esc only works when the terminal has focus).
  // Reading speed, remembered; 1.0 = the voice's normal pace. Takes effect from the next sentence.
  let ttsRate = pref("ttsRate", 1.1);
  const fmtRate = (r) => r.toFixed(1) + "×";
  // While reading: a small bar over the terminal's top right — slower / speed / faster / stop.
  function ttsButton(on) {
    let b = $("#ttsStop");
    if (!on) { if (b) b.remove(); return; }
    if (b) return;
    b = el("div", "tts-bar"); b.id = "ttsStop";
    const rate = el("span", "tts-rate", fmtRate(ttsRate)); rate.title = "朗读速度（从下一句开始生效）";
    const step = (d) => {
      ttsRate = Math.round(Math.min(2, Math.max(0.6, ttsRate + d)) * 10) / 10;
      setPref("ttsRate", ttsRate); rate.textContent = fmtRate(ttsRate);
      if (tts.term) tts.term.focus();
    };
    const btn = (label, title, fn) => { const x = el("button", null, label); x.title = title; x.addEventListener("click", fn); return x; };
    b.append(btn("−", "慢一点", () => step(-0.1)), rate, btn("+", "快一点", () => step(0.1)),
      btn("■ 停止", "停止朗读（也可以在终端里按 Esc）", () => ttsStop()));
    $("#terms").append(b);
  }
  function ttsNext() {
    const { term, queue } = tts;
    if (!term || tts.i >= queue.length) return ttsStop();
    const s = queue[tts.i];
    // Highlight the sentence being read and keep it in view. Decorations, not the selection:
    // a click or Claude Code redrawing the screen would clear a selection.
    ttsHighlight(term, s.cells);
    const a = s.cells[0];
    const buf = term.buffer.active;
    if (a.r < buf.viewportY || a.r >= buf.viewportY + term.rows) term.scrollToLine(Math.max(0, a.r - 2));
    const zh = CJK.test(s.text);
    if (ttsBridge) {
      // In the Mac app: macOS's native speech, which has the Premium voices.
      ttsBridge.postMessage({ op: "speak", text: s.text, lang: zh ? "zh" : "en", rate: ttsRate })
        .then((done) => { if (done && tts.queue === queue) { tts.i++; ttsNext(); } })
        .catch(() => { if (tts.queue === queue) ttsStop(); });
      return;
    }
    const u = new SpeechSynthesisUtterance(s.text);
    const v = pickVoice(zh);
    if (v) u.voice = v; u.lang = v ? v.lang : zh ? "zh-CN" : "en-US";
    u.rate = ttsRate;
    u.onend = () => { if (tts.queue === queue) { tts.i++; ttsNext(); } };
    u.onerror = u.onend;
    speechSynthesis.speak(u);
  }
  // Our own overlay, not xterm decorations: those don't follow scrolling in the Mac app's
  // WebKit. One purple box per terminal row, repositioned on every scroll and render.
  function ttsUnhighlight() {
    for (const d of tts.decos) try { d.dispose(); } catch {}
    tts.decos = [];
    if (tts.hl) { tts.hl.box.remove(); tts.hl = null; }
  }
  // The cells of one terminal row: [{ch, x, w}] (the second half of a wide character skipped).
  function rowCells(buf, r, cols) {
    const line = buf.getLine(r); if (!line) return [];
    const out = [];
    for (let x = 0; x < cols; x++) {
      const c = line.getCell(x); if (!c) continue;
      const w = c.getWidth(); if (w === 0) continue;
      out.push({ ch: c.getChars() || " ", x, w });
    }
    return out;
  }
  // Where frag (a list of characters) sits in row r: [x0, x1] of the first match at or after
  // column `at` (or anywhere when at is null), else null.
  function findInRow(buf, r, cols, frag, at) {
    const cells = rowCells(buf, r, cols);
    for (let i = 0; i + frag.length <= cells.length; i++) {
      if (at != null && cells[i].x !== at) continue;
      let ok = true;
      for (let k = 0; k < frag.length; k++) if (cells[i + k].ch !== frag[k]) { ok = false; break; }
      if (ok) { const last = cells[i + frag.length - 1]; return [cells[i].x, last.x + last.w]; }
      if (at != null) return null;
    }
    return null;
  }
  // Keep the highlight on the sentence's TEXT, not on fixed rows: Claude Code sometimes
  // scrolls by redrawing the screen itself, so the same row then holds other text.
  // Each redraw: still where it was? keep it. Otherwise look for it on screen; not there = hide.
  function ttsLocate(h) {
    const { term, frags } = h;
    const buf = term.buffer.active, cols = term.cols;
    if (frags.every((f) => findInRow(buf, f.r, cols, f.chars, f.x0))) return true;
    const top = buf.viewportY;
    for (let R = top; R < top + term.rows; R++) {
      const first = findInRow(buf, R, cols, frags[0].chars, null);
      if (!first) continue;
      const found = [first];
      for (let k = 1; k < frags.length && found.length === k; k++) {
        const m = findInRow(buf, R + k, cols, frags[k].chars, null);
        if (m) found.push(m);
      }
      if (found.length === frags.length) {
        frags.forEach((f, k) => { f.r = R + k; [f.x0, f.x1] = found[k]; });
        return true;
      }
    }
    return false;
  }
  function ttsDraw() {
    const h = tts.hl; if (!h) return;
    const { term, box } = h;
    const screen = term.element && term.element.querySelector(".xterm-screen");
    if (!screen) return;
    box.replaceChildren();
    if (!ttsLocate(h)) return;
    const cw = screen.clientWidth / term.cols, ch = screen.clientHeight / term.rows;
    const top = term.buffer.active.viewportY;
    for (const f of h.frags) {
      const vr = f.r - top;
      if (vr < 0 || vr >= term.rows) continue;
      const d = el("div", "tts-hl");
      Object.assign(d.style, { left: f.x0 * cw + "px", top: vr * ch + "px", width: (f.x1 - f.x0) * cw + "px", height: ch + "px" });
      box.append(d);
    }
  }
  function ttsHighlight(term, cells) {
    ttsUnhighlight();
    // One fragment per row the sentence covers: its row, columns and characters.
    const byRow = new Map();
    for (const c of cells) { const a = byRow.get(c.r) || []; a.push(c); byRow.set(c.r, a); }
    const frags = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([r, cs]) => {
      cs.sort((a, b) => a.x - b.x);
      return { r, x0: cs[0].x, x1: cs[cs.length - 1].x + cs[cs.length - 1].w, chars: cs.map((c) => c.ch) };
    });
    if (!frags.length) return;
    const screen = term.element.querySelector(".xterm-screen");
    const box = el("div", "tts-hlbox");
    screen.append(box);
    tts.hl = { term, box, frags };
    if (!term._ttsHooked) { // once per terminal: keep the box on the text as it scrolls or redraws
      term._ttsHooked = true;
      const redraw = () => { if (tts.hl && tts.hl.term === term) ttsDraw(); };
      term.onScroll(redraw); term.onRender(redraw); term.onResize(redraw);
    }
    ttsDraw();
  }
  function ttsStop() {
    tts.term = null; tts.queue = []; tts.i = 0;
    ttsButton(false);
    try { if (ttsBridge) ttsBridge.postMessage({ op: "stop" }).catch(() => {}); else speechSynthesis.cancel(); } catch {}
    ttsUnhighlight();
  }
  if (window.speechSynthesis) speechSynthesis.getVoices(); // starts loading the voice list

  // Right-click menu in a terminal: 拷贝 / 粘贴 / 全选.
  function termMenu(e, term) {
    document.querySelector(".ctxmenu")?.remove();
    const m = el("div", "ctxmenu");
    const item = (label, enabled, fn) => {
      const it = el("div", "ctxitem" + (enabled ? "" : " off"), label);
      if (enabled) it.addEventListener("mousedown", (ev) => { ev.preventDefault(); ev.stopPropagation(); m.remove(); fn(); });
      m.append(it);
    };
    const sel = term.hasSelection() ? term.getSelection() : "";
    item("拷贝　⌘C", !!sel, () => copyText(sel));
    item("粘贴　⌘V", true, async () => { try { term.paste(await readClipboard()); } catch (err) { flash("没粘贴成功：" + err.message); } term.focus(); });
    item("全选", true, () => term.selectAll());
    m.style.left = Math.min(e.clientX, innerWidth - 140) + "px";
    m.style.top = Math.min(e.clientY, innerHeight - 100) + "px";
    document.body.append(m);
    const close = (ev) => { if (!m.contains(ev.target)) { m.remove(); removeEventListener("mousedown", close, true); } };
    addEventListener("mousedown", close, true);
  }

  function showTerms(on) {
    const has = terms.length > 0;
    const was = !$("#terms").classList.contains("hidden");
    $("#terms").classList.toggle("hidden", !(on && has));
    document.body.classList.toggle("term-open", on && has);
    let btn = $("#reopen");
    if (has && !on) {
      if (!btn) {
        btn = el("button", "primary reopen"); btn.id = "reopen";
        btn.addEventListener("click", () => { showTerms(true); if (activeTerm) focusTerm(activeTerm); });
        document.body.append(btn);
      }
      btn.textContent = `▣ 终端 (${terms.length})`;
    } else if (btn) btn.remove();
    if (on && activeTerm) requestAnimationFrame(() => { try { activeTerm.fit.fit(); } catch {} });
    // Showing or hiding the pane turns the selected conversation's purple light on or off.
    if (was !== (on && has) && state.sessions) { rebuildCounts(); renderTree(); renderFolder(); }
  }

  function focusTerm(t) {
    activeTerm = t;
    markSeen(t.sessionId);
    if ($("#terms").classList.contains("hidden")) showTerms(true);
    for (const x of terms) x.wrap.classList.toggle("on", x === t);
    renderTabs();
    // The left side follows: jump to the folder this conversation started from, and
    // repaint so its light turns purple.
    const s = t.sessionId && state.byId.get(t.sessionId);
    const dest = s ? (s.chore ? CHORES : origin(s) || eff(s) || t.startDir) : t.startDir;
    rebuildCounts();
    if (dest && dest !== state.selected) select(dest, false, true);
    else { renderTree(); renderFolder(); }
    requestAnimationFrame(() => {
      if (t.wrap.classList.contains("chatmode")) return t.chat.focus();
      try { t.fit.fit(); } catch {} t.term.focus();
    });
  }

  function closeTerm(t) {
    try { t.ws.close(); } catch {}
    if (t.chat) t.chat.stop();
    if (t.ro) t.ro.disconnect();
    t.term.dispose(); t.wrap.remove();
    terms.splice(terms.indexOf(t), 1);
    if (!terms.length) { activeTerm = null; showTerms(false); renderTabs(); return; }
    focusTerm(terms[terms.length - 1]);
  }

  // Under a conversation's tab: the same three choices as on its card. Shown on the selected
  // tab, and on the others while hovering. Already dealt with: says what was done instead.
  function tabActions(s) {
    const row = el("div", "tabacts");
    if (s.triage && s.triage.action !== "baseline" && TRIAGE_LABEL[s.triage.action]) {
      const d = el("span", "tabdone", "✓"); d.title = TRIAGE_LABEL[s.triage.action]; row.append(d);
      return row;
    }
    const act = (label, title, fn) => {
      const b = el("button", null, label); b.title = title;
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      row.append(b);
    };
    act("🎫", "变成 ticket", () => openEditor({ kind: "ticket", session: s }));
    act("📝", "写 findings", () => openEditor({ kind: "findings", session: s }));
    act("⊘", "不用管：从待处理里拿掉，不留任何记录（会关掉这个终端）", async () => {
      if (!(await okToClose([s.id]))) return;
      await api("/api/triage", { id: s.id, action: "dismissed" }); await afterTriage([s.id]);
    });
    return row;
  }

  function renderTabs() {
    const tabs = $("#tabs"); tabs.replaceChildren();
    if (terms.length) {
      const min = el("button", "min", "— 收起");
      min.title = "收起终端，不会关闭（⌘\\）";
      min.addEventListener("click", () => showTerms(false));
      tabs.append(min);
    }
    terms.forEach((t, i) => {
      const b = el("div", "tab" + (t === activeTerm ? " on" : ""));
      const s = t.sessionId && state.byId.get(t.sessionId);
      const dot = s && dotFor(s);
      b.append(dot || el("span", "dot none"));
      const s2 = s && (s.title || s.firstPrompt.slice(0, 40));
      const name = el("span", "tname", (s2 && !t.label.startsWith("💬") ? s2 : t.label));
      b.append(name);
      b.title = (s2 || t.label) + (i < 9 ? `\n⌘${i + 1}` : "");
      const x = el("span", "x", "✕"); x.title = "关闭（⌘W）";
      x.addEventListener("click", (e) => { e.stopPropagation(); closeTerm(t); });
      if (s) b.append(tabActions(s));
      b.append(x);
      b.addEventListener("click", () => focusTerm(t));
      tabs.append(b);
    });
    // A short cheat sheet at the bottom; ⌘/ shows the full list.
    const help = el("div", "tabhelp");
    for (const [k, d] of TAB_HELP) { const r = el("div"); r.append(el("span", "k", k), el("span", null, d)); help.append(r); }
    const more = el("div", "more", "⌘/ 看说明"); more.addEventListener("click", showShortcuts);
    help.append(more);
    tabs.append(help);
  }

  window.addEventListener("resize", () => { if (activeTerm) try { activeTerm.fit.fit(); } catch {} });

  /* ---------- draggable borders ---------- */
  function makeSplitter(handle, cssVar, widthFor, min, maxFn, dflt) {
    const root = document.documentElement;
    const saved = pref(cssVar, null);
    if (saved) root.style.setProperty("--" + cssVar, saved + "px");
    let raf = 0;
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("drag");
      document.body.classList.add("resizing");
      const move = (ev) => {
        const w = Math.round(Math.max(min, Math.min(maxFn(), widthFor(ev.clientX))));
        root.style.setProperty("--" + cssVar, w + "px");
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (activeTerm) try { activeTerm.fit.fit(); } catch {} });
      };
      const up = () => {
        handle.releasePointerCapture(e.pointerId);
        handle.classList.remove("drag");
        document.body.classList.remove("resizing");
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        const v = parseInt(getComputedStyle(root).getPropertyValue("--" + cssVar));
        if (v) setPref(cssVar, v);
        if (activeTerm) try { activeTerm.fit.fit(); } catch {}
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
    handle.addEventListener("dblclick", () => {
      root.style.removeProperty("--" + cssVar);
      setPref(cssVar, null);
      if (activeTerm) requestAnimationFrame(() => { try { activeTerm.fit.fit(); } catch {} });
    });
  }
  const layoutBox = () => document.querySelector(".layout").getBoundingClientRect();
  makeSplitter($("#splitTree"), "tree-w", (x) => x - layoutBox().left, 140,
    () => layoutBox().width - 320 - ($("#terms").classList.contains("hidden") ? 0 : $("#terms").offsetWidth));
  makeSplitter($("#splitTerms"), "terms-w", (x) => layoutBox().right - x, 260,
    () => layoutBox().width - $("#tree").offsetWidth - 320);
  makeSplitter($("#splitTabs"), "tabs-w", (x) => $("#terms").getBoundingClientRect().right - x, 90,
    () => Math.max(120, $("#terms").offsetWidth - 240));

  /* ---------- wiring ---------- */
  let qTimer;
  $("#search").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.query = e.target.value.trim(); renderFolder(); }, 150); });
  $("#activeOnly").checked = state.activeOnly;
  $("#activeOnly").addEventListener("change", (e) => { state.activeOnly = e.target.checked; setPref("activeOnly", state.activeOnly); renderTree(); });
  const sortSel = $("#sortSel");
  for (const [k, label] of Object.entries(SORTS)) { const o = el("option", null, label); o.value = k; sortSel.append(o); }
  sortSel.value = state.sort.key;
  sortSel.addEventListener("change", () => setSort(sortSel.value, 1));
  $("#showAll").addEventListener("change", (e) => { state.showAll = e.target.checked; load(false); });
  $("#refreshBtn").addEventListener("click", () => load(true));
  // agent "codex": the same kinds of new conversation, run with OpenAI's Codex instead of Claude.
  function newConvo(cwd, agent) {
    if (agent === "codex") return openTerm({ mode: "codex", cwd, label: "Codex · " + base(cwd) });
    openTerm({ mode: "new", id: crypto.randomUUID(), cwd, label: "新对话 · " + base(cwd) });
    setTimeout(() => load(true).catch(() => {}), 4000);
  }
  function newChore(agent) {
    if (agent === "codex") return openTerm({ mode: "codex", kind: "chore", label: "💬 Codex 杂事" });
    const id = crypto.randomUUID();
    openTerm({ mode: "chore", id, label: "💬 杂事" });
    setTimeout(() => load(true).catch(() => {}), 4000);
  }
  $("#choreBtn").title = "开一个不属于任何文件夹的对话（⇧⌘N）";
  $("#choreBtn").addEventListener("click", () => newChore());

  /* ---------- keyboard shortcuts ---------- */
  // Caught before the terminal sees them, so they work while you're typing to Claude.
  const SHORTCUTS = [
    ["⌘↑ / ⌘↓", "切到上一个 / 下一个对话标签"],
    ["⌘1 … ⌘9", "切到第 1–9 个对话标签"],
    ["⌘J", "跳到下一个黄色（轮到你了）的对话"],
    ["⌘W", "关掉当前对话标签"],
    ["⌘N", "在选中的文件夹里开新对话"],
    ["⇧⌘N", "＋ 杂事"],
    ["⌥⌘N / ⌥⇧⌘N", "同上，用 Codex（OpenAI）"],
    ["⌘F", "搜索"],
    ["⌘\\", "收起 / 展开终端"],
    ["⌘/", "显示这张表"],
    ["⌘C", "终端里：拷贝选中的文字"],
    ["⌥ 拖动", "终端里：Claude 占着鼠标时也能选文字"],
    ["⌥ 点击", "终端里：从这句开始朗读"],
    ["Esc", "终端里：停止朗读"],
    ["⌘+ / ⌘- / ⌘0", "放大 / 缩小 / 实际大小（Mac app）"],
  ];
  // Every shortcut, short enough for the narrow tab column.
  const TAB_HELP = [["⌘↑↓", "切换标签"], ["⌘1…9", "第 n 个标签"], ["⌘J", "下一个黄色"], ["⌘W", "关掉标签"], ["⌘N", "新对话"], ["⇧⌘N", "新杂事"], ["⌥⌘N", "Codex 新对话"], ["⌥⇧⌘N", "Codex 杂事"],
    ["⌘F", "搜索"], ["⌘\\", "收起终端"], ["⌘+ −", "放大缩小"], ["⌘0", "实际大小"], ["⌘C", "拷贝"], ["⌥ 拖动", "选文字"], ["⌥ 点击", "朗读"], ["Esc", "停止朗读"]];
  function showShortcuts() {
    if ($("#modal")) { closeEditor(); return; }
    const m = el("div", "modal-back"); m.id = "modal";
    const box = el("div", "modal keys");
    box.append(el("h2", null, "快捷键"));
    const tb = el("table");
    for (const [k, d] of SHORTCUTS) { const tr = el("tr"); tr.append(el("td", "k", k), el("td", null, d)); tb.append(tr); }
    box.append(tb, el("div", "muted", "按 Esc 或 ⌘/ 关闭"));
    m.append(box); m.addEventListener("click", (e) => { if (e.target === m) closeEditor(); });
    document.body.append(m);
  }
  function switchTab(i) {
    if (!terms.length) return;
    const t = terms[Math.max(0, Math.min(terms.length - 1, i))];
    if (t) { showTerms(true); focusTerm(t); }
  }
  function nextYellow() {
    const list = state.all.filter((s) => !closed(s) && light(s) === "attn").sort((a, b) => (b.end || 0) - (a.end || 0));
    if (!list.length) { flash("没有在等你的对话"); return; }
    const cur = activeTerm && activeTerm.sessionId;
    const i = list.findIndex((s) => s.id === cur);
    const s = list[(i + 1) % list.length];
    const t = terms.find((x) => x.sessionId === s.id);
    if (t) { showTerms(true); focusTerm(t); }
    else openTerm({ mode: "resume", id: s.id, cwd: s.cwd, label: s.title || "对话" });
  }
  window.addEventListener("keydown", async (e) => {
    if (!e.metaKey || e.ctrlKey) return;
    if (e.altKey) {
      // ⌥⌘N / ⌥⇧⌘N: the Codex versions of ⌘N / ⇧⌘N. (With ⌥ held, e.key is "˜", so use the key code.)
      if (e.code !== "KeyN") return;
      e.preventDefault(); e.stopPropagation();
      const p = state.selected;
      if (e.shiftKey || p === CHORES) newChore("codex");
      else if (p && !p.startsWith("::")) newConvo(state.selFile ? parent(p) : p, "codex");
      else flash("先在左边选一个文件夹");
      return;
    }
    const k = e.key, idx = terms.indexOf(activeTerm);
    let hit = true;
    if (k === "ArrowUp" && !e.shiftKey) switchTab(idx - 1);
    else if (k === "ArrowDown" && !e.shiftKey) switchTab(idx + 1);
    else if (/^[1-9]$/.test(k) && !e.shiftKey) switchTab(Number(k) - 1);
    else if (k.toLowerCase() === "j" && !e.shiftKey) nextYellow();
    else if (k.toLowerCase() === "w" && !e.shiftKey) {
      if (activeTerm && !$("#terms").classList.contains("hidden")) {
        const t = activeTerm;
        if (!t.sessionId || (await okToClose([t.sessionId]))) closeTerm(t);
      }
    }
    else if (k.toLowerCase() === "n" && e.shiftKey) newChore();
    else if (k.toLowerCase() === "n") {
      const p = state.selected;
      if (p === CHORES) newChore();
      else if (p && !p.startsWith("::")) newConvo(state.selFile ? parent(p) : p);
      else flash("先在左边选一个文件夹");
    }
    else if (k.toLowerCase() === "f" && !e.shiftKey) { const q = $("#search"); q.focus(); q.select(); }
    else if (k === "\\") showTerms($("#terms").classList.contains("hidden"));
    else if (k === "/") showShortcuts();
    else hit = false;
    if (hit) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  (async () => {
    if (!token) { $("#folder").textContent = "缺少访问令牌：请用启动时终端里打印的链接打开。"; return; }
    const meta = await api("/api/meta");
    state.home = meta.home;
    state.roots = meta.roots || [state.home];
    state.remotes = meta.remotes || [];
    const d = await api("/api/index");
    state.today = d.today; state.now = d.now; state.cutoffMs = d.cutoffMs;
    state.selected = d.sessions.some(pending) ? PENDING : (state.roots[0] || state.home);
    await load(false);
    setInterval(() => load(false).catch(() => {}), 15000);
  })().catch((e) => { $("#folder").textContent = "出错了：" + e.message; });
})();
