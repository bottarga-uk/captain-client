//! What the window can ask for. Nothing here takes a file path or a web address from the page and uses it as given.

use crate::{Captain, tray};
use captain_daemon::engine::{Event, Status};
use captain_daemon::summary::{self, Kind, Mood};
use captain_daemon::hosts::{self, Removed, Ssh, Step};
use captain_daemon::{claude, now, setup, store};
use serde::Serialize;
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt as _;
use tauri_plugin_opener::OpenerExt as _;

type Answer<T> = Result<T, String>;

#[derive(Serialize)]
pub struct Team {
    id: String,
    name: String,
    site: String,
    machine: String,
}

#[derive(Serialize)]
pub struct Repo {
    name: String,
    folder: String,
}

/// A server reached over SSH that runs Captain as a machine of its own.
#[derive(Serialize)]
pub struct HostLook {
    address: String,
    team: String,
    machine: String,
    /// "running", "stopped", why it could not be asked, or nothing while that is not known yet.
    state: Option<String>,
}

/// A host that is being set up.
#[derive(Serialize)]
pub struct Adding {
    address: String,
    words: String,
    code: Option<String>,
}

/// Everything the window shows.
#[derive(Serialize)]
pub struct Look {
    status: Status,
    mood: Mood,
    words: String,
    teams: Vec<Team>,
    /// The one folder agents work in.
    folder: String,
    /// The person's own git checkouts that agents could reach from that folder, by name. The window warns about them.
    checkouts: Vec<String>,
    repos: Vec<Repo>,
    quiet: Vec<Kind>,
    address: Option<String>,
    /// The code of a sign-in that waits for approval on the website, and the page to enter it on from another device.
    signing_in: Option<String>,
    sign_in_page: Option<String>,
    sign_in_error: Option<String>,
    /// Whether the Mac lets Captain show notifications: allowed, refused, undecided or unknown.
    notifications: &'static str,
    /// Why the last notification could not be shown.
    notification_problem: Option<String>,
    at_login: bool,
    /// Claude Code was found on this computer.
    claude: bool,
    /// How many issues the person lets this computer work on at once. 0 means as many as the team allows.
    sessions: usize,
    /// The other agent program: its name, whether it is on this computer, and how many sessions go to it.
    /// No number means all of them.
    agent: String,
    agent_found: bool,
    agent_sessions: Option<usize>,
    hosts: Vec<HostLook>,
    host_adding: Option<Adding>,
    host_error: Option<String>,
    trouble: Option<String>,
    version: &'static str,
    now: i64,
}

fn found_claude(configured: Option<&str>) -> bool {
    let program = configured.map(str::to_string).unwrap_or_else(claude::find);
    let path = std::path::Path::new(&program);
    path.is_file() || std::env::var_os("PATH").is_some_and(|dirs| std::env::split_paths(&dirs).any(|dir| dir.join(&program).is_file()))
}

fn see(app: &AppHandle, captain: &Captain) -> Answer<Look> {
    crate::notify::refresh();
    let config = captain.home.config()?;
    let status = captain.status.lock().unwrap().clone();
    let (mood, words) = summary::mood(&status, now());
    let choices = captain.choices.lock().unwrap().clone();
    // Each lock is taken and let go in a statement of its own. Two locks of one mutex inside the literal below
    // would wait on each other for ever, and this runs on the main thread.
    let sign_in = captain.sign_in.lock().unwrap().clone();
    let known = captain.hosts.lock().unwrap().clone();
    // Codex is offered when the person has described no program of their own.
    let described = config.agent.as_ref().is_some_and(|a| !a.program.is_empty());
    let agent = config.agent.clone().filter(|_| described).unwrap_or_else(store::Agent::codex);
    Ok(Look {
        mood,
        words,
        status,
        teams: config.teams.iter().map(|t| Team { id: t.team().into(), name: t.name.clone(), site: format!("{}/t/{}", t.url, t.slug), machine: t.machine.clone() }).collect(),
        folder: config.workspace().display().to_string(),
        checkouts: setup::checkouts(&config.workspace()),
        repos: config.repos.iter().map(|r| Repo { name: r.name.clone(), folder: r.path.display().to_string() }).collect(),
        quiet: choices.quiet.into_iter().collect(),
        address: choices.address,
        signing_in: sign_in.as_ref().map(|s| s.code.clone()),
        sign_in_page: sign_in.map(|s| s.anywhere),
        sign_in_error: captain.sign_in_error.lock().unwrap().clone(),
        notifications: crate::notify::state(),
        notification_problem: crate::notify::failure(),
        at_login: app.autolaunch().is_enabled().unwrap_or(false),
        claude: found_claude(config.claude.as_deref()),
        sessions: config.sessions,
        agent_found: found_claude(Some(agent.program.as_str())),
        agent: if agent.name.is_empty() { agent.program } else { agent.name },
        agent_sessions: if described { config.agent_sessions } else { Some(0) },
        hosts: config.hosts.iter().map(|h| HostLook { address: h.address.clone(), team: h.team.clone(), machine: h.machine.clone(), state: known.states.get(&h.address).cloned() }).collect(),
        host_adding: known.adding.map(|(address, words, code)| Adding { address, words, code }),
        host_error: known.error,
        trouble: captain.trouble.lock().unwrap().clone(),
        version: env!("CARGO_PKG_VERSION"),
        now: now(),
    })
}

fn keep(captain: &Captain) -> Answer<()> {
    store::write(&captain.choices_file(), &*captain.choices.lock().unwrap())
}

#[tauri::command]
pub fn look(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    see(&app, &captain)
}

/// Opens the browser on Captain's own site, where the person signs in with GitHub and approves this computer.
/// Then asks every two seconds, for ten minutes, whether they have. The page never sees a token.
#[tauri::command(async)]
pub fn sign_in(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    let started = setup::sign_in(&setup::site())?;
    app.opener().open_url(&started.page, None::<&str>).map_err(|e| e.to_string())?;
    *captain.sign_in.lock().unwrap() = Some(started.clone());
    *captain.sign_in_error.lock().unwrap() = None;
    let waiting = app.clone();
    std::thread::spawn(move || {
        let app = waiting;
        let captain = app.state::<Captain>();
        let mine = || captain.sign_in.lock().unwrap().as_ref().is_some_and(|s| s.verifier == started.verifier);
        let mut done = Err("Nobody approved in ten minutes. Press Sign in again".to_string());
        for _ in 0..300 {
            std::thread::sleep(std::time::Duration::from_secs(2));
            if !mine() {
                // Cancelled, or started again.
                return;
            }
            match setup::finish_sign_in(&captain.home, &started) {
                Ok(None) => continue,
                Ok(Some((connection, _))) => {
                    captain.choices.lock().unwrap().address = Some(connection.url);
                    done = keep(&captain);
                }
                Err(why) => done = Err(why),
            }
            break;
        }
        if !mine() {
            return;
        }
        *captain.sign_in.lock().unwrap() = None;
        match done {
            Ok(()) => {
                captain.wake(&app);
                captain.tell(Event::Reload);
                tray::refresh(&app);
            }
            Err(why) => *captain.sign_in_error.lock().unwrap() = Some(why),
        }
        let shown = app.clone();
        let _ = app.run_on_main_thread(move || crate::show(&shown));
    });
    see(&app, &captain)
}

/// Stops waiting for a sign-in.
#[tauri::command]
pub fn cancel_sign_in(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    *captain.sign_in.lock().unwrap() = None;
    *captain.sign_in_error.lock().unwrap() = None;
    see(&app, &captain)
}

/// The token comes from the Machines page of the website. It is checked there before anything is kept.
#[tauri::command(async)]
pub fn connect(app: AppHandle, captain: State<Captain>, address: String, token: String) -> Answer<Look> {
    let (connection, _) = setup::connect(&captain.home, &address, &token)?;
    captain.choices.lock().unwrap().address = Some(connection.url);
    keep(&captain)?;
    captain.wake(&app);
    captain.tell(Event::Reload);
    tray::refresh(&app);
    see(&app, &captain)
}

/// Stops the agents for a moment, hands this team's issues back and forgets the team.
#[tauri::command(async)]
pub fn disconnect(app: AppHandle, captain: State<Captain>, team: String) -> Answer<Look> {
    captain.stop();
    let done = setup::disconnect(&captain.home, &team);
    captain.wake(&app);
    tray::refresh(&app);
    done?;
    see(&app, &captain)
}

/// Asks for the working folder with the Mac's own window, so the page never names a path.
#[tauri::command(async)]
pub fn choose_folder(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    captain.busy.store(true, Ordering::Relaxed);
    let picked = app.dialog().file().set_title("Choose the folder agents work in").set_directory(captain.home.config()?.workspace()).set_can_create_directories(true).blocking_pick_folder();
    captain.busy.store(false, Ordering::Relaxed);
    let shown = app.clone();
    let _ = app.run_on_main_thread(move || crate::show(&shown));
    if let Some(folder) = picked {
        let folder = folder.into_path().map_err(|e| e.to_string())?;
        setup::set_folder(&captain.home, &folder)?;
        captain.tell(Event::Reload);
    }
    see(&app, &captain)
}

#[tauri::command]
pub fn remove_repo(app: AppHandle, captain: State<Captain>, name: String) -> Answer<Look> {
    setup::remove_repo(&captain.home, &name)?;
    captain.tell(Event::Reload);
    see(&app, &captain)
}

/// Sets how many issues this computer works on at once, and how many of those go to the other agent program.
#[tauri::command]
pub fn set_sessions(app: AppHandle, captain: State<Captain>, sessions: Option<usize>, agent_sessions: Option<usize>) -> Answer<Look> {
    if let Some(sessions) = sessions {
        setup::set_sessions(&captain.home, sessions)?;
    }
    if let Some(agent_sessions) = agent_sessions {
        setup::set_agent_sessions(&captain.home, agent_sessions)?;
    }
    captain.tell(Event::Reload);
    see(&app, &captain)
}

/// Asks one host whether Captain runs there, and notes the answer for the window.
fn ask_host(captain: &Captain, address: &str) {
    let state = match hosts::status(&Ssh::find(), address) {
        Ok((true, _)) => "running".to_string(),
        Ok((false, _)) => "stopped".to_string(),
        Err(why) => why,
    };
    captain.hosts.lock().unwrap().states.insert(address.to_string(), state);
}

/// Sets a server up over SSH: puts the captain program there, connects it to a team and starts it. It takes
/// a while, so it goes on beside the window, which is told at each step. The code to confirm opens in the browser.
#[tauri::command(async)]
pub fn add_host(app: AppHandle, captain: State<Captain>, address: String) -> Answer<Look> {
    let address = hosts::check_address(&address)?;
    {
        let mut known = captain.hosts.lock().unwrap();
        if known.adding.is_some() {
            return Err("Another host is being set up. Wait for it to finish".into());
        }
        known.adding = Some((address.clone(), format!("Looking at {address}"), None));
        known.error = None;
    }
    let working = app.clone();
    std::thread::spawn(move || {
        let app = working;
        let captain = app.state::<Captain>();
        let tell = |words: String, code: Option<String>| {
            captain.hosts.lock().unwrap().adding = Some((address.clone(), words, code));
            let _ = app.emit("hosts", ());
        };
        let mut warning = None;
        let done = hosts::add(&captain.home, &Ssh::find(), &address, hosts::own_program().as_deref(), false, |step| match step {
            Step::Checking => {}
            Step::Installing => tell("Putting the captain program on it. If it has to be built there, this takes a few minutes".into(), None),
            Step::Code { code, page, .. } => {
                let _ = app.opener().open_url(&page, None::<&str>);
                tell("Confirm this code in your browser and pick the team".into(), Some(code));
            }
            Step::Connected { team, machine } => tell(format!("Connected to {team} as {machine}"), None),
            Step::Starting => tell("Starting Captain there".into(), None),
            Step::Warning(words) => warning = Some(words),
        });
        if done.is_ok() {
            ask_host(&captain, &address);
        }
        let mut known = captain.hosts.lock().unwrap();
        known.adding = None;
        known.error = done.err().or(warning);
        drop(known);
        let _ = app.emit("hosts", ());
    });
    see(&app, &captain)
}

/// Starts or stops Captain on a host, or stops it, takes it off the team and forgets the host here.
#[tauri::command(async)]
pub fn host(app: AppHandle, captain: State<Captain>, address: String, action: String) -> Answer<Look> {
    // Only a host the person added is ever asked anything.
    if !captain.home.config()?.hosts.iter().any(|h| h.address == address) {
        return Err("That host was not added".into());
    }
    let ssh = Ssh::find();
    let done = match action.as_str() {
        // A host that runs and will not start by itself later says so where an error would stand.
        "start" => hosts::start(&ssh, &address).and_then(|warning| warning.map_or(Ok(()), Err)),
        "stop" => hosts::stop(&ssh, &address),
        "remove" => hosts::remove(&captain.home, &ssh, &address).and_then(|removed| match removed {
            Removed::Kept(why) => Err(format!("{address} is forgotten here. It is still on your team's Machines page, so remove it there: {why}")),
            _ => Ok(()),
        }),
        _ => Err("Nothing to do".into()),
    };
    if action == "remove" {
        captain.hosts.lock().unwrap().states.remove(&address);
    } else {
        ask_host(&captain, &address);
    }
    captain.hosts.lock().unwrap().error = done.err();
    see(&app, &captain)
}

/// Asks every host whether Captain runs there. The window asks when the person opens Settings.
#[tauri::command(async)]
pub fn check_hosts(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    let known = captain.home.config()?.hosts;
    std::thread::scope(|scope| {
        for host in &known {
            let captain = &captain;
            scope.spawn(move || ask_host(captain, &host.address));
        }
    });
    see(&app, &captain)
}

/// Shows one notification now, so the person sees whether the Mac lets them through.
#[tauri::command(async)]
pub fn test_notification(app: AppHandle, captain: State<Captain>) -> Answer<Look> {
    crate::notify::send("Captain can reach you", "This is how Captain tells you when an agent needs you.");
    // The Mac answers a moment later whether it was shown.
    std::thread::sleep(std::time::Duration::from_millis(700));
    see(&app, &captain)
}

/// Opens the page of System Settings where the person allows Captain's notifications.
#[tauri::command]
pub fn notification_settings(app: AppHandle) -> Answer<()> {
    app.opener().open_url("x-apple.systempreferences:com.apple.Notifications-Settings.extension", None::<&str>).map_err(|e| e.to_string())
}

/// Pausing lets running agents finish their turn and takes nothing new.
#[tauri::command]
pub fn pause(captain: State<Captain>, paused: bool) {
    captain.tell(Event::Pause(paused));
}

/// Try now, instead of waiting out a limit or a lost connection.
#[tauri::command]
pub fn retry(captain: State<Captain>) {
    captain.tell(Event::Retry);
}

#[tauri::command]
pub fn notify(app: AppHandle, captain: State<Captain>, kind: Kind, on: bool) -> Answer<Look> {
    {
        let mut choices = captain.choices.lock().unwrap();
        if on { choices.quiet.remove(&kind) } else { choices.quiet.insert(kind) };
    }
    keep(&captain)?;
    see(&app, &captain)
}

#[tauri::command]
pub fn at_login(app: AppHandle, captain: State<Captain>, on: bool) -> Answer<Look> {
    let launcher = app.autolaunch();
    if on { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())?;
    see(&app, &captain)
}

/// Opens a page of a connected team's website, or the website named while connecting. Never any other address.
#[tauri::command]
pub fn open(app: AppHandle, captain: State<Captain>, team: Option<String>, page: Option<String>, address: Option<String>) -> Answer<()> {
    let config = captain.home.config()?;
    let url = match (team, address) {
        (Some(team), _) => {
            let found = config.teams.iter().find(|t| t.team() == team).ok_or("That team is not connected")?;
            let page = match page.as_deref() {
                Some("needs-me") => "/needs-me",
                Some("machines") => "/machines",
                Some("channel") => "/channel",
                _ => "",
            };
            format!("{}/t/{}{page}", found.url, found.slug)
        }
        (None, Some(address)) => captain_daemon::api::check_address(&address)?,
        _ => return Err("Nothing to open".into()),
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn hide(app: AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

#[tauri::command(async)]
pub fn quit(app: AppHandle) {
    crate::quit(&app);
}
