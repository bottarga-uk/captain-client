//! Starts Claude Code on one issue and reads what it reports.

use crate::{Result, now};
use serde_json::{Value, json};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_LOG: usize = 50_000_000;
/// The file in a run's folder that names the agent's process while it runs.
const LEFTOVER: &str = "pid";

pub struct Job<'a> {
    pub program: &'a str,
    pub use_api_key: bool,
    pub folder: &'a Path,
    /// Where the log and the connection file go.
    pub run_folder: &'a Path,
    pub url: &'a str,
    /// The tools to ask Captain for: empty for a worker, or `captain`, `reviewer`, `release` or `loop` for those runs.
    pub tools: &'a str,
    /// Good for this one issue only.
    pub credential: &'a str,
    pub conversation: &'a str,
    pub resume: bool,
    pub prompt: &'a str,
    pub limit: Duration,
    /// A folder that goes first on the run's `PATH`: it holds the `gh` that refuses merges.
    pub first_on_path: Option<&'a Path>,
    /// More settings for Claude Code, such as the check before a hand-in.
    pub settings: Option<&'a Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Ended {
    /// It finished its turn. Whether the issue is done is Captain's to say.
    Finished(String),
    /// The subscription's limit is reached. Work can start again at this time.
    Limit { until: Option<i64> },
    /// Claude Code needs its owner to sign in or to fix the account.
    Account(String),
    /// The service had a problem that is not the issue's fault.
    Service(String),
    Failed(String),
    /// Claude Code no longer has the conversation that was to go on.
    Lost(String),
    TimedOut,
    Stopped,
}

/// Lets another thread stop a run.
#[derive(Clone, Default)]
pub struct Stopper(Arc<AtomicBool>);

impl Stopper {
    pub fn stop(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
    pub(crate) fn asked(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// What the lines of one run add up to.
#[derive(Default)]
struct Story {
    text: String,
    finished: bool,
    error: bool,
    /// The last reason given for a failed request, such as `rate_limit`.
    category: String,
    limit_until: Option<i64>,
    limited: bool,
}

impl Story {
    /// Takes in one line, and gives back a few words for the display if it says what the agent is doing.
    fn hear(&mut self, line: &Value) -> Option<String> {
        match line["type"].as_str()? {
            "assistant" => {
                if let Some(category) = line["error"].as_str() {
                    self.category = category.into();
                }
                line["message"]["content"].as_array()?.iter().rev().find_map(|part| match part["type"].as_str()? {
                    "tool_use" => Some(doing(part["name"].as_str()?, &part["input"])),
                    "text" => {
                        self.text = part["text"].as_str()?.to_string();
                        None
                    }
                    _ => None,
                })
            }
            "system" if line["subtype"] == "api_retry" => {
                self.category = line["error"].as_str().unwrap_or_default().into();
                None
            }
            "rate_limit_event" => {
                let info = &line["rate_limit_info"];
                self.limited = info["status"] == "rejected";
                self.limit_until = info["resetsAt"].as_i64().map(|s| s * 1000);
                None
            }
            "result" => {
                self.finished = true;
                self.error = line["is_error"] == true;
                if let Some(text) = line["result"].as_str() {
                    self.text = text.into();
                }
                None
            }
            _ => None,
        }
    }

    fn ending(self, clean_exit: bool, last_error: String) -> Ended {
        if self.finished && !self.error && clean_exit {
            return Ended::Finished(self.text);
        }
        // Claude Code says this on its error output and nothing else. The same words in an agent's own answer mean nothing.
        let lost = !self.finished && self.text.trim().is_empty() && last_error.contains("No conversation found");
        let why = [self.text, last_error].into_iter().find(|t| !t.trim().is_empty()).unwrap_or_else(|| "Claude Code stopped without saying why".into());
        let why: String = why.trim().chars().take(1000).collect();
        match self.category.as_str() {
            _ if lost => Ended::Lost(why),
            _ if self.limited => Ended::Limit { until: self.limit_until.filter(|t| *t > now()) },
            "rate_limit" => Ended::Limit { until: self.limit_until.filter(|t| *t > now()) },
            "authentication_failed" | "billing_error" | "oauth_org_not_allowed" => Ended::Account(why),
            "server_error" | "overloaded" => Ended::Service(why),
            _ => Ended::Failed(why),
        }
    }
}

/// A few words such as "Editing src/main.rs". Never the content, which stays on this computer.
fn doing(tool: &str, input: &Value) -> String {
    let short = |key: &str| {
        let text = input[key].as_str().unwrap_or_default();
        let name = text.rsplit('/').next().unwrap_or(text);
        name.chars().take(60).collect::<String>()
    };
    match tool {
        "Edit" | "Write" | "NotebookEdit" => format!("Editing {}", short("file_path")),
        "Read" => format!("Reading {}", short("file_path")),
        "Grep" | "Glob" => "Searching the code".into(),
        "Bash" => input["description"].as_str().map_or("Running a command".into(), |d| d.chars().take(80).collect()),
        "WebSearch" | "WebFetch" => "Reading the web".into(),
        "mcp__captain__finish_issue" => "Handing in the work".into(),
        t if t.starts_with("mcp__captain__") => "Reporting to Captain".into(),
        t => format!("Using {}", t.chars().take(40).collect::<String>()),
    }
}

/// Where Claude Code is. An app started from the Dock does not get the folders a terminal searches.
pub fn find() -> String {
    let home = std::env::home_dir().unwrap_or_default();
    let usual = [".local/bin/claude", ".claude/local/claude", ".npm-global/bin/claude"].map(|p| home.join(p));
    let on_path = std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join("claude").is_file()));
    match usual.into_iter().chain(["/opt/homebrew/bin/claude".into(), "/usr/local/bin/claude".into()]).find(|p| p.is_file()) {
        Some(found) if !on_path => found.to_string_lossy().into_owned(),
        _ => "claude".into(),
    }
}

/// Runs one turn of the conversation and waits for it to end.
pub fn run(job: &Job, stopper: &Stopper, mut progress: impl FnMut(String)) -> Result<Ended> {
    let connection = job.run_folder.join("captain-mcp.json");
    crate::store::write(
        &connection,
        &json!({ "mcpServers": { "captain": { "type": "http", "url": format!("{}/mcp{}", job.url, if job.tools.is_empty() { String::new() } else { format!("?as={}", job.tools) }), "headers": { "Authorization": format!("Bearer {}", job.credential) } } } }),
    )?;
    let mut command = Command::new(job.program);
    if let Some(settings) = job.settings {
        let file = job.run_folder.join("claude-settings.json");
        crate::store::write(&file, settings)?;
        command.arg("--settings").arg(file);
    }
    command
        .args(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--permission-prompts", "none"])
        .args(["--strict-mcp-config", "--allowedTools", "mcp__captain", "--mcp-config"])
        .arg(&connection)
        .args([if job.resume { "--resume" } else { "--session-id" }, job.conversation])
        .current_dir(job.folder)
        // Set when Captain itself was started from inside Claude Code.
        .env_remove("CLAUDECODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(first) = job.first_on_path {
        command.env("PATH", crate::hooks::path(first, None));
    }
    if !job.use_api_key {
        // With a key in the environment, runs would be billed to it instead of the subscription.
        command.env_remove("ANTHROPIC_API_KEY").env_remove("ANTHROPIC_AUTH_TOKEN");
    }
    // Its own group, so that stopping a run also stops the commands it started.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.spawn().map_err(|e| format!("Claude Code did not start: {e}"))?;
    // Written down at once, so that a Captain that is killed can find and stop this agent when it starts again.
    let _ = std::fs::write(job.run_folder.join(LEFTOVER), format!("{} {}", child.id(), job.conversation));

    let mut stdin = child.stdin.take().ok_or("no input")?;
    let prompt = job.prompt.to_string();
    std::thread::spawn(move || stdin.write_all(prompt.as_bytes()));
    let errors = child.stderr.take().ok_or("no output")?;
    let last_error = Arc::new(Mutex::new(String::new()));
    let error_reader = {
        let last_error = last_error.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(errors).lines().map_while(std::result::Result::ok).filter(|l| !l.trim().is_empty()) {
                *last_error.lock().unwrap() = line;
            }
        })
    };
    // Lines arrive over a channel, so that a silent agent can still be stopped or timed out.
    let (send, lines) = std::sync::mpsc::sync_channel(100);
    let output = child.stdout.take().ok_or("no output")?;
    std::thread::spawn(move || {
        for line in BufReader::new(output).split(b'\n').map_while(std::result::Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let mut log = File::options().create(true).append(true).open(job.run_folder.join("log.jsonl")).map_err(|e| e.to_string())?;
    let (mut story, mut logged, started) = (Story::default(), 0, Instant::now());
    let mut cut_short = None;
    loop {
        match lines.recv_timeout(Duration::from_millis(250)) {
            Ok(line) => {
                if logged < MAX_LOG {
                    logged += line.len() + 1;
                    let _ = log.write_all(&line).and_then(|_| log.write_all(b"\n"));
                }
                if let Some(words) = serde_json::from_slice(&line).ok().and_then(|line| story.hear(&line)) {
                    progress(words);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            // A command left running in the background can hold the output open after the agent has gone.
            Err(_) if child.try_wait().is_ok_and(|s| s.is_some()) => break,
            Err(_) => {}
        }
        if stopper.asked() {
            cut_short = Some(Ended::Stopped);
        } else if started.elapsed() > job.limit {
            cut_short = Some(Ended::TimedOut);
        }
        if cut_short.is_some() {
            break;
        }
    }
    let status = end(&mut child, cut_short.is_some());
    let _ = std::fs::remove_file(&connection);
    let _ = std::fs::remove_file(job.run_folder.join(LEFTOVER));
    if let Some(ended) = cut_short {
        return Ok(ended);
    }
    if status {
        return Ok(story.ending(true, String::new()));
    }
    let _ = error_reader.join();
    let last_error = last_error.lock().unwrap().clone();
    Ok(story.ending(false, last_error))
}

/// Waits for the process and everything it started. Asks first and insists after ten seconds.
fn end(child: &mut Child, hurry: bool) -> bool {
    let group = child.id();
    if hurry {
        signal(group, false, child);
    }
    let patience = Instant::now();
    let mut status = None;
    while status.is_none() && patience.elapsed() < Duration::from_secs(10) {
        status = child.try_wait().ok().flatten();
        std::thread::sleep(Duration::from_millis(50));
    }
    // Whatever is left in the group is a stray command. The group's number stays taken while any of it lives.
    signal(group, true, child);
    status.or_else(|| child.wait().ok()).is_some_and(|s| s.success())
}

#[cfg(unix)]
fn signal(group: u32, force: bool, _: &mut Child) {
    // SAFETY: a plain system call. It fails harmlessly when the group is already gone.
    unsafe { libc::kill(-(group as i32), if force { libc::SIGKILL } else { libc::SIGTERM }) };
}

#[cfg(not(unix))]
fn signal(_: u32, _: bool, child: &mut Child) {
    let _ = child.kill();
}

/// Stops the agent of a run that outlived the Captain which started it, as after a crash or a forced update.
/// Two agents must never work in one copy with one conversation. Says whether there was one to stop.
pub fn stop_leftover(run_folder: &Path) -> bool {
    let note = run_folder.join(LEFTOVER);
    let Ok(text) = std::fs::read_to_string(&note) else { return false };
    // The credential of a run that is over is of no use lying around.
    let _ = std::fs::remove_file(run_folder.join("captain-mcp.json"));
    let mut parts = text.split_whitespace();
    let found = match (parts.next().and_then(|p| p.parse::<u32>().ok()), parts.next()) {
        (Some(group), Some(conversation)) if group > 1 => {
            // Without an age nothing started by the agent can be told from a stranger, so only the agent itself is stopped.
            let age = note.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).map_or(0, |age| age.as_secs());
            stop_group(group, conversation, age)
        }
        _ => false,
    };
    let _ = std::fs::remove_file(note);
    found
}

#[cfg(unix)]
fn stop_group(group: u32, conversation: &str, age: u64) -> bool {
    let Ok(out) = Command::new("ps").args(["-A", "-o", "pid=,pgid=,etime=,command="]).output() else { return false };
    if !ours(&String::from_utf8_lossy(&out.stdout), group, conversation, age) {
        return false;
    }
    let kill = |signal| unsafe { libc::kill(-(group as i32), signal) };
    // SAFETY: plain system calls. They fail harmlessly when the group is already gone.
    kill(libc::SIGTERM);
    let patience = Instant::now();
    while kill(0) == 0 && patience.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    kill(libc::SIGKILL);
    true
}

#[cfg(not(unix))]
fn stop_group(_: u32, _: &str, _: u64) -> bool {
    false
}

/// Whether the process group in this list of `pid pgid elapsed command` lines is still the agent we started.
/// A number is given to a new process only when no group uses it. So if the first process is alive it must
/// carry our conversation. If it is gone, what is left in its group are commands it started, and those are
/// younger than our note of it. After a restart of the computer or a long time the number can belong to a
/// stranger's group, which is older than the note or began long after it, and is left alone.
#[cfg(any(unix, test))]
fn ours(processes: &str, group: u32, conversation: &str, note_age: u64) -> bool {
    let rows: Vec<(u32, u32, Option<u64>, &str)> = processes
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let (pid, pgid, elapsed) = (parts.next()?, parts.next()?, parts.next()?);
            // The numbers before the command cannot hold a conversation's name, so the whole line serves as the command.
            Some((pid.parse().ok()?, pgid.parse().ok()?, seconds(elapsed), line))
        })
        .collect();
    match rows.iter().find(|(pid, ..)| *pid == group) {
        Some((_, pgid, _, command)) => *pgid == group && command.contains(conversation),
        None => {
            let mut left = rows.iter().filter(|(_, pgid, ..)| *pgid == group).peekable();
            // A few seconds pass between starting the agent and noting it.
            left.peek().is_some() && left.all(|(_, _, elapsed, _)| elapsed.is_some_and(|e| e <= note_age + 5))
        }
    }
}

/// The seconds in `[[days-]hours:]minutes:seconds`, which is how `ps` gives the time since a process began.
#[cfg(any(unix, test))]
fn seconds(elapsed: &str) -> Option<u64> {
    let (days, clock) = elapsed.split_once('-').unwrap_or(("0", elapsed));
    let mut total = 0;
    for part in clock.split(':') {
        total = total * 60 + part.parse::<u64>().ok()?;
    }
    Some(days.parse::<u64>().ok()? * 86_400 + total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_our_own_agent_is_stopped_after_a_crash() {
        let list = "  1     1 12-03:04:05 /sbin/launchd\n  700   700    10:00 node claude -p --resume abc-123\n  701   700    00:30 sleep 60\n  800   800 01:00:00 vim notes\n  901   900    05:00 cargo build\n  902   900    00:07 sleep 5\n";
        assert!(ours(list, 700, "abc-123", 600));
        // The number now belongs to another program.
        assert!(!ours(list, 800, "abc-123", 600));
        assert!(!ours(list, 701, "abc-123", 600));
        // Nothing is left.
        assert!(!ours(list, 600, "abc-123", 600));
        // The agent is gone, and commands it started are still there.
        assert!(ours(list, 900, "abc-123", 600));
        // They began before the agent did, as after the computer was started again: a stranger's.
        assert!(!ours(list, 900, "abc-123", 120));
        assert_eq!(seconds("12-03:04:05"), Some(12 * 86_400 + 3 * 3600 + 4 * 60 + 5));
        assert_eq!(seconds("00:07"), Some(7));
        assert_eq!(seconds("soon"), None);
    }

    #[test]
    fn a_conversation_that_is_gone_is_told_apart() {
        assert_eq!(story(&[], false), Ended::Failed("last words".into()));
        let lost = "No conversation found with session ID: abc";
        let mut gone = Story::default();
        gone.hear(&json!({ "type": "system", "subtype": "init" }));
        assert_eq!(gone.ending(false, lost.into()), Ended::Lost(lost.into()));
        // An agent that only quotes the words has not lost anything.
        let mut quoting = Story::default();
        quoting.hear(&json!({ "type": "result", "is_error": true, "result": "It printed: No conversation found" }));
        assert_eq!(quoting.ending(false, lost.into()), Ended::Failed("It printed: No conversation found".into()));
    }

    fn story(lines: &[Value], clean: bool) -> Ended {
        let mut story = Story::default();
        for line in lines {
            story.hear(line);
        }
        story.ending(clean, "last words".into())
    }

    #[test]
    fn a_limit_is_not_the_issues_fault() {
        let reset = now() / 1000 + 3600;
        let limit = json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "rejected", "resetsAt": reset } });
        // Claude Code calls this result a success and marks it as an error as well.
        let result = json!({ "type": "result", "subtype": "success", "is_error": true, "result": "limit reached" });
        assert_eq!(story(&[limit, result.clone()], false), Ended::Limit { until: Some(reset * 1000) });
        let retry = |error: &str| json!({ "type": "system", "subtype": "api_retry", "error": error });
        assert_eq!(story(&[retry("rate_limit"), result.clone()], false), Ended::Limit { until: None });
        assert_eq!(story(&[retry("authentication_failed"), result.clone()], false), Ended::Account("limit reached".into()));
        assert_eq!(story(&[retry("server_error"), result.clone()], false), Ended::Service("limit reached".into()));
        assert_eq!(story(&[result], false), Ended::Failed("limit reached".into()));
        assert_eq!(story(&[], false), Ended::Failed("last words".into()));
        // A warning before the limit, followed by a normal end, is a normal end.
        let warning = json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed_warning", "resetsAt": reset } });
        let fine = json!({ "type": "result", "is_error": false, "result": "ok" });
        assert_eq!(story(&[warning, fine], true), Ended::Finished("ok".into()));
    }

    #[test]
    fn not_signed_in_is_about_the_computer() {
        // As Claude Code 2.1.358 reports it: the reason is on the assistant line, and the result calls itself a success.
        let said = json!({ "type": "assistant", "error": "authentication_failed", "message": { "content": [{ "type": "text", "text": "Authentication error" }] } });
        let result = json!({ "type": "result", "subtype": "success", "is_error": true, "terminal_reason": "api_error", "result": "Authentication error" });
        assert_eq!(story(&[said, result], false), Ended::Account("Authentication error".into()));
    }

    #[test]
    fn the_display_says_what_is_happening_and_not_what_is_in_it() {
        let line = json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "hm" }, { "type": "tool_use", "name": "Edit", "input": { "file_path": "/a/b/main.rs", "new_string": "secret" } }] } });
        assert_eq!(Story::default().hear(&line).as_deref(), Some("Editing main.rs"));
    }
}
