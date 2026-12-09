//! Genuine vendor control checks run on a disposable OS identity only.
//! Normal product commands never start either executable from this module.
use super::control::{copy_verified, invalid};
use super::OfficialClient;
use serde_json::{json, Value};
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

async fn run_controls(
    client: OfficialClient,
    executable: &Path,
    temp: &Path,
    _leases: &Path,
) -> io::Result<()> {
    let work = temp.join("work");
    std::fs::create_dir(&work)?;
    let mut command = Command::new(executable);
    command
        .current_dir(&work)
        .env_clear()
        .env("HOME", temp)
        .env("TMPDIR", temp)
        .env("USERPROFILE", temp)
        .env("TEMP", temp)
        .env("TMP", temp)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command
        .env("SystemRoot", crate::util::windows_system_root()?)
        .env("APPDATA", temp)
        .env("LOCALAPPDATA", temp);
    match client {
        OfficialClient::Claude => {
            command
                .env("CLAUDE_CONFIG_DIR", temp.join("claude"))
                .env("ANTHROPIC_CONFIG_DIR", temp.join("anthropic"))
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .env("DISABLE_AUTOUPDATER", "1")
                .args([
                    "-p",
                    "--restricted",
                    "--tools=",
                    "--setting-sources=",
                    "--strict-mcp-config",
                    r#"--mcp-config={"mcpServers":{}}"#,
                    "--no-session-persistence",
                    "--system-prompt=",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--input-format",
                    "stream-json",
                ]);
        }
        OfficialClient::Agy => {
            let profile = temp.join(".gemini");
            super::profile::initialize_profile(&profile)?;
            command
                .args([
                    "acp",
                    "--disable-telemetry",
                    "--include-default-customizations=false",
                    "--sandbox",
                    "--agent",
                    "loupist-chat",
                    "--gemini-dir",
                ])
                .arg(profile);
        }
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    crate::process_lease::ChildProcessJob::configure_command(&mut command);
    #[cfg(unix)]
    let (mut child, group) = crate::process_lease::OwnedProcessGroup::spawn(&mut command)?;
    #[cfg(not(unix))]
    let mut child = command.spawn()?;
    #[cfg(windows)]
    let job = crate::process_lease::ChildProcessJob::assign(&child).map_err(io::Error::other)?;
    #[cfg(unix)]
    let pid = child.id().ok_or_else(invalid)? as i32;
    #[cfg(unix)]
    group
        .register_lease(
            _leases,
            crate::process_lease::ProcessKind::OfficialClient,
            executable,
        )
        .map_err(io::Error::other)?;
    let mut input = child.stdin.take().ok_or_else(invalid)?;
    let mut output = BufReader::new(child.stdout.take().ok_or_else(invalid)?);
    match client {
        OfficialClient::Agy => {
            let mut client = super::acp::Acp::new(&mut output, &mut input);
            client.initialize().await?;
            client.check_disconnected(&work).await?;
        }
        OfficialClient::Claude => {
            for method in ["initialize", "mcp_status"] {
                let reply = exchange(&mut input, &mut output, json!({"type":"control_request","request_id":method,"request":{"subtype":method}}),
                    |v| v["type"] == "control_response" && v["response"]["request_id"] == method).await?;
                if reply["response"]["subtype"] != "success"
                    || (method == "mcp_status"
                        && reply["response"]["response"]["mcpServers"] != json!([]))
                {
                    return Err(invalid());
                }
            }
        }
    }
    drop(input);
    if !child.wait().await?.success() {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        if !matches!(
            crate::process_lease::confirm_process_group_exit(pid, Duration::from_secs(5)).await,
            crate::process_lease::ProcessGroupTermination::Confirmed
        ) {
            return Err(invalid());
        }
        group.disarm();
    }
    #[cfg(windows)]
    job.wait_for_exit(Duration::from_secs(5))
        .await
        .map_err(io::Error::other)?;
    #[cfg(unix)]
    group.complete().map_err(io::Error::other)?;
    Ok(())
}

async fn exchange(
    input: &mut tokio::process::ChildStdin,
    output: &mut BufReader<tokio::process::ChildStdout>,
    request: Value,
    matches: impl Fn(&Value) -> bool,
) -> io::Result<Value> {
    let mut message = serde_json::to_vec(&request)?;
    message.push(b'\n');
    input.write_all(&message).await?;
    input.flush().await?;
    const LIMIT: u64 = 256 * 1024;
    for _ in 0..32 {
        let mut line = Vec::new();
        (&mut *output)
            .take(LIMIT + 1)
            .read_until(b'\n', &mut line)
            .await?;
        if line.len() > LIMIT as usize || line.last() != Some(&b'\n') {
            return Err(invalid());
        }
        let value: Value = serde_json::from_slice(&line)?;
        if matches(&value) {
            return Ok(value);
        }
    }
    Err(invalid())
}

#[tokio::test]
#[ignore = "requires a fresh disposable OS account or operating-system sandbox"]
async fn official_client_answers_the_app_control_channel() {
    let client = match std::env::var("LOUPIST_TEST_OFFICIAL_CLIENT").as_deref() {
        Ok("claude") => OfficialClient::Claude,
        Ok("agy") => OfficialClient::Agy,
        _ => panic!("select the isolated vendor fixture"),
    };
    assert_eq!(
        std::env::var("LOUPIST_ISOLATED_CLIENT_FIXTURE").as_deref(),
        Ok("1")
    );
    let path = PathBuf::from(std::env::var_os("LOUPIST_TEST_OFFICIAL_BINARY").unwrap());
    #[cfg(windows)]
    if matches!(client, OfficialClient::Agy) {
        use std::io::{Read, Seek, SeekFrom, Write};
        copy_verified(client, &path, io::sink()).expect("official Authenticode copy failed");
        // Alter an Authenticode-covered DOS reserved byte without changing the PE or
        // certificate table headers. The publisher is identical but the signature must fail.
        let mut changed = tempfile::NamedTempFile::new().unwrap();
        io::copy(
            &mut std::fs::File::open(&path).unwrap(),
            changed.as_file_mut(),
        )
        .unwrap();
        changed.seek(SeekFrom::Start(0x28)).unwrap();
        let mut byte = [0];
        changed.read_exact(&mut byte).unwrap();
        changed.seek(SeekFrom::Start(0x28)).unwrap();
        changed.write_all(&[byte[0] ^ 1]).unwrap();
        let changed_path = changed.into_temp_path();
        let err = copy_verified(client, &changed_path, io::sink()).unwrap_err();
        assert!(super::control::is_unsupported_client_error(&err), "{err}");

        super::google::check_windows(&path)
            .await
            .expect("Windows ACP host did not finish the offline protocol");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    #[cfg(target_os = "macos")]
    if matches!(client, OfficialClient::Agy) {
        let leases = temp.path().join("leases");
        crate::process_lease::prepare_lease_directory(&leases).unwrap();
        super::macos::check(&path, &leases).await.unwrap();
        return;
    }
    let binary = temp
        .path()
        .join(format!("client{}", std::env::consts::EXE_SUFFIX));
    let output = std::fs::File::create_new(&binary).unwrap();
    copy_verified(client, &path, output).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o500)).unwrap();
    }
    let run = temp.path().join("run");
    std::fs::create_dir(&run).unwrap();
    let leases = temp.path().join("leases");
    crate::process_lease::prepare_lease_directory(&leases).unwrap();
    timeout(
        Duration::from_secs(30),
        run_controls(client, &binary, &run, &leases),
    )
    .await
    .unwrap()
    .unwrap();
}
