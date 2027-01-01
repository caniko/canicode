use std::fs;
use std::os::unix::fs::PermissionsExt;

use tempfile::TempDir;

use canicode_tools::cli_archive::{
    ArchiveArch, ArchivePlatform, build_cli_archive, cli_archive_filename, smoke_cli_archive,
};
use canicode_tools::test_delta::{MARKER, count_test_delta, render};

#[test]
fn test_delta_counts_js_and_rust_test_cases_and_renders_threshold() {
    let diff = "\
diff --git a/apps/web/src/new.browser.test.ts b/apps/web/src/new.browser.test.ts
new file mode 100644
--- /dev/null
+++ b/apps/web/src/new.browser.test.ts
@@ -0,0 +1,4 @@
+it('renders', () => {});
+it.each<Row>(rows)('row', () => {});
diff --git a/apps/server/src/foo.test.ts b/apps/server/src/foo.test.ts
--- a/apps/server/src/foo.test.ts
+++ b/apps/server/src/foo.test.ts
@@ -1 +1,2 @@
-test('old', () => {});
+test('new 1', () => {});
+test('new 2', () => {});
diff --git a/crates/canicode-tools/tests/extra.rs b/crates/canicode-tools/tests/extra.rs
new file mode 100644
--- /dev/null
+++ b/crates/canicode-tools/tests/extra.rs
@@ -0,0 +1,2 @@
+#[test]
+fn works() {}
";

    let delta = count_test_delta(diff);
    assert_eq!(delta.kinds.browser, 2);
    assert_eq!(delta.kinds.server, 1);
    assert_eq!(delta.kinds.unit, 1);
    assert_eq!(delta.net, 4);
    assert_eq!(
        delta.new_browser_files,
        vec!["apps/web/src/new.browser.test.ts"]
    );
    assert_eq!(
        delta.new_test_files,
        vec![
            "apps/web/src/new.browser.test.ts",
            "crates/canicode-tools/tests/extra.rs"
        ]
    );

    let comment = render(&delta).expect("new files trigger comment");
    assert!(comment.starts_with(MARKER));
    assert!(comment.contains("+4 test cases"));
    assert!(comment.contains("New browser test files: `apps/web/src/new.browser.test.ts`."));
    assert!(comment.contains("New test files: `crates/canicode-tools/tests/extra.rs`."));

    let tiny = count_test_delta(
        "diff --git a/apps/web/src/a.test.ts b/apps/web/src/a.test.ts\n--- a/apps/web/src/a.test.ts\n+++ b/apps/web/src/a.test.ts\n+it('one', () => {});\n",
    );
    assert!(render(&tiny).is_none());
}

#[test]
fn cli_archive_supports_linux_and_mac_only_and_smokes_tar_gz() {
    assert_eq!(
        cli_archive_filename("1.2.3", ArchivePlatform::Linux, ArchiveArch::X64),
        "canicode-1.2.3-linux-x64.tar.gz"
    );
    assert_eq!(
        cli_archive_filename("1.2.3", ArchivePlatform::Mac, ArchiveArch::Arm64),
        "canicode-1.2.3-darwin-arm64.tar.gz"
    );

    for rejected in ["win", "win32", "windows"] {
        assert!(
            ArchivePlatform::parse(rejected).is_err(),
            "{rejected} must be rejected"
        );
    }

    let tmp = TempDir::new().unwrap();
    let fake_bin = tmp.path().join("canicode");
    fs::write(&fake_bin, "#!/bin/sh\necho \"canicode 1.2.3 $*\"\n").unwrap();
    fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();

    let license = tmp.path().join("LICENSE");
    fs::write(&license, "MIT\n").unwrap();

    let out_dir = tmp.path().join("dist");
    let error = build_cli_archive(
        "1.2.3",
        ArchivePlatform::Mac,
        ArchiveArch::X64,
        &fake_bin,
        "canicode",
        &[],
        &out_dir,
    )
    .unwrap_err();
    assert!(error.to_string().contains("Apple Silicon"));
    assert!(!out_dir.exists());
    let artifact = build_cli_archive(
        "1.2.3",
        ArchivePlatform::Linux,
        ArchiveArch::X64,
        &fake_bin,
        "canicode",
        &[license],
        &out_dir,
    )
    .unwrap();
    assert!(artifact.archive_path.is_file());
    assert!(artifact.checksum_path.is_file());
    let checksum = fs::read_to_string(&artifact.checksum_path).unwrap();
    assert!(checksum.starts_with(&artifact.sha256));
    assert!(checksum.contains("canicode-1.2.3-linux-x64.tar.gz"));

    let smoke = smoke_cli_archive(
        &artifact.archive_path,
        "canicode",
        &["--version".to_string()],
        Some("canicode 1.2.3 --version"),
    )
    .unwrap();
    assert!(smoke.stdout.contains("canicode 1.2.3 --version"));

    let fake_zip = tmp.path().join("bad.zip");
    fs::write(&fake_zip, b"PK").unwrap();
    assert!(smoke_cli_archive(&fake_zip, "canicode", &[], None).is_err());
}
