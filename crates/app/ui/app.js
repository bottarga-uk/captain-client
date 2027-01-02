// The window under the menu bar icon. It shows what the Rust side reports and asks it to do things; it decides nothing itself.
// Everything that comes from outside (issue titles, team names, errors) is set as text, never as HTML.
"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const app = document.getElementById("app");
let look = null;
let page = "home";
let error = "";
let busy = false;
const draft = { address: "", token: "", host: "" };

const NOTICES = [
  ["question", "An agent has a question", "It waits until you answer"],
  ["failed", "An agent stopped", "It could not finish an issue"],
  ["handed_over", "Work is ready for review", "An agent handed an issue over"],
  ["approval", "Something waits for your go", "An approval, or your go to start or review"],
  ["limit", "Subscription limit reached", "Work pauses until it resets"],
  ["problem", "Captain has a problem", "Such as Claude Code not being signed in"],
];

const ICONS = {
  back: "M10 3.5 5.5 8l4.5 4.5",
  board: "M2.5 3h3v10h-3zM6.5 3h3v6h-3zM10.5 3h3v8h-3z",
  channel: "M3 3h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8l-3 2.5V11H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
  gear: "M2 4.5h12v7H2zM5.5 14h5",
  check: "M3.5 8.5l3 3 6-7",
  dash: "M4 8h8",
  plus: "M8 3.5v9M3.5 8h9",
  folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
};

function el(tag, props, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === "class") node.className = value;
    else if (key === "on") for (const [name, fn] of Object.entries(value)) node.addEventListener(name, fn);
    else if (key === "style") for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) node.append(kid);
  return node;
}

function svg(path, cls) {
  const ns = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(ns, "svg");
  node.setAttribute("viewBox", "0 0 16 16");
  node.setAttribute("aria-hidden", "true");
  if (cls) node.setAttribute("class", cls);
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", path);
  for (const [k, v] of Object.entries({ fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" })) p.setAttribute(k, v);
  node.append(p);
  return node;
}

// The logo. Its lamp says what is going on: the brand colour when quiet, blue while agents run, yellow when something waits on the person.
function mark(size, dim, lamp) {
  const ns = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(ns, "svg");
  node.setAttribute("viewBox", "0 0 64 64");
  node.setAttribute("width", size); node.setAttribute("height", size);
  node.setAttribute("class", "mark" + (dim ? " dim" : "") + (lamp ? " " + lamp : ""));
  node.setAttribute("aria-hidden", "true");
  const add = (tag, attrs) => { const part = document.createElementNS(ns, tag); for (const k in attrs) part.setAttribute(k, attrs[k]); node.append(part); };
  add("path", { d: "M20 4H58V16H4C4 9 11 4 20 4Z", fill: "currentColor" });
  add("rect", { x: 4, y: 19.3, width: 16, height: 11, fill: "currentColor" });
  add("rect", { x: 4, y: 33.7, width: 16, height: 11, fill: "currentColor" });
  add("path", { d: "M4 48H58V60H20C11 60 4 55 4 48Z", fill: "currentColor" });
  add("circle", { cx: 41, cy: 32, r: 9, class: "lamp" });
  return node;
}

function ago(since) {
  const minutes = Math.max(0, Math.round((Date.now() - since) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min";
  return Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}

function clock(at) {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

async function ask(command, args) {
  if (busy) return;
  busy = true; error = ""; draw();
  try {
    const answer = await invoke(command, args);
    if (answer && answer.status) look = answer;
  } catch (why) {
    error = String(why);
  }
  busy = false; draw();
}

async function refresh() {
  const waited = look && look.signing_in;
  try { look = await invoke("look"); } catch (why) { error = String(why); }
  // A sign-in that the browser finished: show the agents.
  if (waited && !look.signing_in && !look.sign_in_error && look.teams.length) page = "home";
  draw();
}

const sec = (...kids) => el("div", { class: "sec" }, kids);
const sub = (text, extra) => el("div", { class: "sub " + (extra == null ? "cut" : extra) }, text);
const btn = (label, fn, cls, icon) => el("button", { class: "btn " + (cls || ""), disabled: busy, on: { click: fn } }, icon && svg(ICONS[icon]), label);

function head(right) {
  const s = look.status;
  const online = s.teams.some((t) => t.online);
  const names = look.teams.map((t) => t.name).join(", ");
  const machine = (look.teams[0] && look.teams[0].machine) || "This computer";
  const state = look.trouble ? "Not running" : !s.teams.length ? "Starting" : online ? "Online, " + names : "No connection, " + names;
  const lamp = (s.needs || 0) > 0 || s.waiting.some((r) => r.asking) ? "call" : s.running.length ? "run" : "";
  return sec(el("div", { class: "row" }, mark(34, !online, lamp),
    el("div", { class: "grow" }, el("div", { class: "name cut" }, machine), sub(state)), right));
}

function foot() {
  return el("footer", null,
    el("button", { on: { click: () => open(look.teams[0], "") } }, svg(ICONS.board), "Board"),
    el("button", { on: { click: () => open(look.teams[0], "channel") } }, svg(ICONS.channel), "Channel"),
    el("button", { on: { click: () => go(page === "settings" ? "home" : "settings") } }, svg(ICONS.gear), page === "settings" ? "Done" : "Settings"),
    el("button", { on: { click: () => invoke("quit") } }, "Quit"));
}

function work(run, n, line) {
  return el("div", { class: "row" },
    el("div", { class: "face" }, mark(28, false, "run")),
    el("div", { class: "grow" }, el("div", { class: "label cut" }, run.title), sub(line)));
}

function teamOf(run) {
  return look.teams.find((t) => t.site === run.site) || look.teams[0];
}

function home() {
  const s = look.status;
  const asking = s.waiting.filter((r) => r.asking);
  const queued = s.waiting.filter((r) => !r.asking);
  const offline = s.teams.length > 0 && !s.teams.some((t) => t.online);
  const limit = !s.paused && s.paused_until;
  const out = [head(btn(s.paused ? "Resume" : "Pause", () => pause(!s.paused)))];

  if (look.trouble) out.push(el("div", { class: "band bad wrap" }, look.trouble));
  if (!look.claude) out.push(el("div", { class: "band bad" }, "Claude Code was not found on this computer. Install it and sign in, then open Captain again."));
  // What keeps a whole team from getting work, said at the top where it cannot be missed, with the way to the page that fixes it.
  for (const t of s.teams) {
    if (!t.problem || !t.online) continue;
    const mine = look.teams.find((x) => x.name === t.name);
    const none = /^No repo is linked/.test(t.problem);
    out.push(el("div", { class: "band row" },
      el("span", { class: "grow wrap" }, none ? "Agents cannot start yet: no GitHub repo is linked to " + t.name + ". An admin of the team connects GitHub on its board." : t.name + ": " + t.problem),
      mine && btn(none ? "Open the board" : "Open Captain", () => open(mine, "board"))));
  }
  // Not in the way of work, but only the person can fix it, on GitHub.
  for (const line of s.unprotected || []) out.push(el("div", { class: "band wrap" }, line + "."));
  if (look.notifications === "refused") out.push(el("div", { class: "band row" },
    el("span", { class: "grow wrap" }, "This Mac does not show Captain's notifications, so you would miss it when an agent needs you."),
    btn("Fix", () => go("settings"))));
  if (s.paused) out.push(el("div", { class: "band" }, s.running.length ? "Paused. Agents finish what they are doing, then take nothing new." : "Paused. Nothing new is taken."));
  if ((s.needs || 0) > asking.length && look.teams.length) {
    // More waits than this computer's own questions: approvals, a go, or a question from another computer.
    out.push(el("button", { class: "need", on: { click: () => open(look.teams[0], "needs-me") } },
      el("span", { class: "grow cut" }, s.needs === 1 ? "1 thing needs you" : s.needs + " things need you"),
      el("span", { class: "go" }, "Open")));
  } else if (asking.length) {
    out.push(el("button", { class: "need", on: { click: () => open(teamOf(asking[0]), "needs-me") } },
      el("span", { class: "grow cut" }, asking.length === 1 ? asking[0].issue + " has a question for you" : asking.length + " questions need you"),
      el("span", { class: "go" }, "Answer")));
  }

  const running = s.running.map((run, n) => work(run, n, [run.issue, run.doing, ago(run.since)].join(", ")));
  const scroll = el("div", { class: "scroll" });
  if (limit) {
    scroll.append(sec(el("h2", null, s.problem || "Waiting"),
      el("p", { class: "lead" }, "Work starts again by itself at " + clock(s.paused_until) + ". Captain never switches to paid use for you."),
      el("div", null, btn("Check again now", retry, "tall"))));
    if (queued.length) scroll.append(sec(el("div", { class: "label" }, "What happened to the work"),
      queued.map((run) => el("div", { class: "row" }, el("span", { class: "ring" }),
        el("div", { class: "grow" }, el("div", { class: "cut" }, run.issue + " waits here"), sub("Its conversation and files were kept"))))));
  } else if (offline) {
    scroll.append(sec(el("h2", null, "Captain cannot be reached"),
      el("p", { class: "lead" }, "Your agents keep working. If the connection stays away, their issues return to the queue."),
      el("div", null, btn("Try now", retry, "tall"))));
    if (running.length) scroll.append(sec(el("div", { class: "label" }, "Still running here"), running));
  } else {
    const bar = el("div", { class: "bar" }, Array.from({ length: Math.max(s.workers, s.running.length, 1) }, (_, n) => el("i", { class: n < s.running.length ? "on" : "" })));
    scroll.append(sec(
      el("div", { class: "label" }, s.running.length + " of " + s.workers + (s.workers === 1 ? " worker busy" : " workers busy")),
      bar, used(s.usage), running,
      !running.length && el("div", { class: "empty" }, s.problem || (s.paused ? "" : "Agents start by themselves when an issue is ready for them."))));
    if (s.problem && running.length) scroll.append(sec(el("div", { class: "label" }, "Something is wrong"), sub(s.problem, "wrap")));
    // An issue that waits for a person holds no worker, so it is listed apart from the running ones.
    if (asking.length) scroll.append(sec(el("div", { class: "label" }, "Waiting for an answer"),
      asking.map((run) => el("div", { class: "row" }, el("span", { class: "ring" }), sub(run.issue, ""), el("div", { class: "grow cut" }, run.title)))));
    if (queued.length) scroll.append(sec(el("div", { class: "label" }, "Waiting for a free worker"),
      queued.map((run) => el("div", { class: "row" }, el("span", { class: "ring" }), sub(run.issue, ""), el("div", { class: "grow cut" }, run.title)))));
  }
  if (s.kept.length) scroll.append(sec(el("div", { class: "label" }, "Work that is not on GitHub"), sub("Kept for you to check and delete:", "wrap"), s.kept.map((path) => sub(path, "wrap"))));
  scroll.append(sec(workspace()));
  out.push(scroll, foot());
  return out;
}

let byHand = false;

// The one folder agents work in, shown wherever a person decides about it, with the Mac's own folder window behind Change.
let moved = "";
function changeFolder() {
  const before = look.folder;
  ask("choose_folder").then(() => { if (look.folder !== before) { moved = before; draw(); } });
}
// A folder that already holds the person's own checkouts gets a warning, and never a refusal: the choice stays theirs.
function checkoutsWarning() {
  const found = look.checkouts || [];
  if (!found.length) return null;
  const shown = found.slice(0, 3), more = found.length - shown.length;
  const names = shown.join(", ") + (more ? " and " + more + " more" : "");
  return el("div", { class: "band wrap" }, "This folder already holds git checkouts of your own (" + names + "). Agents work anywhere inside the workspace folder, so they could change them. A folder that only Captain uses is safer.");
}
function workspace(hint) {
  return [
    checkoutsWarning(),
    el("div", { class: "row" }, svg(ICONS.folder, "folder"),
      el("div", { class: "grow" }, el("div", { class: "sub" }, "Workspace folder"), el("div", { class: "label cut", title: look.folder }, look.folder)),
      btn("Change…", changeFolder)),
    moved ? sub("Agents now work in the new folder. Nothing was moved or deleted: what is in " + moved + " stays there, agents that are running finish where they started, and repos are fetched again into the new folder when they are next needed.", "wrap")
      : hint && sub(hint, "wrap")];
}
function setup() {
  const connected = look.teams.length > 0;
  const checks = el("div", { class: "checks" },
    el("div", { class: "row" }, svg(look.claude ? ICONS.check : ICONS.dash, look.claude ? "ok" : ""), el("span", { class: look.claude ? "" : "sub" }, look.claude ? "Claude Code found on this computer" : "Claude Code not found. Install it and sign in first")),
    connected && el("div", { class: "row" }, svg(ICONS.check, "ok"), el("span", null, "Connected to " + look.teams.map((t) => t.name).join(", "))),
    workspace("Agents fetch your team's repos into this folder themselves and work only inside it. Keep it, or pick any folder you like."));
  const frame = (...parts) => [el("div", { class: "scroll" }, el("div", { class: "sec", style: { padding: "28px 24px", gap: "18px" } },
    connected && el("button", { class: "back", "aria-label": "Back", on: { click: () => go("home") } }, svg(ICONS.back)),
    mark(64), ...parts, checks,
    el("p", { class: "sub wrap" }, "Captain starts the tool you already use. It never sees your Claude sign-in.")))];
  const problem = error || look.sign_in_error;

  // Waiting for the person to approve in the browser.
  if (look.signing_in) return frame(
    el("h2", { class: "big" }, "Finish in your browser"),
    el("p", { class: "lead" }, "Sign in with GitHub there, check that the page shows this code, and pick your team. This window finishes by itself."),
    el("div", { class: "code", style: { textAlign: "center", fontSize: "22px", letterSpacing: "0.12em" } }, look.signing_in),
    el("p", { class: "sub wrap" }, "No browser on this computer? Open " + look.sign_in_page.replace("https://", "") + " on any device and enter the code."),
    btn("Cancel", () => ask("cancel_sign_in"), "wide"));

  // By hand, for when the browser way does not work.
  if (byHand) {
    const address = el("input", { type: "text", value: draft.address || look.address || "https://captain.bottarga.dev", spellcheck: "false", autocapitalize: "off", on: { input: (e) => (draft.address = e.target.value) } });
    const token = el("input", { type: "password", value: draft.token, placeholder: "captain_…", spellcheck: "false", on: { input: (e) => (draft.token = e.target.value) } });
    const connect = () => {
      const args = { address: address.value.trim(), token: token.value.trim() };
      if (!args.address || !args.token) { error = "Fill in the address and the token"; return draw(); }
      draft.token = "";
      ask("connect", args).then(() => { if (!error) { byHand = false; go("home"); } });
    };
    return frame(
      el("h2", { class: "big" }, "Connect with a token"),
      el("p", { class: "lead" }, "On the Captain website, open Machines and add a machine. Paste the token it shows here."),
      el("div", { class: "code" },
        el("label", null, "Address of the Captain website", address),
        el("label", null, "Token from the Machines page", token)),
      error && el("p", { class: "error wrap" }, error),
      btn(busy ? "Connecting…" : "Connect", connect, "pri wide"),
      el("button", { class: "textlink", on: { click: () => { byHand = false; error = ""; draw(); } } }, "Sign in with GitHub instead"));
  }

  return frame(
    el("h2", { class: "big" }, connected ? "Connect another team" : "Connect this computer"),
    el("p", { class: "lead" }, "Your browser opens Captain. Sign in with GitHub there and pick your team. Nothing to copy or paste."),
    problem && el("p", { class: "error wrap" }, problem),
    btn(busy ? "Opening your browser…" : "Sign in with GitHub", () => ask("sign_in"), "pri wide"),
    el("button", { class: "textlink", on: { click: () => { byHand = true; error = ""; draw(); } } }, "Paste a token instead"));
}

function toggle(label, hint, on, fn) {
  return el("button", { class: "switch", role: "switch", "aria-checked": String(on), on: { click: fn } },
    el("div", { class: "grow" }, el("div", { class: "label" }, label), hint && sub(hint, "wrap")), el("span", { class: "knob" }));
}

// A number with a button to each side.
function stepper(label, hint, value, least, most, fn) {
  const step = (by, name) => el("button", { class: "step", "aria-label": name + " " + label.toLowerCase(), disabled: by < 0 ? value <= least : value >= most, on: { click: () => fn(value + by) } }, by < 0 ? "\u2212" : "+");
  return el("div", { class: "row" }, el("div", { class: "grow" }, el("div", { class: "label" }, label), hint && sub(hint, "wrap")),
    step(-1, "Fewer"), el("div", { class: "count", "aria-live": "polite" }, String(value)), step(1, "More"));
}

// How many issues at once, and how many of them another agent program works on in place of Claude Code.
function agents() {
  const allowed = look.status.allowed || look.status.workers || 1;
  const sessions = Math.min(look.sessions || allowed, allowed);
  const other = Math.min(look.agent_sessions ?? sessions, sessions);
  return [
    stepper("Sessions at once", "Issues this computer works on at the same time. Your team allows it " + allowed + ", set on the Machines page of the website.", sessions, 1, allowed,
      (n) => ask("set_sessions", { sessions: n === allowed ? 0 : n, agentSessions: look.agent_sessions == null ? null : Math.min(other, n) })),
    stepper("Of these, with " + look.agent, other === 0 ? "Claude Code works on every issue." : other === sessions ? look.agent + " works on every issue." : "Claude Code works on the other " + (sessions - other) + ".", other, 0, sessions,
      (n) => ask("set_sessions", { agentSessions: n })),
    other > 0 && !look.agent_found && el("div", { class: "band bad wrap" }, look.agent + " was not found on this computer. Install it and sign in, or its issues are given back."),
    other > 0 && sub("Issues under way keep the program they started with. Captains, the reviewer and releases always use Claude Code, and the repo's tests only run before a hand-in from Claude Code.", "wrap"),
  ];
}

// Servers reached over SSH that run Captain as machines of their own. This computer sets them up, starts and stops them.
function sshHosts() {
  const adding = look.host_adding;
  const words = { running: "Running", stopped: "Stopped" };
  const input = el("input", { type: "text", value: draft.host, placeholder: "user@server", spellcheck: "false", autocapitalize: "off", "aria-label": "SSH address of the server", on: { input: (e) => (draft.host = e.target.value) } });
  const add = () => {
    const address = input.value.trim();
    if (!address) { error = "Fill in the server's SSH address, such as user@server"; return draw(); }
    ask("add_host", { address }).then(() => { if (!error) draft.host = ""; draw(); });
  };
  return sec(el("div", null, el("div", { class: "name" }, "SSH hosts"), sub("A server you reach over SSH can run agents too, as a machine of its own in your team. It uses the Claude Code and GitHub sign-ins on that server, and works on when this computer is off.", "wrap")),
    look.hosts.map((h) => el("div", { class: "row" },
      el("div", { class: "grow" }, el("div", { class: "label cut" }, h.address),
        sub((h.machine ? h.machine + " in " + h.team + " \u00b7 " : "") + (h.state == null ? "Asking\u2026" : words[h.state] || h.state), words[h.state] || h.state == null ? "cut" : "wrap")),
      h.state === "running" ? btn("Stop", () => ask("host", { address: h.address, action: "stop" })) : h.state === "stopped" ? btn("Start", () => ask("host", { address: h.address, action: "start" })) : null,
      btn("Remove", () => ask("host", { address: h.address, action: "remove" })))),
    look.hosts.length > 0 && sub("A host that runs starts again by itself when the server restarts. Removing a host stops Captain there, takes it off your team's Machines page and forgets it here.", "wrap"),
    look.host_error && el("div", { class: "band bad wrap" }, look.host_error),
    adding ? el("div", { class: "code" },
        el("div", { class: "label cut" }, "Setting up " + adding.address),
        sub(adding.words + (adding.code ? "" : "\u2026"), "wrap"),
        adding.code && el("div", { style: { alignSelf: "center", fontSize: "20px", letterSpacing: "0.12em" } }, adding.code))
      : el("div", { class: "row" }, el("div", { class: "grow" }, input), btn("Add", add, "", "plus")),
    !adding && sub("It needs git and Claude Code on the server, each signed in, and a key that lets ssh in without a password.", "wrap"));
}

// Whether the Mac lets Captain's notifications through, which only the person can change, in System Settings.
function allowance() {
  const state = look.notifications, off = state === "refused";
  const words = {
    allowed: "This Mac shows Captain's notifications. If a test shows no banner, the Mac is holding banners back: it does that while a Focus is on, and while the screen is shared or mirrored. The number on the Dock icon still shows.",
    refused: "This Mac is set not to show Captain's notifications, so you would miss it when an agent needs you. Allow them for Captain in System Settings.",
    undecided: "This Mac has not asked you yet whether Captain may show notifications. Send a test and choose Allow.",
  }[state] || "";
  return [
    words && el("div", { class: off ? "band row" : "row" }, el("span", { class: "grow wrap" + (off ? "" : " sub") }, words)),
    look.notification_problem && sub("The last notification could not be shown: " + look.notification_problem, "wrap"),
    el("div", { class: "row fold" }, btn("Send a test notification", () => ask("test_notification")), btn("Open System Settings", () => invoke("notification_settings").catch((why) => { error = String(why); draw(); }))),
  ];
}

function settings() {
  return [
    sec(el("div", { class: "row" }, el("button", { class: "back", "aria-label": "Back", on: { click: () => go("home") } }, svg(ICONS.back)),
      el("div", { class: "name grow" }, "Settings"), sub("Captain " + look.version + ", in testing"))),
    el("div", { class: "scroll" },
      error && el("div", { class: "band bad wrap" }, error),
      sec(el("div", null, el("div", { class: "name" }, "Working folder"), sub("Agents fetch your team's repos into this folder and work only inside it. Each issue gets its own copy, and your other files are never touched.", "wrap")),
        workspace()),
      look.repos.length > 0 && sec(el("div", null, el("div", { class: "name" }, "Repos you already had"), sub("Used in place of fetching them. Remove one and it is fetched into the working folder.", "wrap")),
        look.repos.map((r) => el("div", { class: "row" }, svg(ICONS.folder, "folder"),
          el("div", { class: "grow" }, el("div", { class: "label cut" }, r.name), el("div", { class: "sub cut", title: r.folder }, r.folder)),
          btn("Remove", () => ask("remove_repo", { name: r.name }))))),
      sec(el("div", { class: "name" }, "Notifications"), allowance(),
        el("div", { class: "label" }, "Show a notification when"),
        NOTICES.map(([kind, label, hint]) => toggle(label, hint, !look.quiet.includes(kind), () => ask("notify", { kind, on: look.quiet.includes(kind) })))),
      sec(el("div", { class: "name" }, "On this computer"),
        toggle("Open Captain when I log in", "Agents are ready as soon as the computer is", look.at_login, () => ask("at_login", { on: !look.at_login })),
        agents()),
      sshHosts(),
      sec(el("div", { class: "name" }, "Teams"),
        look.teams.map((t) => el("div", { class: "row" },
          el("div", { class: "grow" }, el("div", { class: "label cut" }, t.name), sub(t.site.replace(/^https?:\/\//, ""))),
          btn("Disconnect", () => ask("disconnect", { team: t.id })))),
        sub("Disconnecting gives this computer's issues back to the queue. Unpushed files stay here.", "wrap"),
        el("div", null, btn("Connect another team", () => go("setup"), "", "plus")))),
    foot(),
  ];
}

function draw() {
  if (!look) { app.replaceChildren(el("div", { class: "empty" }, error || "")); return; }
  const view = !look.teams.length || page === "setup" ? setup() : page === "settings" ? settings() : home();
  const scroll = app.querySelector(".scroll")?.scrollTop || 0;
  const focused = document.activeElement?.tagName === "INPUT" ? document.activeElement.type : null;
  app.replaceChildren(...view.flat(Infinity).filter(Boolean));
  const body = app.querySelector(".scroll");
  if (body) body.scrollTop = scroll;
  if (focused) app.querySelector(`input[type=${focused}]`)?.focus();
}

function go(to) {
  page = to; error = ""; draw();
  // Asking a server takes a moment, so it is done when the person looks, and never on a timer.
  if (to === "settings" && look && look.hosts.length) invoke("check_hosts").then((answer) => { look = answer; draw(); }).catch(() => {});
}
function retry() { invoke("retry"); setTimeout(refresh, 600); }
function pause(paused) { invoke("pause", { paused }); look.status.paused = paused; draw(); setTimeout(refresh, 400); }
function open(team, page) { if (team) invoke("open", { team: team.id, page }).catch((why) => { error = String(why); draw(); }); }

document.addEventListener("keydown", (e) => { if (e.key === "Escape") invoke("hide"); });
listen("status", refresh);
listen("shown", refresh);
listen("hosts", refresh);
setInterval(() => { if (look && !busy && document.activeElement?.tagName !== "INPUT") draw(); }, 30000);
refresh();

// Tokens the Claude subscription used on this computer. Claude does not tell the plan's limit, so this is a count, not a share.
function short(n) { return n < 1000 ? String(n) : n < 1e6 ? Math.floor(n / 1000) + "k" : (n / 1e6).toFixed(1) + "M"; }
function used(usage) {
  return usage && usage.week > 0 && sub("Claude used " + short(usage.five_hours) + " tokens in the last 5 hours, " + short(usage.week) + " this week", "wrap");
}
