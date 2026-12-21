//! Folder/project organization for accounts and saved side chats.
//!
//! A folder groups accounts in the sidebar (Discord-style); deleting
//! it never deletes the accounts — they return to the ungrouped
//! list. A project holds saved side chats: {title, muse.ai link,
//! linked account}. Opening a saved chat wakes its account and
//! navigates that account's own webview — never the system browser,
//! and the fail-closed route still decides whether anything loads.
//!
//! All rules live here as pure state operations so they are unit
//! tested without Tauri. The same validation runs on load, on
//! backup import, and on the undo-restore command (the frontend
//! keeps the previous organize state and sends it back for Undo;
//! that payload is untrusted input like any other).

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MAX_FOLDERS: usize = 100;
pub const MAX_PROJECTS: usize = 100;
pub const MAX_CHATS_PER_PROJECT: usize = 500;
pub const MAX_NAME_CHARS: usize = 80;
pub const MAX_TITLE_CHARS: usize = 120;
pub const MAX_URL_CHARS: usize = 2048;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountFolder {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub collapsed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedChat {
    pub id: String,
    pub title: String,
    /// https://muse.ai/... only (validated on every entry path).
    pub url: String,
    /// Linked account id. Empty means the account is gone (deleted
    /// or missing from a backup): the chat stays so the user can
    /// fix the link to another account or delete it — it is never
    /// silently dropped and never opened in a wrong account.
    #[serde(default)]
    pub account_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub chats: Vec<SavedChat>,
}

/// Clean a folder/project name: trimmed, control-free, capped.
/// Empty after cleaning is an error the UI can show, not a silent
/// default name the user never chose.
pub fn clean_name(raw: &str) -> Result<String, String> {
    let name: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_NAME_CHARS)
        .collect();
    if name.is_empty() {
        return Err("Write a name first.".to_string());
    }
    Ok(name)
}

pub fn clean_title(raw: &str) -> Result<String, String> {
    let title: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_TITLE_CHARS)
        .collect();
    if title.is_empty() {
        return Err("Write a title for this side chat first.".to_string());
    }
    Ok(title)
}

/// The one URL rule for saved chats: https on muse.ai itself.
/// Subdomains, credentials, non-default ports, and look-alike hosts
/// (muse.ai.evil.example) are all rejected — a saved chat must
/// never become a way to load a foreign page inside an account.
pub fn validate_muse_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_URL_CHARS {
        return Err("Paste a muse.ai link first.".to_string());
    }
    let url = url::Url::parse(raw)
        .map_err(|_| "That link does not look like a muse.ai link.".to_string())?;
    let host_ok = url
        .host_str()
        .map(|h| h.eq_ignore_ascii_case("muse.ai"))
        .unwrap_or(false);
    if url.scheme() != "https"
        || !host_ok
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|p| p != 443)
    {
        return Err("Only https://muse.ai links can be saved as side chats.".to_string());
    }
    Ok(url.to_string())
}

fn valid_id(id: &str) -> bool {
    crate::store::safe_id_component(id) == id && !id.is_empty()
}

/// Repair organize data loaded from disk: drop duplicate/invalid
/// ids, cap counts, clean names, drop chats whose link is not a
/// muse.ai link, clear folder/chat references to missing accounts
/// (the chat itself stays, marked account-gone). Never panics on
/// hand-edited state.
pub fn sanitize(
    folders: &mut Vec<AccountFolder>,
    projects: &mut Vec<Project>,
    account_ids: &HashSet<String>,
    account_folders: &mut [(String, Option<String>)],
) {
    let mut seen: HashSet<String> = HashSet::new();
    folders.retain_mut(|folder| {
        if !valid_id(&folder.id) || !seen.insert(folder.id.clone()) {
            return false;
        }
        match clean_name(&folder.name) {
            Ok(name) => {
                folder.name = name;
                true
            }
            Err(_) => false,
        }
    });
    folders.truncate(MAX_FOLDERS);
    let folder_ids: HashSet<&str> = folders.iter().map(|f| f.id.as_str()).collect();
    for (_, folder_id) in account_folders.iter_mut() {
        if let Some(id) = folder_id {
            if !folder_ids.contains(id.as_str()) {
                *folder_id = None;
            }
        }
    }

    let mut seen_projects: HashSet<String> = HashSet::new();
    let mut seen_chats: HashSet<String> = HashSet::new();
    projects.retain_mut(|project| {
        if !valid_id(&project.id) || !seen_projects.insert(project.id.clone()) {
            return false;
        }
        match clean_name(&project.name) {
            Ok(name) => project.name = name,
            Err(_) => return false,
        }
        project.chats.retain_mut(|chat| {
            if !valid_id(&chat.id) || !seen_chats.insert(chat.id.clone()) {
                return false;
            }
            match (clean_title(&chat.title), validate_muse_url(&chat.url)) {
                (Ok(title), Ok(url)) => {
                    chat.title = title;
                    chat.url = url;
                }
                _ => return false,
            }
            if !account_ids.contains(&chat.account_id) {
                chat.account_id = String::new();
            }
            true
        });
        project.chats.truncate(MAX_CHATS_PER_PROJECT);
        true
    });
    projects.truncate(MAX_PROJECTS);
}

/// Strict validation for backup import / undo-restore: structural
/// damage rejects the whole payload instead of silently dropping
/// pieces of the user's organization. Soft references (folder or
/// chat pointing at a missing account) are repaired by `sanitize`
/// afterwards, exactly like the load path.
pub fn validate_strict(folders: &[AccountFolder], projects: &[Project]) -> Result<(), String> {
    if folders.len() > MAX_FOLDERS || projects.len() > MAX_PROJECTS {
        return Err(
            "That data contains an implausible number of folders or projects. Nothing was changed."
                .to_string(),
        );
    }
    let mut ids: HashSet<&str> = HashSet::new();
    for folder in folders {
        if !valid_id(&folder.id) || !ids.insert(folder.id.as_str()) {
            return Err(
                "That data contains a duplicate or invalid folder. Nothing was changed."
                    .to_string(),
            );
        }
        clean_name(&folder.name).map_err(|_| {
            "That data contains a folder without a name. Nothing was changed.".to_string()
        })?;
    }
    for project in projects {
        if !valid_id(&project.id) || !ids.insert(project.id.as_str()) {
            return Err(
                "That data contains a duplicate or invalid project. Nothing was changed."
                    .to_string(),
            );
        }
        clean_name(&project.name).map_err(|_| {
            "That data contains a project without a name. Nothing was changed.".to_string()
        })?;
        if project.chats.len() > MAX_CHATS_PER_PROJECT {
            return Err(
                "That data contains an implausible number of saved chats. Nothing was changed."
                    .to_string(),
            );
        }
        for chat in &project.chats {
            if !valid_id(&chat.id) || !ids.insert(chat.id.as_str()) {
                return Err(
                    "That data contains a duplicate or invalid saved chat. Nothing was changed."
                        .to_string(),
                );
            }
            clean_title(&chat.title).map_err(|_| {
                "That data contains a saved chat without a title. Nothing was changed.".to_string()
            })?;
            validate_muse_url(&chat.url).map_err(|_| {
                "That data contains a saved chat that is not a muse.ai link. Nothing was changed."
                    .to_string()
            })?;
        }
    }
    Ok(())
}

/// Move the item at `from` to `to` (clamped). Used for folder,
/// project, and chat ordering; out-of-range is a no-op error the
/// caller surfaces instead of corrupting the order.
pub fn reorder<T>(items: &mut Vec<T>, from: usize, to: usize) -> Result<(), String> {
    if from >= items.len() {
        return Err("That item no longer exists.".to_string());
    }
    let to = to.min(items.len() - 1);
    if from != to {
        let item = items.remove(from);
        items.insert(to, item);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(id: &str, name: &str) -> AccountFolder {
        AccountFolder {
            id: id.into(),
            name: name.into(),
            collapsed: false,
        }
    }

    fn chat(id: &str, url: &str, account: &str) -> SavedChat {
        SavedChat {
            id: id.into(),
            title: "Chat".into(),
            url: url.into(),
            account_id: account.into(),
        }
    }

    #[test]
    fn muse_url_rule_is_strict() {
        assert!(validate_muse_url("https://muse.ai/chat/abc").is_ok());
        assert!(validate_muse_url(" https://muse.ai/ ").is_ok());
        for bad in [
            "http://muse.ai/chat/abc",
            "https://www.muse.ai/chat/abc",
            "https://api.muse.ai/chat/abc",
            "https://muse.ai.evil.example/chat",
            "https://evil.example/?next=muse.ai",
            "https://user:pass@muse.ai/chat",
            "https://muse.ai:8443/chat",
            "javascript:alert(1)",
            "muse.ai/chat/abc",
            "",
        ] {
            assert!(validate_muse_url(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn sanitize_repairs_references_and_drops_damage() {
        let mut folders = vec![
            folder("f1", "  Work  "),
            folder("f1", "Dupe"),
            folder("../evil", "Traversal"),
            folder("f2", "   "),
        ];
        let mut projects = vec![Project {
            id: "p1".into(),
            name: "Launch".into(),
            collapsed: true,
            chats: vec![
                chat("c1", "https://muse.ai/chat/1", "a1"),
                chat("c2", "https://evil.example/chat", "a1"),
                chat("c3", "https://muse.ai/chat/3", "gone"),
                chat("c1", "https://muse.ai/chat/dupe", "a1"),
            ],
        }];
        let accounts: HashSet<String> = ["a1".to_string()].into_iter().collect();
        let mut membership = vec![
            ("a1".to_string(), Some("f1".to_string())),
            ("a2".to_string(), Some("missing".to_string())),
        ];
        sanitize(&mut folders, &mut projects, &accounts, &mut membership);
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].name, "Work");
        assert_eq!(membership[0].1.as_deref(), Some("f1"));
        assert_eq!(membership[1].1, None);
        let chats = &projects[0].chats;
        assert_eq!(chats.len(), 2);
        assert_eq!(chats[0].account_id, "a1");
        // Missing account: chat kept, reference cleared.
        assert_eq!(chats[1].id, "c3");
        assert_eq!(chats[1].account_id, "");
    }

    #[test]
    fn strict_validation_rejects_crafted_payloads() {
        let good = vec![Project {
            id: "p1".into(),
            name: "Launch".into(),
            collapsed: false,
            chats: vec![chat("c1", "https://muse.ai/chat/1", "a1")],
        }];
        assert!(validate_strict(&[folder("f1", "Work")], &good).is_ok());
        // Folder/project/chat share one id namespace.
        assert!(validate_strict(&[folder("p1", "Work")], &good).is_err());
        let mut bad = good.clone();
        bad[0].chats[0].url = "https://evil.example/".into();
        assert!(validate_strict(&[], &bad).is_err());
        let mut bad = good;
        bad[0]
            .chats
            .push(chat("c1", "https://muse.ai/chat/2", "a1"));
        assert!(validate_strict(&[], &bad).is_err());
    }

    #[test]
    fn reorder_clamps_and_errors() {
        let mut items = vec!["a", "b", "c"];
        reorder(&mut items, 0, 2).unwrap();
        assert_eq!(items, ["b", "c", "a"]);
        reorder(&mut items, 2, 99).unwrap();
        assert_eq!(items, ["b", "c", "a"]);
        assert!(reorder(&mut items, 9, 0).is_err());
    }

    #[test]
    fn names_are_cleaned_and_capped() {
        assert_eq!(clean_name("  Work\t").unwrap(), "Work");
        assert!(clean_name("   ").is_err());
        assert_eq!(clean_name(&"x".repeat(200)).unwrap().chars().count(), 80);
        assert!(clean_title("").is_err());
    }
}
