use super::{TestResult, profile, receipt};
use super::super::driver_contract::AssertionReceipt;
use canicode_native::{
    policy::wire_guard::{History, Profile},
    provider::acp::{evidence::{Check, Evidence, Outcome}, output::Hints},
};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};

fn message(text: &str) -> Value {
    json!({"output":[{"type":"message","content":[{"type":"output_text","text":text}]}]})
}

pub fn worker(scenario: &str, mut body: Value) -> TestResult<AssertionReceipt> {
    let mut settings = profile();
    settings["worker"] = json!({"role":"leaf","taskId":"child","workItemId":"step","revision":"v2"});
    let p: Profile = serde_json::from_value(settings.clone())?;
    let mut result = json!({"schema_version":"1.1","task_id":"child","work_item_id":"step","status":"completed",
        "revision_id":"v2","summary":"Verified changes.","changed_paths":["a"],"artifact_refs":["full-deliverable"],
        "evidence_refs":["build-receipt"],"checks":[],"blockers":[]});
    let check = |v: &Value| p.inspect_output(&mut Hints::default(), &message(&v.to_string()));
    let observed = match scenario {
        "h4_01" => {
            let mut denied = Vec::new();
            for role in ["leaf", "reviewer"] {
                settings["worker"]["role"] = json!(role);
                let p: Profile = serde_json::from_value(settings.clone())?;
                for name in ["task", "delegate_task", "mcp__host__thread_launch", "spawn_agent"] {
                    body["tools"] = json!([{"type":"function","name":name}]);
                    denied.push(History::default().compile(&p, body.clone(), None).err());
                }
            }
            return Ok(receipt(denied.iter().all(|v| *v == Some("TOOL_DENIED")), format!("gateway: {denied:?}")));
        }
        "h4_02" => {
            result["summary"] = json!("word ".repeat(301));
            let long = check(&result);
            result["summary"] = json!("done");
            result["status"] = json!("accepted_by_worker");
            let invalid = check(&result);
            result["status"] = json!("completed");
            result.as_object_mut().unwrap().remove("checks");
            let missing = check(&result);
            return Ok(receipt([long, invalid, missing] == [Err("INVALID_WORKER_RESULT"); 3], format!("{long:?}/{invalid:?}/{missing:?}")));
        }
        "h4_05" => {
            result["summary"] = json!("word ".repeat(300));
            let evidence: Vec<_> = (0..100).map(|i| format!("artifact {i} full immutable evidence")).collect();
            result["evidence_refs"] = json!(evidence);
            check(&result)
        }
        "h4_06" => {
            result["role"] = json!("coordinator");
            let elevated = check(&result);
            result.as_object_mut().unwrap().remove("role");
            result["task_id"] = json!("main");
            let rebound = check(&result);
            return Ok(receipt(elevated.is_err() && rebound.is_err(), format!("{elevated:?}/{rebound:?}")));
        }
        _ => return Err("unregistered worker scenario".into()),
    };
    Ok(receipt(observed.is_ok(), format!("validation={observed:?}, bytes={}", result.to_string().len())))
}

pub fn visual(scenario: &str) -> TestResult<AssertionReceipt> {
    let mut settings = profile();
    if scenario != "h6_03" {
        settings["visualPreferences"] = json!({"surface":"ui","avoidRepeatedBells":scenario != "h6_02", "avoidCornerAudio":scenario != "h6_02"});
    }
    let p: Profile = serde_json::from_value(settings)?;
    let mut hints = Hints::default();
    let motifs = "<Bell />\n<Bell />\n<AudioPill corner=\"right\" />";
    let stream = match scenario {
        "h6_01" => message("<button>Save</button>"),
        "h6_02" | "h6_05" | "h6_06" => message(motifs),
        "h6_03" => message("const notificationBell = 'bell';\n> <Bell />\n> <Bell />"),
        "h6_04" => json!({"output":[{"type":"function_call","arguments":json!({"content":motifs}).to_string()}]}),
        _ => return Err("unregistered visual scenario".into()),
    };
    let bytes = serde_json::to_vec(&stream)?;
    let first = p.inspect_output(&mut hints, &stream)?;
    let later = p.inspect_output(&mut hints, &stream)?;
    let triggered = matches!(scenario, "h6_05" | "h6_06");
    Ok(receipt(first == triggered.then_some("repeated bells") && later.is_none() && bytes == serde_json::to_vec(&stream)?,
        format!("visual heuristic={first:?}, repeated={later:?}")))
}

fn executable(name: &str) -> TestResult<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH").ok_or("no PATH")?)
        .map(|dir| dir.join(name)).find(|path| path.is_absolute() && path.is_file()).ok_or_else(|| format!("missing {name}").into())
}

pub async fn evidence(scenario: &str) -> TestResult<AssertionReceipt> {
    let dir = tempfile::tempdir()?;
    let mut sink = Evidence { directory: dir.path(), remaining: 8 * 1024 * 1024 };
    let seq = executable("seq")?;
    let mut command = Check { id: "log-volume", version: "1", revision: "candidate-1", environment: "empty",
        executable: &seq, argv: &["5000"], cwd: dir.path(), timeout: Duration::from_secs(3) };
    match scenario {
        "h5_01" => {
            let report = sink.run(&command).await?;
            let summary = report.summary();
            Ok(receipt(report.passed() && report.stdout.lines == 5000 && report.stdout.bytes > 8192
                && report.stdout.range(0, 2)? == b"1\n" && report.stdout.range(report.stdout.bytes - 5, 5)? == b"5000\n"
                && summary.len() < 1024 && summary.contains("truncated=true"), summary))
        }
        "h5_02" => {
            let bytes = vec![0xff; 2 * 1024 * 1024];
            let artifact = sink.capture(&bytes[..]).await?;
            Ok(receipt(artifact.binary && artifact.complete && artifact.lines == 0 && artifact.bytes == bytes.len() as u64
                && artifact.range(0, usize::MAX)? == bytes[..8192], format!("{}:{} bytes", artifact.digest, artifact.bytes)))
        }
        "h5_03" => {
            sink.remaining = 1;
            let report = sink.run(&command).await?;
            let absent = dir.path().join("not-provisioned");
            sink.directory = &absent;
            let error = sink.capture(&b"required evidence"[..]).await.err().map(|e| e.kind());
            Ok(receipt(!report.passed() && !report.stdout.complete && error == Some(std::io::ErrorKind::NotFound), format!("{} {error:?}", report.summary())))
        }
        "h5_04" => {
            let node = executable("node")?;
            std::fs::write(dir.path().join("checks.test.cjs"), r#"
                const test = require('node:test');
                for (const id of ['a','b']) test(id, () => {
                    console.log('output'.repeat(5000));
                    throw Error('failed check ' + id);
                });
            "#)?;
            command.executable = &node;
            command.id = "full";
            command.argv = &["--test", "--test-reporter=tap", "checks.test.cjs"];
            let report = sink.run(&command).await?;
            let status = command.outcome(std::slice::from_ref(&report))?;
            let summary = report.summary();
            Ok(receipt(status == Outcome::Failed && report.stdout.bytes > 8192
                && report.revision == command.revision && summary.len() < 1024
                && summary.contains(&report.stdout.digest) && summary.contains(&report.command_digest), summary))
        }
        "h5_05" | "h3_08" => {
            let reports = [sink.run(&command).await?];
            let targeted = command.outcome(&reports)?;
            command.id = "full";
            let full = command.outcome(&reports)?;
            Ok(receipt(targeted == Outcome::Passed && full == Outcome::Unrun,
                format!("targeted={targeted:?}, full={full:?}")))
        }
        "h5_06" => {
            let print = executable("printf")?;
            command.executable = &print;
            command.argv = &["credential=synthetic-secret /private/unrelated"];
            let report = sink.run(&command).await?;
            let summary = report.summary();
            let mut private = true;
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                for entry in dir.path().read_dir()? { private &= entry?.metadata()?.permissions().mode() & 0o077 == 0; }
            }
            Ok(receipt(private && report.passed() && !summary.contains("synthetic-secret") && !summary.contains("/private")
                && summary.contains("redacted=true") && report.stdout.range(0, 10)? == b"credential", summary))
        }
        _ => Err("unregistered evidence scenario".into()),
    }
}
