// The real daemon against the real Captain Worker and a real git repo, with a stand-in for Claude Code.
// It needs a checkout of the captain repo, with `npm ci` and `npm run build:web` done in it:
//   CAPTAIN_SERVER=../captain node --test tests/*.test.js
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";

const here = process.cwd(), server = process.env.CAPTAIN_SERVER && resolve(process.env.CAPTAIN_SERVER);
const fakeClaude = resolve("tests/fake-claude.js"), fakeScreenAgent = resolve("tests/fake-screen-agent.js");
// The Worker's own test helper starts it, and expects to run from inside the captain checkout.
if (server) process.chdir(server);
const { SITE, signIn } = server ? await import(pathToFileURL(join(server, "tests/site.js")).href) : {};

const box = mkdtempSync(join(tmpdir(), "captain-daemon-")), home = join(box, "home"), origin = join(box, "remotes", "acme", "web.git"), clone = join(box, "clone"), folder = join(box, "work folder");
// The daemon fetches acme/web from here in place of GitHub.
// CAPTAIN_ASK_RULES: the repo is not on GitHub, and the daemon still asks the stand-in for gh about its branch rules.
const env = { ...process.env, CAPTAIN_HOME: home, CAPTAIN_GIT_BASE: `file://${join(box, "remotes")}`, CAPTAIN_ASK_RULES: "1", ANTHROPIC_API_KEY: "must-not-leak" };
const program = resolve(here, process.env.CARGO_TARGET_DIR ?? "target", "debug/captain");
const captain = (args, input = "") => execFileSync(program, args, { env, input, encoding: "utf8" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let daemon, heard = "";
const start = () => {
  daemon = spawn(program, ["run"], { env });
  for (const s of [daemon.stdout, daemon.stderr]) s.on("data", (d) => (heard += d));
};
const stop = () => new Promise((done) => { daemon.on("exit", done); daemon.kill("SIGTERM"); });
const kill = () => new Promise((done) => { daemon.on("exit", done); daemon.kill("SIGKILL"); });
after(() => { daemon?.kill("SIGKILL"); rmSync(box, { recursive: true, force: true, maxRetries: 5 }); });

test("the daemon works through issues", { skip: !server && "set CAPTAIN_SERVER to a checkout of the captain repo" }, async () => {
  execFileSync("cargo", ["build", "-q", "-p", "captain-daemon"], { stdio: "inherit", cwd: here });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("clone", "-q", origin, clone);
  writeFileSync(join(clone, "readme.md"), "hello");
  // The repo says how it is tested. These tests fail when the work has the word broken in it.
  writeFileSync(join(clone, ".captain.json"), JSON.stringify({ tests: { command: "if grep -q broken work.txt; then echo found a broken line; exit 1; fi" } }));
  git("-C", clone, "add", "-A");
  git("-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");
  git("-C", clone, "push", "-q", "origin", "HEAD:main");
  writeFileSync(join(clone, "readme.md"), "my own unsaved change");

  const ada = await signIn("driver");
  const { slug } = (await ada.send("/api/teams", { name: "Drive", issue_key: "DR" })).data;
  const call = (op, input) => ada.call(slug, op, input);
  await call("link_repo", { id: 1 });
  await call("create_project", { name: "P", repos: [1] });
  const { token, agent } = await call("create_machine", { name: "laptop" });
  mkdirSync(home);
  assert.match(captain(["connect", SITE], token), /Connected to Drive as laptop/);
  // No repo is chosen: one working folder, and the daemon fetches what the team links.
  captain(["folder", folder]);
  const config = join(home, "config.json");
  // A stand-in for GitHub's program, which writes down what it was asked to merge.
  const gh = join(box, "gh"), merged = join(box, "merged.txt");
  // The stand-in for gh writes down what it was asked, and keeps each release as a file that says whether it is a draft.
  // Asked about the rules of the default branch, it answers as GitHub does for a branch that has none.
  const rules = `case "$1 $2" in\n"api repos/acme/web/rules/"*) echo "[]"; exit 0;;\n"api repos/acme/web/branches/"*) echo "gh: Branch not protected (HTTP 404)" >&2; exit 1;;\nesac\n`;
  writeFileSync(gh, `#!/bin/sh\n${rules}echo "$@" >> "${merged}"\ncase "$1 $2" in\n"release view") cat "${box}/release-$3" 2>/dev/null || exit 1;;\n"release create") cat > "${box}/notes-$3"; echo true > "${box}/release-$3";;\n"release edit") echo false > "${box}/release-$3";;\nesac\n`);
  chmodSync(gh, 0o755);
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), claude: fakeClaude, gh }));

  const add = async (title) => (await call("save_issue", { title, status: "todo" })).number;
  const until = async (what, check) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Not reached: ${what}\n${heard}`);
  };
  const status = async (n) => (await call("get_issue", { issue: n })).status;
  // Copies are made in the working folder. A folder that is not there would pass for "all removed", so one must have been made first.
  const copies = () => readdirSync(join(folder, "work/acme-web"));
  const pushed = (n) => git("-C", origin, "show", `captain/DR-${n}:work.txt`);
  const machine = async () => (await call("get_team")).agents.find((a) => a.id === agent.id).machine;

  const [easy, ask, forgetful] = [await add("Easy"), await add("Ask"), await add("Forgetful")];
  // A note the team writes for every agent reaches each run with its first prompt.
  await call("update_project", { id: (await call("get_team")).projects[0].id, note: "Do not change public routes" });
  start();
  await until("the easy issue is in review", async () => (await status(easy)) === "in_review");
  const prompts = readdirSync(home).filter((f) => f.startsWith("conversation-")).map((f) => readFileSync(join(home, f), "utf8"));
  assert.ok(prompts.length > 0 && prompts.every((p) => p.includes("<team-note>\nDo not change public routes\n</team-note>")));
  assert.equal(pushed(easy), "easy");
  await until("the machine shows as online", async () => (await machine()).online);
  // GitHub has no rule for the default branch, and the person hears which repo that is: at the computer and on the Machines page.
  await until("the unprotected branch is named on the Machines page", async () => /^acme\/web: the branch main is not protected on GitHub/.test((await machine()).problem ?? ""));
  assert.match(heard, /acme\/web is not protected on GitHub\. acme\/web: the branch main is not protected/);
  await until("captain status names it too", () => /acme\/web: the branch main is not protected on GitHub/.test(captain(["status"])));
  await until("an agent that stops too early is reminded once", async () => (await status(forgetful)) === "in_review");

  // A question ends the run, and the answer continues the same conversation.
  await until("the question arrives", async () => (await call("needs_me")).questions.length === 1);
  // The copy of an issue under way refuses pushes that an agent must never make, whatever starts them.
  const [waiting] = readdirSync(join(folder, "work/acme-web")).filter((name) => name.startsWith(`DR-${ask}-`)).map((name) => join(folder, "work/acme-web", name));
  assert.equal(git("-C", waiting, "config", "core.hooksPath"), join(home, "guard/hooks"));
  const finished = git("-C", origin, "rev-parse", `captain/DR-${easy}`), main = git("-C", origin, "rev-parse", "main");
  assert.throws(() => git("-C", waiting, "push", "origin", `${finished}:main`), /Captain refused this push/);
  assert.throws(() => git("-C", waiting, "push", "--force", "origin", `HEAD:refs/heads/captain/DR-${easy}`), /Captain refused this push/);
  assert.deepEqual([git("-C", origin, "rev-parse", "main"), git("-C", origin, "rev-parse", `captain/DR-${easy}`)], [main, finished]);
  await call("answer_question", { question: (await call("needs_me")).questions[0].question, answer: "blue" });
  await until("the answer is used", async () => (await status(ask)) === "in_review");
  assert.equal(pushed(ask), "chose blue");
  await until("the copies are removed", () => copies().length === 0);
  assert.equal(readFileSync(join(clone, "readme.md"), "utf8"), "my own unsaved change");

  // The repo's tests run before a hand-in. A failure goes back to the same agent, which fixes it and hands in.
  const activity = async (n) => (await call("get_issue", { issue: n })).activity.map((a) => a.body);
  assert.ok((await activity(easy)).some((b) => b.startsWith("The tests passed before the hand-in:")));
  const [fixable, hopeless] = [await add("Fixable"), await add("Hopeless")];
  await until("a failure is fixed and handed in", async () => (await status(fixable)) === "in_review");
  assert.equal(pushed(fixable), "fixed");
  assert.ok((await activity(fixable)).includes("The tests failed before the hand-in, try 1 of 3. The agent goes on to fix it."));
  assert.ok((await activity(fixable)).some((b) => b.startsWith("The tests passed before the hand-in, after 1 failed try:")));
  // Work that never passes is not handed in: after three tries the issue stops for a person, with the output.
  await until("agents give up on work that keeps failing", async () => (await call("get_issue", { issue: hopeless })).attempts >= 3);
  const gaveUp = await call("get_issue", { issue: hopeless });
  assert.deepEqual([gaveUp.status, gaveUp.ready], ["todo", false]);
  assert.match(gaveUp.last_handoff.note, /^The tests still failed after \d tries, so the agent was stopped[^]*found a broken line$/);
  assert.equal(pushed(hopeless).startsWith("broken"), true);
  assert.match(heard, new RegExp(`DR-${hopeless}[^\n]*The tests still failed after 3 tries`));
  // Only work that a reviewer would get is tested, and a refusal for that is no failed try.
  const unpushed = await add("Unpushed");
  await until("work that was not pushed is pushed first", async () => (await status(unpushed)) === "in_review");
  assert.equal(pushed(unpushed), "pushed after all");
  assert.ok((await activity(unpushed)).some((b) => b.startsWith("The tests passed before the hand-in:")));
  // Damaged test settings are not the same as none: nothing is handed in until a person has mended them.
  const settings = (text) => {
    writeFileSync(join(clone, ".captain.json"), text);
    git("-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "settings", ".captain.json");
    git("-C", clone, "push", "-q", "origin", "HEAD:main");
  };
  const good = readFileSync(join(clone, ".captain.json"), "utf8");
  settings("{ damaged");
  const damaged = await add("Damaged");
  await until("the agent asks about the damaged settings", async () => (await call("needs_me")).questions.length === 1);
  assert.equal(await status(damaged), "in_progress");
  assert.ok((await activity(damaged)).some((b) => b.startsWith("The repo's tests cannot run, so this work cannot be handed in until it is fixed")));
  settings(good);
  await call("answer_question", { question: (await call("needs_me")).questions[0].question, answer: "Mended" });
  await until("the work is tested and handed in", async () => (await status(damaged)) === "in_review");
  assert.ok((await activity(damaged)).some((b) => b.startsWith("The tests passed before the hand-in:")));
  await until("the copies are removed again", () => copies().length === 0);

  // A captain orders a column, on a machine whose owner allowed it. This one puts the newest first.
  const project = (await call("get_team")).projects[0].id;
  await call("update_agent", { id: agent.id, captains: true });
  await call("set_captain", { project, status: "backlog", machine: agent.id });
  const backlog = [];
  for (const title of ["One", "Two", "Three"]) backlog.push((await call("save_issue", { title })).number);
  await call("reorder_now", { project, status: "backlog" });
  const placed = async () => (await call("get_team")).issues.filter((i) => backlog.includes(i.number)).sort((a, b) => a.position - b.position);
  await until("the captain saves its order", async () => (await placed()).every((i) => i.position !== null));
  assert.deepEqual((await placed()).map((i) => i.title), ["Three", "Two", "One"]);
  assert.equal((await placed())[0].position_reason, "Newest first: Three");
  assert.equal((await call("get_team")).projects[0].captains.backlog.last_note, "Reversed Backlog");

  // A mention in the project's channel wakes this machine. The run reads the thread and a copy of the default
  // branch, replies in the thread, and the copy is removed again.
  const asked = await call("post_message", { project, body: "@laptop what does the readme say?" });
  const thread = () => call("get_thread", { thread: asked.id });
  await until("the machine answers in the thread", async () => (await thread()).replies === 1);
  const answer = (await thread()).messages[1];
  assert.deepEqual(answer.by, { agent: true, name: "laptop" });
  assert.match(answer.text, /^yourself heard "@laptop what does the readme say\?" from driver\. The readme says hello\. Other tools: (?!allowed)/);
  // The run's tools do not include those that create or change issues.
  assert.equal((await thread()).messages[0].mentions[0].state, "answered");
  await until("the copy the run read is removed", () => !readdirSync(join(folder, "work", "acme-web")).some((name) => name.startsWith("thread-")));
  // Asked as the project's captain, the same machine answers, since it orders a column here.
  const second = await call("post_message", { project, body: "@captain are you there?" });
  await until("the captain answers", async () => (await call("get_thread", { thread: second.id })).replies === 1);
  assert.match((await call("get_thread", { thread: second.id })).messages[1].text, /^the project's captain heard/);

  // A reviewer reads a finished pull request in its own copy, and its machine merges the commit it approved.
  // GitHub tells Captain about pull requests and checks, signed with the secret the local server uses.
  const github = async (event, payload) => {
    const body = JSON.stringify({ repository: { id: 1, full_name: "acme/web" }, ...payload });
    const signature = "sha256=" + createHmac("sha256", "dev").update(body).digest("hex");
    const r = await fetch(`${SITE}/api/github/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature }, body });
    assert.equal(r.status, 200);
  };
  await call("set_reviewer", { project, machine: agent.id });
  await call("update_project", { id: project, approvals: { done: false } });
  const reviewed = await add("Easy");
  await until("the work is handed in", async () => (await status(reviewed)) === "in_review");
  const head = git("-C", origin, "rev-parse", `captain/DR-${reviewed}`);
  // The review must not start between the two messages from GitHub: an approval of a change whose checks are not known
  // yet is not merged by the machine. A paused project gets no review.
  await call("update_project", { id: project, paused: true });
  await github("pull_request", { action: "opened", pull_request: { number: 21, html_url: "https://github.com/acme/web/pull/21", title: `DR-${reviewed} Easy`, body: "", state: "open", draft: false, merged: false, head: { ref: `captain/DR-${reviewed}`, sha: head }, user: { id: 424242, login: "bot" } } });
  await github("check_suite", { check_suite: { head_sha: head, status: "completed", conclusion: "success", app: { id: 5 } } });
  await call("update_project", { id: project, paused: false });
  await until("the reviewer approves and its machine merges", async () => (await status(reviewed)) === "done");
  assert.equal(readFileSync(merged, "utf8").trim(), `pr merge 21 --repo acme/web --squash --match-head-commit ${head}`);
  const review = (await call("get_issue", { issue: reviewed })).review;
  assert.deepEqual([review.verdict, review.notes, review.merge], ["approve", `Read ${head.slice(0, 7)}: easy`, "done"]);
  await until("the reviewer's copy is removed", () => copies().length === 0);

  // When a milestone is finished, a release run plans the release and the machine publishes it: a draft first, then public.
  const milestone = (await call("save_milestone", { project, name: "First" })).id;
  await call("save_issue", { issue: reviewed, milestone });
  const release = async () => (await call("get_team")).projects[0].releases[0];
  await until("the release is planned", async () => (await release())?.state === "waiting");
  assert.deepEqual([(await release()).version, (await release()).repos.map((r) => r.name)], ["0.1.0", ["acme/web"]]);
  await call("approve_release", { release: (await release()).id });
  await until("the release is published", async () => (await release()).state === "published");
  assert.deepEqual(readFileSync(merged, "utf8").trim().split("\n").filter((l) => /^release (create|edit)/.test(l)), ["release create v0.1.0 --repo acme/web --draft --title v0.1.0 --notes-file - --target main", "release edit v0.1.0 --repo acme/web --draft=false"]);
  assert.equal(readFileSync(join(box, "notes-v0.1.0"), "utf8"), "## New\n- Easy");
  assert.equal(readFileSync(join(box, "release-v0.1.0"), "utf8").trim(), "false");

  // What lands on the person's Needs me page is said at their computer, here an issue that waits for a go to start.
  await call("update_project", { id: project, approvals: { in_progress: true } });
  const held = await add("Easy");
  for (let i = 0; i < 300 && !heard.includes(`DR-${held} waits for your go to start`); i++) await new Promise((r) => setTimeout(r, 200));
  assert.match(heard, new RegExp(`DR-${held} waits for your go to start\\. Easy`));
  await call("save_issue", { issue: held, status: "backlog" });
  await call("update_project", { id: project, approvals: { in_progress: false } });

  // Taking an issue back stops its agent.
  const slow = await add("Slow");
  await until("the slow issue starts", () => heard.includes(`DR-${slow} Slow`));
  await call("take_back", { issue: slow });
  await call("move_issue", { issue: slow, status: "backlog" });
  await until("the agent is stopped", () => /0 of 3 workers busy/.test(captain(["status"])));
  assert.equal(await status(slow), "backlog");

  // Stopping the daemon keeps the claim, and the next start goes on where it was.
  const again = await add("Slow");
  await until("the second slow issue starts", () => heard.includes(`DR-${again} Slow`));
  await stop();
  assert.equal((await machine()).online, false);
  assert.equal(await status(again), "in_progress");
  assert.match(captain(["status"]), /not running|0 of/);
  start();
  await until("it goes on after a restart", async () => (await status(again)) === "in_review");
  assert.equal(pushed(again), "continued");

  // Killing the daemon leaves its agent running with nobody listening. The next start stops that agent,
  // and continues the same issue in the same conversation, without Captain ever seeing the issue let go.
  const runOf = (n) => JSON.parse(readFileSync(join(home, "runs.json"), "utf8")).find((r) => r.issue === `DR-${n}`);
  const agentOf = (n) => {
    const run = runOf(n), note = run && join(home, "runs", run.session, "pid");
    return note && existsSync(note) && existsSync(join(home, `conversation-${run.conversation}`)) ? Number(readFileSync(note, "utf8").split(" ")[0]) : 0;
  };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const said = (n) => readFileSync(join(home, `conversation-${runOf(n).conversation}`), "utf8");
  const claims = async (n) => (await call("get_issue", { issue: n })).activity.filter((a) => a.body === "todo to in_progress").length;
  const killed = await add("Slow");
  await until("the agent of the third slow issue works", () => agentOf(killed) > 0);
  const [before, orphan] = [runOf(killed), agentOf(killed)];
  await kill();
  assert.ok(alive(orphan));
  assert.equal(await status(killed), "in_progress");
  start();
  await until("it goes on after being killed", async () => (await status(killed)) === "in_review");
  assert.equal(alive(orphan), false);
  assert.equal(pushed(killed), "continued");
  const talk = readFileSync(join(home, `conversation-${before.conversation}`), "utf8");
  assert.match(talk, /Title: Slow[^]*You were interrupted\. Check the state of your files/);
  assert.equal(readdirSync(home).filter((f) => f.startsWith("conversation-") && readFileSync(join(home, f), "utf8").includes(`<issue id="DR-${killed}">`)).length, 1);
  assert.deepEqual([await claims(killed), (await call("get_issue", { issue: killed })).attempts], [1, 0]);

  // The copy of the repo is deleted while the daemon is down. It is made again in the same place and the conversation goes on there.
  const gone = await add("Slow");
  await until("the agent of the fourth slow issue works", () => agentOf(gone) > 0);
  const copy = runOf(gone).folder, sameTalk = join(home, `conversation-${runOf(gone).conversation}`);
  await kill();
  rmSync(copy, { recursive: true, force: true });
  start();
  await until("it goes on in a new copy", async () => (await status(gone)) === "in_review");
  assert.equal(pushed(gone), "continued");
  assert.match(readFileSync(sameTalk, "utf8"), /Your copy of the repo was removed from the computer while you were away\. It was made again from your last commit/);
  assert.equal(await claims(gone), 1);

  // A conversation that Claude Code no longer has cannot go on, so the issue is given back with the reason, and is not counted as failed.
  const lost = await add("Ask");
  await until("the second question arrives", async () => (await call("needs_me")).questions.length === 1);
  rmSync(join(home, `conversation-${runOf(lost).conversation}`));
  await call("update_agent", { id: agent.id, enabled: false });
  await call("answer_question", { question: (await call("needs_me")).questions[0].question, answer: "red" });
  await until("the issue is given back", async () => (await status(lost)) === "todo");
  const back = await call("get_issue", { issue: lost });
  assert.match(JSON.stringify(back), /Claude Code no longer has the agent's conversation on this computer/);
  assert.equal(back.attempts, 0);
  await call("save_issue", { issue: lost, status: "backlog" });
  await call("update_agent", { id: agent.id, enabled: true });

  // A plan limit gives the issue back without blaming it, and the machine waits.
  const limit = await add("Limit");
  await until("the machine pauses", async () => (await machine()).paused_until > Date.now());
  const after = await call("get_issue", { issue: limit });
  assert.deepEqual([after.status, after.attempts], ["todo", 0]);

  // A removed machine stops on its own.
  await call("revoke_agent", { id: agent.id });
  await until("the machine notices", () => heard.includes("no longer connected to the team"));
  await stop();
}, { timeout: 300_000 });

test("an agent program that only draws a screen works on an issue", { skip: !server && "set CAPTAIN_SERVER to a checkout of the captain repo" }, async () => {
  execFileSync("cargo", ["build", "-q", "-p", "captain-daemon"], { stdio: "inherit", cwd: here });
  const own = join(box, "screen"), remotes = join(own, "remotes"), bare = join(remotes, "acme", "web.git"), seed = join(own, "seed"), screenHome = join(own, "home");
  git("init", "-q", "--bare", "-b", "main", bare);
  git("clone", "-q", bare, seed);
  writeFileSync(join(seed, "readme.md"), "hello");
  writeFileSync(join(seed, ".captain.json"), JSON.stringify({ tests: { command: "true" } }));
  git("-C", seed, "add", "-A");
  git("-C", seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");
  git("-C", seed, "push", "-q", "origin", "HEAD:main");

  const ada = await signIn("screener");
  const { slug } = (await ada.send("/api/teams", { name: "Screens", issue_key: "SC" })).data;
  const call = (op, input) => ada.call(slug, op, input);
  await call("link_repo", { id: 1 });
  await call("create_project", { name: "P", repos: [1] });
  const { token, agent } = await call("create_machine", { name: "terminal" });
  // There is no stand-in for gh here, so nothing is asked about branch rules: that would reach GitHub itself.
  const screenEnv = { ...env, CAPTAIN_HOME: screenHome, CAPTAIN_GIT_BASE: `file://${remotes}`, CAPTAIN_ASK_RULES: undefined };
  mkdirSync(screenHome);
  execFileSync(program, ["connect", SITE], { env: screenEnv, input: token, encoding: "utf8" });
  execFileSync(program, ["folder", join(own, "work folder")], { env: screenEnv, encoding: "utf8" });
  const config = join(screenHome, "config.json");
  // No Claude Code here at all: the issue can only be done by the program in the terminal.
  const described = { name: "Stand-in", program: fakeScreenAgent, args: ["--tools={url}"], ready: ["ready>"], busy: ["esc to interrupt"], limit: ["usage limit"], quiet: 1 };
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), claude: join(own, "no-claude-here"), agent: described }));

  // The issue talks about a usage limit. The program shows it back on its screen, and that is not a limit.
  const issue = (await call("save_issue", { title: "Warn near the usage limit", status: "todo" })).number;
  let said = "";
  const running = spawn(program, ["run"], { env: screenEnv });
  for (const s of [running.stdout, running.stderr]) s.on("data", (d) => (said += d));
  try {
    for (let i = 0; (await call("get_issue", { issue })).status !== "in_review"; i++) {
      if (i > 150) throw new Error(`The issue did not reach review\n${said}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(git("-C", bare, "show", `captain/SC-${issue}:work.txt`), "screen: Warn near the usage limit");
    const machine = (await call("get_team")).agents.find((a) => a.id === agent.id).machine;
    assert.equal(machine.paused_until ?? 0, 0);
    assert.equal(machine.tool, "Stand-in");
    // The check before a hand-in needs Claude Code. The issue says that it did not run.
    assert.ok((await call("get_issue", { issue })).activity.some((a) => a.body.startsWith("Captain does not run the repo's tests before this hand-in: Stand-in works on the issue")));
  } finally {
    await new Promise((done) => { running.on("exit", done); running.kill("SIGTERM"); });
  }
}, { timeout: 120_000 });

test("a computer connects by signing in on the website, with nothing to paste", { skip: !server && "set CAPTAIN_SERVER to a checkout of the captain repo" }, async () => {
  execFileSync("cargo", ["build", "-q", "-p", "captain-daemon"], { stdio: "inherit", cwd: here });
  const ada = await signIn("browser");
  const { slug } = (await ada.send("/api/teams", { name: "Harbour", issue_key: "HA" })).data;
  const fresh = join(box, "signed in");
  mkdirSync(fresh);
  // A test must never open a browser tab on the computer it runs on. Stand-ins for the programs that would open one
  // come first on the path, and write down if they were asked.
  const openers = join(box, "openers"), opened = join(box, "opened.txt");
  mkdirSync(openers);
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(openers, name), `#!/bin/sh\necho "$@" >> "${opened}"\n`);
    chmodSync(join(openers, name), 0o755);
  }
  const connecting = spawn(program, ["connect"], { env: { ...env, PATH: `${openers}:${process.env.PATH}`, CAPTAIN_HOME: fresh, CAPTAIN_SITE: SITE }, stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  connecting.stdout.on("data", (d) => (said += d));
  const ended = new Promise((done) => connecting.on("exit", done));

  // The program shows a short code and where to enter it. A person does that on any device, signed in.
  for (let i = 0; i < 100 && !/enter the code \S+\s/.test(said); i++) await new Promise((r) => setTimeout(r, 100));
  const [, code] = said.match(/enter the code ([A-Z]{4}-[A-Z]{4})/);
  assert.ok(said.includes(`${SITE}/link\n`));
  assert.ok((await ada.send(`/api/link/${code}`)).data.name);
  assert.equal((await ada.send("/api/link", { code, team: slug })).status, 200);

  assert.equal(await ended, 0);
  assert.match(said, /Connected to Harbour as /);
  assert.equal(existsSync(opened), false, "connecting from a script opened a browser");
  const team = await ada.call(slug, "get_team");
  assert.equal(team.agents.filter((a) => a.machine).length, 1);
  const kept = JSON.parse(readFileSync(join(fresh, "config.json"), "utf8")).teams;
  assert.deepEqual(kept.map((t) => [t.name, t.url]), [["Harbour", SITE]]);
});

test("an issue that waits for an answer frees its worker", { skip: !server && "set CAPTAIN_SERVER to a checkout of the captain repo" }, async () => {
  execFileSync("cargo", ["build", "-q", "-p", "captain-daemon"], { stdio: "inherit", cwd: here });
  // Its own team, repo and computer, so it does not lean on the test above.
  const remotes = join(box, "one worker remotes"), repo = join(remotes, "acme", "web.git"), first = join(box, "one worker clone"), own = join(box, "one worker home");
  git("init", "-q", "--bare", "-b", "main", repo);
  git("clone", "-q", repo, first);
  writeFileSync(join(first, "readme.md"), "hello");
  git("-C", first, "add", "-A");
  git("-C", first, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");
  git("-C", first, "push", "-q", "origin", "HEAD:main");

  const ada = await signIn("waiter");
  const { slug } = (await ada.send("/api/teams", { name: "Wait", issue_key: "WT" })).data;
  const call = (op, input) => ada.call(slug, op, input);
  await call("link_repo", { id: 1 });
  await call("create_project", { name: "P", repos: [1] });
  const { token, agent } = await call("create_machine", { name: "small" });
  await call("update_agent", { id: agent.id, workers: 1 });
  mkdirSync(own);
  // There is no stand-in for gh here either.
  const mine = { ...env, CAPTAIN_HOME: own, CAPTAIN_GIT_BASE: `file://${remotes}`, CAPTAIN_ASK_RULES: undefined };
  const captain = (args, input = "") => execFileSync(program, args, { env: mine, input, encoding: "utf8" });
  captain(["connect", SITE], token);
  captain(["folder", join(box, "one worker folder")]);
  const config = join(own, "config.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), claude: fakeClaude }));

  let said = "";
  const until = async (what, check) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Not reached: ${what}\n${said}`);
  };
  const add = async (title) => (await call("save_issue", { title, status: "todo" })).number;
  const issue = (n) => call("get_issue", { issue: n });
  const pushed = (n) => git("-C", repo, "show", `captain/WT-${n}:work.txt`);
  const conversations = () => readdirSync(own).filter((f) => f.startsWith("conversation-")).map((f) => readFileSync(join(own, f), "utf8"));
  const shown = () => JSON.parse(readFileSync(join(own, "status.json"), "utf8"));

  // One worker and two ready issues. The first one asks a question.
  const [ask, easy] = [await add("Ask"), await add("Easy")];
  const small = spawn(program, ["run"], { env: mine });
  for (const s of [small.stdout, small.stderr]) s.on("data", (d) => (said += d));
  try {
    // Nobody answers, and the second issue is done by the same worker.
    await until("the second issue is done while the first waits", async () => (await issue(easy)).status === "in_review");
    assert.equal(pushed(easy), "easy");
    const waiting = await issue(ask);
    assert.deepEqual([waiting.status, waiting.session.state, waiting.session.agent], ["in_progress", "awaiting_input", agent.id]);
    assert.equal((await call("needs_me")).questions.length, 1);
    // The computer shows the waiting issue apart from running ones, and its worker as free.
    await until("the worker shows as free", () => shown().running.length === 0);
    assert.deepEqual(shown().waiting.map((r) => [r.issue, r.asking]), [[`WT-${ask}`, true]]);
    assert.match(captain(["status"]), new RegExp(`0 of 1 workers busy[^]*WT-${ask} Ask \\(waits for an answer\\)`));

    // The answer continues the first issue, in the conversation it had and in the copy of the repo it had.
    const before = conversations().find((c) => c.includes("Title: Ask"));
    assert.ok(before && !before.includes("The answer:"));
    await call("answer_question", { question: (await call("needs_me")).questions[0].question, answer: "blue" });
    await until("the answer is used", async () => (await issue(ask)).status === "in_review");
    assert.equal(pushed(ask), "chose blue");
    const all = conversations();
    assert.equal(all.length, 2);
    assert.ok(all.find((c) => c.includes("Title: Ask")).includes("You asked: Red or blue?\nThe answer: blue"));
    // One agent per issue: the server never gave the waiting issue a second claim.
    assert.equal((await issue(ask)).activity.filter((a) => a.body === "todo to in_progress").length, 1);
  } finally {
    await new Promise((done) => { small.on("exit", done); small.kill("SIGTERM"); });
  }
}, { timeout: 120_000 });

test("a server reached over SSH is set up from this computer and joins the team as an SSH host", { skip: !server && "set CAPTAIN_SERVER to a checkout of the captain repo" }, async () => {
  execFileSync("cargo", ["build", "-q", "-p", "captain-daemon"], { stdio: "inherit", cwd: here });
  const ada = await signIn("remote");
  const { slug } = (await ada.send("/api/teams", { name: "Fleet", issue_key: "FL" })).data;
  // The server is a folder of its own on this computer: a stand-in for ssh runs each command with that folder as
  // its home, and writes down which address it was asked for. The server has git and Claude Code, and no captain yet.
  const mine = join(box, "my computer"), theirs = join(box, "server home"), ssh = join(box, "ssh"), asked = join(box, "ssh-asked.txt");
  mkdirSync(mine);
  mkdirSync(join(theirs, ".local/bin"), { recursive: true });
  writeFileSync(join(theirs, ".local/bin/claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(theirs, ".local/bin/claude"), 0o755);
  // A server named ada@gone cannot be reached.
  writeFileSync(ssh, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\necho "$1" >> "${asked}"\nif [ "$1" = "ada@gone" ]; then echo "ssh: connect to host gone: Operation timed out" >&2; exit 255; fi; shift\nHOME="${theirs}" CAPTAIN_HOME="${theirs}/.captain" exec sh -c "$1"\n`);
  chmodSync(ssh, 0o755);
  // What starts programs after a restart is the server's own too: stand-ins for systemd and cron write down what
  // they were asked, so that nothing reaches the ones of this computer. A Mac is only ever given a file.
  const system = join(box, "system-asked.txt");
  for (const name of ["systemctl", "loginctl", "crontab"]) {
    writeFileSync(join(theirs, ".local/bin", name), `#!/bin/sh\necho "${name} $*" >> "${system}"\n`);
    chmodSync(join(theirs, ".local/bin", name), 0o755);
  }
  const again = join(theirs, process.platform === "darwin" ? "Library/LaunchAgents/dev.bottarga.captain.plist" : ".config/systemd/user/captain.service");
  const local = { ...env, CAPTAIN_HOME: mine, CAPTAIN_SITE: SITE, CAPTAIN_SSH: ssh };
  const host = (...args) => execFileSync(program, ["host", ...args], { env: local, encoding: "utf8" });
  after(() => { try { host("stop", "ada@build"); } catch { /* it was stopped already */ } });

  // An address that ssh would read as an option never reaches ssh.
  assert.throws(() => execFileSync(program, ["host", "add", "-oProxyCommand=x"], { env: local, encoding: "utf8", stdio: "pipe" }), /not an SSH address/);
  assert.equal(existsSync(asked), false);

  const adding = spawn(program, ["host", "add", "ada@build"], { env: local, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const s of [adding.stdout, adding.stderr]) s.on("data", (d) => (said += d));
  const ended = new Promise((done) => adding.on("exit", done));
  // This computer passes on the code the server shows. A person confirms it on the website, as for any computer.
  for (let i = 0; i < 300 && !/enter the code \S+\s/.test(said) && adding.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
  const [, code] = said.match(/enter the code ([A-Z]{4}-[A-Z]{4})/) ?? assert.fail(said);
  assert.equal((await ada.send("/api/link", { code, team: slug })).status, 200);
  assert.equal(await ended, 0, said);
  assert.match(said, /Connected to Fleet as /);

  // The program was copied to the server, the connection is the server's own, and this computer only remembers the address.
  assert.ok(existsSync(join(theirs, ".captain/bin/captain")));
  const remote = JSON.parse(readFileSync(join(theirs, ".captain/config.json"), "utf8"));
  assert.deepEqual([remote.teams.map((t) => t.name), remote.ssh_host], [["Fleet"], "ada@build"]);
  const kept = JSON.parse(readFileSync(join(mine, "config.json"), "utf8"));
  assert.deepEqual([kept.teams ?? [], kept.hosts.map((h) => [h.address, h.team])], [[], [["ada@build", "Fleet"]]]);
  assert.ok(readFileSync(asked, "utf8").split("\n").filter(Boolean).every((a) => a === "ada@build"));
  // The server starts Captain again by itself after a restart, with its own program and its own folder.
  assert.match(said, /goes on when this computer is off and after the server restarts/);
  assert.doesNotMatch(said, /will not start again/);
  const starts = readFileSync(again, "utf8");
  assert.ok(starts.includes(join(theirs, ".captain/bin/captain")) && starts.includes("start") && starts.includes(join(theirs, ".captain")), starts);
  if (process.platform !== "darwin") assert.match(readFileSync(system, "utf8"), /systemctl --user enable captain\.service\nloginctl enable-linger\n/);

  // Captain runs there by itself, and the team sees an SSH host that is online.
  const machine = async () => (await ada.call(slug, "get_team")).agents.find((a) => a.machine).machine;
  const until = async (what, check) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Not reached: ${what}`);
  };
  await until("the server reports in", async () => (await machine()).online);
  assert.deepEqual([(await machine()).kind, (await machine()).host], ["ssh", "ada@build"]);
  assert.match(host("list"), /ada@build .* in Fleet {2}running/);
  assert.doesNotMatch(host("status", "ada@build"), /not running/);

  // Adding it again asks for no code: it is connected, and it runs.
  assert.doesNotMatch(host("add", "ada@build"), /enter the code/);
  assert.equal((await ada.call(slug, "get_team")).agents.filter((a) => a.machine).length, 1);

  // Stopped from here, it says so to the team and stays stopped after a restart, and starts again from here.
  host("stop", "ada@build");
  assert.match(host("list"), /ada@build .* stopped/);
  assert.equal(existsSync(again), false);
  await until("the server is offline", async () => !(await machine()).online);
  assert.match(host("start", "ada@build"), /starts again by itself/);
  assert.equal(existsSync(again), true);
  await until("the server is back", async () => (await machine()).online);

  // A host that cannot be reached is forgotten here, and the person is told its machine is still on the team.
  const known = JSON.parse(readFileSync(join(mine, "config.json"), "utf8"));
  writeFileSync(join(mine, "config.json"), JSON.stringify({ ...known, hosts: [...known.hosts, { address: "ada@gone", team: "Fleet", machine: "gone" }] }));
  assert.match(host("remove", "ada@gone"), /Forgot ada@gone here\. It is still on the team's Machines page, so remove it there: Cannot reach ada@gone over SSH/);
  assert.equal((await ada.call(slug, "get_team")).agents.filter((a) => a.machine && !a.revoked).length, 1);

  // Removed from here, it stops, leaves the team's Machines page, forgets the team, and no longer starts by itself.
  assert.match(host("remove", "ada@build"), /took it off the team and forgot it here/);
  assert.match(host("list"), /No SSH host yet/);
  assert.equal((await ada.call(slug, "get_team")).agents.filter((a) => a.machine && !a.revoked).length, 0);
  const left = JSON.parse(readFileSync(join(theirs, ".captain/config.json"), "utf8"));
  assert.deepEqual([left.teams, left.ssh_host], [[], undefined]);
  assert.equal(existsSync(again), false);
  assert.throws(() => execFileSync(program, ["host", "remove", "ada@build"], { env: local, encoding: "utf8", stdio: "pipe" }), /was not added/);
});
