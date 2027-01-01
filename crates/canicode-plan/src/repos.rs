use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;

use canicode_protocol::execution_plans::{RepoAccessMode, RepoScopedPath, RepositoryBinding};

use super::{
    IntersectMode, PathField, RepoPath, StateBudget, fold_case, intersect, is_windows_drive_path,
    normalize_repo_path,
};
pub use crate::grammar::ParseDiagnostic as PlanDiagnostic;
use crate::grammar::{DiagnosticSeverity, ParseDiagnosticCode, PlanThreadId};

pub struct ThreadOwnership<'a> {
    pub id: &'a str,
    pub phase_id: &'a str,
    pub owned_files: &'a [RepoScopedPath],
    pub read_only_refs: &'a [RepoScopedPath],
}

fn error(code: ParseDiagnosticCode, field: &str, message: String, fix: &str) -> PlanDiagnostic {
    PlanDiagnostic {
        code,
        severity: DiagnosticSeverity::Error,
        line: 1,
        column: 1,
        thread_id: None,
        related_ids: None,
        field: Some(field.to_owned()),
        message,
        fix: fix.to_owned(),
    }
}

// The host supplies symlink-resolved roots. The plan engine can only compare paths lexically.
fn canonical_root(raw: &str) -> Option<PathBuf> {
    let root = raw.replace('\\', "/");
    let absolute = root.starts_with('/') || (root.len() > 2 && is_windows_drive_path(&root));
    if !absolute
        || root.starts_with("//?/")
        || root.starts_with("//./")
        || root.chars().any(char::is_control)
        || root.split('/').any(|part| part == "..")
    {
        return None;
    }
    Some(PathBuf::from(fold_case(&root)))
}

fn check_bindings<'a>(
    repos: &'a [RepositoryBinding],
    diagnostics: &mut Vec<PlanDiagnostic>,
) -> HashMap<&'a str, RepoAccessMode> {
    let mut access = HashMap::with_capacity(repos.len());
    let mut roots: Vec<(&str, PathBuf)> = Vec::new();
    for repo in repos {
        let id = repo.repo_id.as_str();
        if id.trim().is_empty() || id.chars().any(char::is_control) {
            diagnostics.push(error(
                ParseDiagnosticCode::Ownership,
                "repositories",
                format!("Invalid repository ID: {id:?}."),
                "Provide a non-empty repository ID without control characters.",
            ));
        } else if access.insert(id, repo.access).is_some() {
            diagnostics.push(error(
                ParseDiagnosticCode::DuplicateId,
                "repositories",
                format!("Duplicate repository ID: {id}."),
                "Declare each repository ID once.",
            ));
        }
        let Some(root) = canonical_root(&repo.workspace_root) else {
            diagnostics.push(error(
                ParseDiagnosticCode::Ownership,
                "repositories",
                format!("Invalid workspace root for {id}."),
                "Provide a canonical absolute workspace root without parent traversal.",
            ));
            continue;
        };
        for (other_id, other) in &roots {
            if root.starts_with(other) || other.starts_with(&root) {
                diagnostics.push(error(
                    ParseDiagnosticCode::Ownership,
                    "repositories",
                    format!("Workspace roots for {id} and {other_id} overlap."),
                    "Bind repositories to distinct, non-nested roots.",
                ));
            }
        }
        roots.push((id, root));
    }
    access
}

pub fn validate_repo_bindings(repos: &[RepositoryBinding]) -> Vec<PlanDiagnostic> {
    let mut diagnostics = Vec::new();
    check_bindings(repos, &mut diagnostics);
    diagnostics
}

/// Pass either transitive map (`ancestors` or `descendants`) from the solved DAG.
pub fn validate_multi_repo_ownership(
    repos: &[RepositoryBinding],
    threads: &[ThreadOwnership<'_>],
    reachability: &BTreeMap<PlanThreadId, BTreeSet<PlanThreadId>>,
) -> Vec<PlanDiagnostic> {
    let mut diagnostics = Vec::new();
    let access = check_bindings(repos, &mut diagnostics);
    if !diagnostics.is_empty() {
        return diagnostics;
    }
    let reaches = |a: &str, b: &str| reachability.get(a).is_some_and(|ids| ids.contains(b));
    let mut writers: HashMap<(&str, &str), Vec<(&str, RepoPath)>> = HashMap::new();
    let mut budget = StateBudget::default();
    let mut exhausted = false;

    for thread in threads {
        for (field, paths) in [
            (PathField::OwnedFiles, thread.owned_files),
            (PathField::ReadOnlyRefs, thread.read_only_refs),
        ] {
            let mut report = |code, message, fix: &str, related: Option<&str>| {
                diagnostics.push(PlanDiagnostic {
                    thread_id: Some(thread.id.to_owned()),
                    related_ids: related.map(|id| vec![id.to_owned()]),
                    ..error(code, field.as_str(), message, fix)
                });
            };
            for scoped in paths {
                let repo = scoped.repo_id.as_str();
                let resolved = match access.get(repo) {
                    None => Err(format!("Undeclared repository: {repo}.")),
                    Some(RepoAccessMode::ReadOnly) if field == PathField::OwnedFiles => {
                        Err(format!("Repository {repo} is read-only."))
                    }
                    Some(_) => normalize_repo_path(&scoped.path),
                };
                let path = match resolved {
                    Ok(path) => path,
                    Err(reason) => {
                        report(
                            ParseDiagnosticCode::Ownership,
                            format!("{repo}:{}: {reason}", scoped.path),
                            "Use a repository-relative path and declare writes only in writable repositories.",
                            None,
                        );
                        continue;
                    }
                };
                if field == PathField::ReadOnlyRefs {
                    continue;
                }
                let peers = writers.entry((thread.phase_id, repo)).or_default();
                for (id, other) in peers.iter() {
                    if *id == thread.id || reaches(id, thread.id) || reaches(thread.id, id) {
                        continue;
                    }
                    if exhausted && (path.is_glob || other.is_glob) {
                        continue;
                    }
                    let result = intersect(&path, other, &mut budget, IntersectMode::Write);
                    if result.budget_exceeded {
                        exhausted = true;
                        report(
                            ParseDiagnosticCode::Glob,
                            format!("Glob intersection limit exceeded in {repo}."),
                            "Replace patterns with concrete files.",
                            Some(id),
                        );
                    } else if result.overlaps {
                        report(
                            ParseDiagnosticCode::Conflict,
                            format!(
                                "{}: {repo}:{} conflicts with {id} ({repo}:{}).",
                                thread.id, path.display, other.display
                            ),
                            "Assign distinct files or order the writers by dependency.",
                            Some(id),
                        );
                    }
                }
                peers.push((thread.id, path));
            }
        }
    }
    diagnostics
}
