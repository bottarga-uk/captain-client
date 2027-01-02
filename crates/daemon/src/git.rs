//! Gives each run its own copy of the repo, beside the person's own files and without touching them.

use crate::Result;
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(folder: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(args)
        // Fail instead of waiting for a password nobody can type.
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("git did not start: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(format!("git {} failed: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim()))
    }
}

/// `owner/name` from any of the usual forms of a GitHub address.
pub fn github_name(remote: &str) -> Option<String> {
    let rest = remote.trim().trim_end_matches('/').trim_end_matches(".git");
    let (_, path) = rest.rsplit_once("github.com")?;
    let path = path.trim_start_matches([':', '/']);
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    match (parts.next(), parts.next(), parts.next()) {
        (Some(owner), Some(name), None) => Some(format!("{owner}/{name}")),
        _ => None,
    }
}

/// The top folder of the repo at this path, and its GitHub name if `origin` is on GitHub.
pub fn inspect(path: &Path) -> Result<(PathBuf, Option<String>)> {
    let top = git(path, &["rev-parse", "--show-toplevel"])?;
    let name = git(path, &["remote", "get-url", "origin"]).ok().and_then(|r| github_name(&r));
    Ok((PathBuf::from(top), name))
}

/// The branch on GitHub for an issue. Every run of the issue continues the same one.
pub fn remote_branch(issue: &str) -> String {
    format!("captain/{issue}")
}

/// Makes a fresh copy that starts from earlier work on the issue if there is any, else from the default branch.
/// Says whether there was earlier work. With `hooks`, pushes from the copy are checked by Captain's hook.
pub fn prepare(repo: &Path, folder: &Path, local_branch: &str, issue: &str, default_branch: &str, hooks: Option<&Path>) -> Result<bool> {
    let earlier = remote_branch(issue);
    let fetch = |branch: &str| git(repo, &["fetch", "--quiet", "origin", &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")]);
    let found = !git(repo, &["ls-remote", "--heads", "origin", &format!("refs/heads/{earlier}")])?.is_empty();
    let start = if found { earlier.as_str() } else { default_branch };
    fetch(start)?;
    if found {
        fetch(default_branch)?;
    }
    std::fs::create_dir_all(folder.parent().unwrap_or(folder)).map_err(|e| e.to_string())?;
    git(repo, &["worktree", "add", "--quiet", "--no-track", "-b", local_branch, folder.to_str().ok_or("The folder name is not plain text")?, &format!("refs/remotes/origin/{start}")])?;
    if let Some(hooks) = hooks {
        crate::hooks::protect(folder, hooks, default_branch)?;
    }
    Ok(found)
}

/// Makes the copy of a run again after it was removed, at the same place, so that its conversation can go on there.
/// It starts from the run's own branch if the repo still has it, which keeps commits that were never pushed.
/// Says what it started from. The hook was a setting of the copy that is gone, so with `hooks` it is set again.
pub fn restore(repo: &Path, folder: &Path, local_branch: &str, issue: &str, default_branch: Option<&str>, hooks: Option<&Path>) -> Result<&'static str> {
    let _ = git(repo, &["worktree", "prune"]);
    if git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{local_branch}")]).is_err() {
        let earlier = prepare(repo, folder, local_branch, issue, default_branch.ok_or("Its repo is no longer linked to the team")?, hooks)?;
        return Ok(if earlier { "the work you pushed" } else { "the default branch, because nothing was pushed" });
    }
    std::fs::create_dir_all(folder.parent().unwrap_or(folder)).map_err(|e| e.to_string())?;
    git(repo, &["worktree", "add", "--quiet", folder.to_str().ok_or("The folder name is not plain text")?, local_branch])?;
    if let Some(hooks) = hooks {
        // Without the name of the default branch, the hook still refuses force pushes and deletes.
        crate::hooks::protect(folder, hooks, default_branch.unwrap_or_default())?;
    }
    Ok("your last commit")
}

/// Gets the newest version of one branch from GitHub.
pub fn refresh(repo: &Path, branch: &str) -> Result<()> {
    git(repo, &["fetch", "--quiet", "origin", &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")]).map(|_| ())
}

/// A file at the top of the repo as it is on a branch on GitHub, as last fetched. Nothing, when the branch has no such file.
pub fn file_on(repo: &Path, branch: &str, file: &str) -> Result<Option<String>> {
    let at = format!("refs/remotes/origin/{branch}");
    if git(repo, &["ls-tree", "--full-tree", "--name-only", &at, "--", file])?.is_empty() {
        return Ok(None);
    }
    git(repo, &["show", &format!("{at}:{file}")]).map(Some)
}

/// Why the files in a copy are not what is on the issue's branch on GitHub. Nothing, when they are the same.
/// An issue that needed no change has no branch, and then the copy must hold nothing but the default branch.
pub fn not_handed_in(repo: &Path, folder: &Path, issue: &str, default_branch: &str) -> Result<Option<String>> {
    let changed = git(folder, &["status", "--porcelain"])?;
    if !changed.is_empty() {
        let files: Vec<&str> = changed.lines().take(20).collect();
        return Ok(Some(format!("These files are not committed:\n{}", files.join("\n"))));
    }
    let branch = remote_branch(issue);
    let head = git(folder, &["rev-parse", "HEAD"])?;
    // GitHub is asked, because a repo that Captain fetched itself does not note what a push sent.
    let there = git(repo, &["ls-remote", "origin", &format!("refs/heads/{branch}")])?;
    Ok(match there.split_whitespace().next() {
        Some(pushed) if pushed == head => None,
        Some(pushed) => Some(format!("Your last commit is {head}, but {branch} on GitHub is at {pushed}.")),
        None if git(folder, &["merge-base", "--is-ancestor", "HEAD", &format!("refs/remotes/origin/{default_branch}")]).is_ok() => None,
        None => Some(format!("Your commits are not on GitHub: there is no branch {branch}.")),
    })
}

/// A copy of the repo at one commit of a pull request, for a reviewer to read. Nothing is committed in it.
pub fn review_copy(repo: &Path, folder: &Path, branch: &str, head: &str, default_branch: &str, hooks: Option<&Path>) -> Result<()> {
    // Both come from Captain and end up in a command, so they must look like what they are.
    if head.len() < 7 || !head.chars().all(|c| c.is_ascii_hexdigit()) || branch.starts_with('-') || branch.contains([' ', ':', '\\']) {
        return Err("The pull request's branch or commit has an unusual name".into());
    }
    git(repo, &["fetch", "--quiet", "origin", &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")])?;
    std::fs::create_dir_all(folder.parent().unwrap_or(folder)).map_err(|e| e.to_string())?;
    git(repo, &["worktree", "add", "--quiet", "--detach", folder.to_str().ok_or("The folder name is not plain text")?, head])?;
    hooks.map_or(Ok(()), |hooks| crate::hooks::protect(folder, hooks, default_branch))
}

/// A copy of the repo at the tip of its default branch, for a run that answers a question about the code. Nothing is committed in it.
pub fn read_copy(repo: &Path, folder: &Path, branch: &str, hooks: Option<&Path>) -> Result<()> {
    // The name comes from Captain and ends up in a command, so it must look like a branch.
    if branch.is_empty() || branch.starts_with('-') || branch.contains([' ', ':', '\\', '~', '^']) {
        return Err("The default branch has an unusual name".into());
    }
    git(repo, &["fetch", "--quiet", "origin", &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")])?;
    std::fs::create_dir_all(folder.parent().unwrap_or(folder)).map_err(|e| e.to_string())?;
    git(repo, &["worktree", "add", "--quiet", "--detach", folder.to_str().ok_or("The folder name is not plain text")?, &format!("refs/remotes/origin/{branch}")])?;
    hooks.map_or(Ok(()), |hooks| crate::hooks::protect(folder, hooks, branch))
}

/// Removes a reviewer's copy. It holds no work of anyone's, so whatever a review left in it goes too.
pub fn remove_review_copy(repo: &Path, folder: &Path) {
    let _ = git(repo, &["worktree", "remove", "--force", folder.to_str().unwrap_or_default()]);
    let _ = git(repo, &["worktree", "prune"]);
}

/// Removes the copy, but only if everything in it is also on GitHub. Says whether it was removed.
pub fn clean_up(repo: &Path, folder: &Path, local_branch: &str, issue: &str) -> Result<bool> {
    if !folder.exists() {
        let _ = git(repo, &["worktree", "prune"]);
        return Ok(true);
    }
    // A repo that Captain fetched itself does not note what a push sent, so GitHub is asked what it has of the issue.
    // If it cannot be reached or the branch is gone, what the repo knows already decides.
    let branch = remote_branch(issue);
    let _ = git(repo, &["fetch", "--quiet", "origin", &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")]);
    let changed = !git(folder, &["status", "--porcelain"])?.is_empty();
    let pushed = !git(folder, &["branch", "--remotes", "--contains", "HEAD"])?.is_empty();
    if changed || !pushed {
        return Ok(false);
    }
    // Without --force, git itself refuses if something is left after all.
    git(repo, &["worktree", "remove", folder.to_str().unwrap_or_default()])?;
    let _ = git(repo, &["branch", "--quiet", "-D", local_branch]);
    Ok(true)
}

#[cfg(test)]
mod tests {
    #[test]
    fn github_names() {
        for remote in ["git@github.com:acme/web.git", "https://github.com/acme/web", "ssh://git@github.com/acme/web.git/", "https://x@github.com/acme/web.git"] {
            assert_eq!(super::github_name(remote).as_deref(), Some("acme/web"), "{remote}");
        }
        assert_eq!(super::github_name("https://gitlab.com/acme/web"), None);
        assert_eq!(super::github_name("/srv/web.git"), None);
    }
}
