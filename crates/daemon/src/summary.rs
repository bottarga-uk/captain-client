//! The few words that sum up what this computer is doing, for the menu bar icon and for notifications.

use crate::engine::{Notice, Status};
use serde::{Deserialize, Serialize};

/// Which picture the menu bar shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mood {
    Working,
    Ready,
    Needs,
    Paused,
    Limit,
    Offline,
}

impl Mood {
    pub fn name(self) -> &'static str {
        match self {
            Mood::Working => "working",
            Mood::Ready => "ready",
            Mood::Needs => "needs",
            Mood::Paused => "paused",
            Mood::Limit => "limit",
            Mood::Offline => "offline",
        }
    }
}

/// The kinds of notification, each with its own switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Question,
    Failed,
    HandedOver,
    Limit,
    Problem,
    /// Something waits for the person's go: an approval, a start or a handover.
    Approval,
}

fn many(n: usize, one: &str, more: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {more}") }
}

pub fn minutes(until: i64, now: i64) -> String {
    let left = ((until - now).max(0) + 59_999) / 60_000;
    match left {
        0..=1 => "1 minute".into(),
        2..=89 => format!("{left} minutes"),
        _ => many(((left + 30) / 60) as usize, "hour", "hours"),
    }
}

/// The picture and the line under the pointer. What needs a person comes first, because that is what the icon is for.
pub fn mood(status: &Status, now: i64) -> (Mood, String) {
    let asking = status.waiting.iter().filter(|r| r.asking).count();
    if status.teams.is_empty() {
        (Mood::Ready, "Captain is not connected to a team yet".into())
    } else if asking > 0 {
        (Mood::Needs, format!("{} for you", many(asking, "question", "questions")))
    } else if status.paused {
        (Mood::Paused, "Paused by you".into())
    } else if let Some(until) = status.paused_until {
        (Mood::Limit, format!("{}. Goes on in {}", status.problem.as_deref().unwrap_or("Waiting"), minutes(until, now)))
    } else if !status.teams.iter().any(|t| t.online) {
        (Mood::Offline, "Trying to reconnect".into())
    } else if !status.running.is_empty() {
        (Mood::Working, format!("{} of {} busy", status.running.len(), many(status.workers, "worker", "workers")))
    } else if !status.teams.iter().any(|t| t.working) {
        (Mood::Paused, "Switched off on the website".into())
    } else {
        (Mood::Ready, format!("Ready, {}", many(status.workers, "free worker", "free workers")))
    }
}

/// A notification: its kind, its title and one line under it.
pub fn words(notice: &Notice, now: i64) -> (Kind, String, String) {
    match notice {
        Notice::Question { issue, title } => (Kind::Question, format!("{issue} has a question for you"), title.clone()),
        Notice::Failed { issue, title, why } => (Kind::Failed, format!("{issue} stopped"), format!("{title}. {why}")),
        Notice::HandedOver { issue, title } => (Kind::HandedOver, format!("{issue} is ready for review"), title.clone()),
        Notice::LimitReached { until } => (Kind::Limit, "The subscription limit is reached".into(), format!("Work goes on in {}", minutes(*until, now))),
        Notice::Problem(why) => (Kind::Problem, "Captain has a problem".into(), why.clone()),
        Notice::Unprotected { repo, words } => (Kind::Problem, format!("{repo} is not protected on GitHub"), words.clone()),
        Notice::Needs { kind, issue, title } => {
            let (kind, words) = match kind.as_str() {
                "question" => (Kind::Question, format!("{issue} has a question for you")),
                "answered" => (Kind::Question, format!("A captain answered a question on {issue}")),
                "stuck" => (Kind::Failed, format!("Agents gave up on {issue}")),
                // For a thread, Captain sends the project's name in place of an issue.
                "thread" => (Kind::Question, format!("A thread in {issue} waits for you")),
                "start" => (Kind::Approval, format!("{issue} waits for your go to start")),
                "handover" => (Kind::Approval, format!("{issue} waits for your go to be reviewed")),
                _ => (Kind::Approval, format!("{issue} waits for your approval")),
            };
            (kind, words, title.clone())
        }
        Notice::Waiting { count } => (Kind::Approval, format!("{} for you", many(*count, "thing waits", "things wait")), "Open Needs me on the Captain website to see them.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{RunStatus, TeamStatus};

    fn run(asking: bool) -> RunStatus {
        RunStatus { issue: "CAP-1".into(), title: "Fix it".into(), repo: "a/b".into(), since: 0, doing: "Waiting".into(), site: String::new(), asking }
    }

    #[test]
    fn the_icon_follows_what_happens() {
        let mut status = Status::default();
        assert_eq!(mood(&status, 0).0, Mood::Ready);
        status.teams.push(TeamStatus { name: "Crew".into(), url: String::new(), online: false, working: true, problem: None });
        status.workers = 3;
        assert_eq!(mood(&status, 0), (Mood::Offline, "Trying to reconnect".into()));
        status.teams[0].online = true;
        assert_eq!(mood(&status, 0), (Mood::Ready, "Ready, 3 free workers".into()));
        status.running.push(run(false));
        assert_eq!(mood(&status, 0), (Mood::Working, "1 of 3 workers busy".into()));
        status.paused_until = Some(600_000);
        status.problem = Some("The Claude subscription has reached its limit".into());
        assert_eq!(mood(&status, 0), (Mood::Limit, "The Claude subscription has reached its limit. Goes on in 10 minutes".into()));
        status.paused = true;
        assert_eq!(mood(&status, 0).0, Mood::Paused);
        // A run that waits for a free worker is not a question.
        status.waiting.push(run(false));
        assert_eq!(mood(&status, 0).0, Mood::Paused);
        status.waiting.push(run(true));
        assert_eq!(mood(&status, 0), (Mood::Needs, "1 question for you".into()));
    }

    #[test]
    fn what_waits_for_the_person_is_said_in_plain_words() {
        let say = |kind: &str| words(&Notice::Needs { kind: kind.into(), issue: "CAP-3".into(), title: "Fix it".into() }, 0);
        assert_eq!(say("approval"), (Kind::Approval, "CAP-3 waits for your approval".into(), "Fix it".into()));
        assert_eq!(say("start").1, "CAP-3 waits for your go to start");
        assert_eq!(say("stuck"), (Kind::Failed, "Agents gave up on CAP-3".into(), "Fix it".into()));
        assert_eq!(say("answered").0, Kind::Question);
        assert_eq!(words(&Notice::Waiting { count: 1 }, 0).1, "1 thing waits for you");
        assert_eq!(words(&Notice::Waiting { count: 3 }, 0).1, "3 things wait for you");
    }

    #[test]
    fn time_left_reads_well() {
        assert_eq!(minutes(1, 0), "1 minute");
        assert_eq!(minutes(61_000, 0), "2 minutes");
        assert_eq!(minutes(5 * 3_600_000, 0), "5 hours");
    }
}
