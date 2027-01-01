use regex::Regex;
use serde::{Deserialize, Serialize};

pub const MARKER: &str = "<!-- test-delta -->";
pub const NET_CASES_TO_REPORT: i64 = 8;
pub const NET_LINES_TO_REPORT: i64 = 150;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestKinds {
    pub browser: i64,
    pub server: i64,
    pub unit: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestDelta {
    pub kinds: TestKinds,
    pub net: i64,
    pub net_lines: i64,
    pub new_test_files: Vec<String>,
    pub new_browser_files: Vec<String>,
}

fn is_browser_test(path: &str) -> bool {
    path.contains(".browser.test.")
}

fn is_js_test_file(path: &str) -> bool {
    Regex::new(r"\.(?:test|spec)\.[cm]?[jt]sx?$")
        .unwrap()
        .is_match(path)
}

fn is_rust_test_file(path: &str) -> bool {
    path.ends_with(".rs") && (path.contains("/tests/") || path.starts_with("tests/"))
}

fn is_test_file(path: &str) -> bool {
    is_js_test_file(path) || is_rust_test_file(path)
}

fn is_test_case_line(path: &str, content: &str) -> bool {
    if is_rust_test_file(path) {
        Regex::new(r"^\s*#\[(?:tokio::)?test(?:\s*\([^\)]*\))?\]")
            .unwrap()
            .is_match(content)
    } else {
        // `<` admits type arguments, as in `it.each<Row>(...)`, which may span lines.
        Regex::new(r"^\s*(?:it|test)(?:\.\w+)*\s*[(<]")
            .unwrap()
            .is_match(content)
    }
}

fn kind_of(path: &str) -> &'static str {
    if is_browser_test(path) {
        "browser"
    } else if path.starts_with("apps/server/")
        || path.starts_with("crates/canicode-server/")
        || path.contains(".integration.")
    {
        "server"
    } else {
        "unit"
    }
}

struct PendingFile {
    target: String,
    is_new_test: bool,
    is_new_browser: bool,
}

/// Counts test cases added and removed from the output of `git diff -U0 base...head`.
pub fn count_test_delta(diff: &str) -> TestDelta {
    let diff_header_re = Regex::new(r"^diff --git a/\S+ b/").unwrap();
    let mut kinds = TestKinds::default();
    let mut new_test_files = Vec::new();
    let mut new_browser_files = Vec::new();
    let mut net_lines: i64 = 0;
    let mut current_path: Option<String> = None;
    let mut file: Option<PendingFile> = None;

    let flush = |file: &mut Option<PendingFile>,
                 new_test_files: &mut Vec<String>,
                 new_browser_files: &mut Vec<String>| {
        if let Some(f) = file.take() {
            if f.is_new_test && is_test_file(&f.target) {
                new_test_files.push(f.target.clone());
            }
            if f.is_new_browser && is_browser_test(&f.target) {
                new_browser_files.push(f.target);
            }
        }
    };

    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            flush(&mut file, &mut new_test_files, &mut new_browser_files);
            current_path = None;
            let target = diff_header_re.replace(line, "").into_owned();
            file = Some(PendingFile {
                target,
                is_new_test: false,
                is_new_browser: false,
            });
            continue;
        }
        if line.starts_with("new file mode") {
            if let Some(f) = file.as_mut() {
                f.is_new_test = true;
                f.is_new_browser = true;
            }
            continue;
        }
        if let Some(source) = line.strip_prefix("rename from ") {
            if let Some(f) = file.as_mut() {
                f.is_new_test = !is_test_file(source);
                f.is_new_browser = !is_browser_test(source);
            }
            continue;
        }
        if let Some(raw_source) = line.strip_prefix("--- ") {
            let source = raw_source.strip_prefix("a/").unwrap_or(raw_source);
            current_path = if is_test_file(source) {
                Some(source.to_string())
            } else {
                None
            };
            continue;
        }
        if let Some(raw_target) = line.strip_prefix("+++ ") {
            let target = raw_target.strip_prefix("b/").unwrap_or(raw_target);
            // A deleted file's target is /dev/null; keep its old path to count removed cases.
            if target != "/dev/null" {
                current_path = if is_test_file(target) {
                    Some(target.to_string())
                } else {
                    None
                };
            }
            continue;
        }
        let Some(ref active_path) = current_path else {
            continue;
        };
        let (sign, rest) = if let Some(rest) = line.strip_prefix('+') {
            (1_i64, rest)
        } else if let Some(rest) = line.strip_prefix('-') {
            (-1_i64, rest)
        } else {
            continue;
        };
        net_lines += sign;
        if is_test_case_line(active_path, rest) {
            match kind_of(active_path) {
                "browser" => kinds.browser += sign,
                "server" => kinds.server += sign,
                _ => kinds.unit += sign,
            }
        }
    }
    flush(&mut file, &mut new_test_files, &mut new_browser_files);

    let net = kinds.browser + kinds.server + kinds.unit;
    TestDelta {
        kinds,
        net,
        net_lines,
        new_test_files,
        new_browser_files,
    }
}

fn signed(n: i64) -> String {
    if n > 0 {
        format!("+{n}")
    } else {
        n.to_string()
    }
}

/// Returns the comment body, or `None` when the change does not grow the suite enough to mention.
pub fn render(delta: &TestDelta) -> Option<String> {
    if delta.net < NET_CASES_TO_REPORT
        && delta.net_lines < NET_LINES_TO_REPORT
        && delta.new_test_files.is_empty()
        && delta.new_browser_files.is_empty()
    {
        return None;
    }

    let mut lines = vec![
        MARKER.to_string(),
        format!(
            "This PR changes the test suite by **{} test cases** (browser {}, unit {}, server {}; {} test lines).",
            signed(delta.net),
            signed(delta.kinds.browser),
            signed(delta.kinds.unit),
            signed(delta.kinds.server),
            signed(delta.net_lines),
        ),
    ];

    if !delta.new_browser_files.is_empty() {
        let joined = delta
            .new_browser_files
            .iter()
            .map(|f| format!("`{f}`"))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(String::new());
        lines.push(format!("New browser test files: {joined}."));
        lines.push(
            "Each browser test file costs CI seconds of module loading before its first test runs; a unit test costs milliseconds."
                .to_string(),
        );
    }

    let other_new_test_files: Vec<&String> = delta
        .new_test_files
        .iter()
        .filter(|file| !delta.new_browser_files.contains(file))
        .collect();
    if !other_new_test_files.is_empty() {
        let joined = other_new_test_files
            .iter()
            .map(|f| format!("`{f}`"))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(String::new());
        lines.push(format!("New test files: {joined}."));
        lines.push(
            "Extend an existing test file before adding a standalone file for a single fix."
                .to_string(),
        );
    }

    lines.push(String::new());
    lines.push(
        "Proof of a fix is not automatically a permanent CI test—keep new tests only when they clear the keep bar in [Testing](docs/internals/15_testing.md)."
            .to_string(),
    );
    Some(lines.join("\n"))
}
