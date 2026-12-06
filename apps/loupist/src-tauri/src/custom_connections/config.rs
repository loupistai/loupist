use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{credentials::Secrets, http::canonical_resource, ConnectionError};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TransportConfig {
    Http { url: String },
    Stdio { command: String, args: Vec<String> },
}

impl TransportConfig {
    pub fn command_line(&self) -> Option<String> {
        match self {
            Self::Http { .. } => None,
            Self::Stdio { command, args } => Some(
                std::iter::once(command)
                    .chain(args)
                    .map(|arg| {
                        if !arg.is_empty()
                            && arg
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_./@=:+,-".contains(&b))
                        {
                            arg.clone()
                        } else {
                            format!("'{}'", arg.replace('\'', "'\\''"))
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" "),
            ),
        }
    }
}

pub struct ParsedConnection {
    pub name: String,
    pub transport: TransportConfig,
    pub(crate) secrets: Secrets,
}

pub fn validate_name(name: &str) -> Result<(), ConnectionError> {
    if name.trim().is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return Err(ConnectionError::Configuration);
    }
    Ok(())
}

pub fn validate_command(command: &str, args: &[String]) -> Result<(), ConnectionError> {
    if command.trim().is_empty()
        || command.len() > 4096
        || command.chars().any(char::is_control)
        || args.len() > 128
        || args.iter().any(|v| v.len() > 8192 || v.contains('\0'))
    {
        return Err(ConnectionError::Configuration);
    }
    let basename = Path::new(command)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(ConnectionError::Configuration)?
        .to_ascii_lowercase();
    let stem = basename
        .strip_suffix(".exe")
        .or_else(|| basename.strip_suffix(".cmd"))
        .or_else(|| basename.strip_suffix(".bat"))
        .unwrap_or(&basename);
    if matches!(stem, "npx" | "uvx" | "pipx") {
        let mut packages = Vec::new();
        let mut index = 0;
        while index < args.len() {
            let arg = &args[index];
            if matches!(arg.as_str(), "--package" | "-p" | "--from" | "--spec") {
                index += 1;
                packages.push(
                    args.get(index)
                        .ok_or(ConnectionError::Configuration)?
                        .as_str(),
                );
            } else if let Some((option, value)) = arg.split_once('=') {
                if matches!(option, "--package" | "--from" | "--spec") {
                    packages.push(value);
                } else if arg.starts_with('-') {
                    return Err(ConnectionError::Configuration);
                } else if packages.is_empty() {
                    packages.push(arg);
                    break;
                }
            } else if matches!(arg.as_str(), "-y" | "--yes" | "--" | "run") {
                // Package-runner syntax only. No shell interpolation is performed.
            } else if arg.starts_with('-') {
                return Err(ConnectionError::Configuration);
            } else {
                if packages.is_empty() {
                    packages.push(arg);
                }
                break;
            }
            index += 1;
        }
        if packages.is_empty()
            || packages
                .iter()
                .any(|package| !exact_package_version(package))
        {
            return Err(ConnectionError::Configuration);
        }
    }
    Ok(())
}

fn exact_package_version(package: &str) -> bool {
    let Some((name, version)) = package
        .rsplit_once("==")
        .or_else(|| package.rsplit_once('@'))
    else {
        return false;
    };
    if name.is_empty() || name.contains([' ', ':', '\\']) || version.is_empty() {
        return false;
    }
    let core = version.split(['-', '+']).next().unwrap_or("");
    core.split('.').count() == 3
        && core
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
}

pub(super) fn validate_secrets(secrets: &Secrets) -> Result<(), ConnectionError> {
    if secrets.env.len() > 64 || secrets.headers.len() > 32 {
        return Err(ConnectionError::Configuration);
    }
    let mut seen_env = std::collections::BTreeSet::new();
    for (key, value) in &secrets.env {
        if key.is_empty()
            || key.len() > 128
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || key.as_bytes()[0].is_ascii_digit()
            || !seen_env.insert(key.to_ascii_uppercase())
            || value.len() > 16 * 1024
            || value.contains('\0')
        {
            return Err(ConnectionError::Configuration);
        }
    }
    for (key, value) in &secrets.headers {
        if reqwest::header::HeaderName::from_bytes(key.as_bytes()).is_err()
            || reqwest::header::HeaderValue::from_str(value).is_err()
            || value.len() > 16 * 1024
            || matches!(
                key.to_ascii_lowercase().as_str(),
                "host"
                    | "content-length"
                    | "transfer-encoding"
                    | "connection"
                    | "cookie"
                    | "mcp-session-id"
                    | "mcp-protocol-version"
                    | "content-type"
                    | "accept"
            )
        {
            return Err(ConnectionError::Configuration);
        }
    }
    Ok(())
}

pub fn parse_json(json: &str) -> Result<Vec<ParsedConnection>, ConnectionError> {
    if json.len() > 1024 * 1024 {
        return Err(ConnectionError::Configuration);
    }
    let document: Value = serde_json::from_str(json).map_err(|_| ConnectionError::Configuration)?;
    let object = document
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or(ConnectionError::Configuration)?;
    let servers = object
        .get("mcpServers")
        .and_then(Value::as_object)
        .filter(|s| !s.is_empty() && s.len() <= 32)
        .ok_or(ConnectionError::Configuration)?;
    servers
        .iter()
        .map(|(name, entry)| {
            validate_name(name)?;
            let entry = entry.as_object().ok_or(ConnectionError::Configuration)?;
            if entry.keys().any(|key| {
                !["url", "command", "args", "env", "headers", "type"].contains(&key.as_str())
            }) {
                return Err(ConnectionError::Configuration);
            }
            let secrets = Secrets {
                env: entry
                    .get("env")
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()
                    .map_err(|_| ConnectionError::Configuration)?
                    .unwrap_or_default(),
                headers: entry
                    .get("headers")
                    .map(|v| serde_json::from_value(v.clone()))
                    .transpose()
                    .map_err(|_| ConnectionError::Configuration)?
                    .unwrap_or_default(),
                ..Default::default()
            };
            validate_secrets(&secrets)?;
            let transport = match (
                entry.get("url").and_then(Value::as_str),
                entry.get("command").and_then(Value::as_str),
            ) {
                (Some(url), None) if secrets.env.is_empty() && !entry.contains_key("args") => {
                    if entry
                        .get("type")
                        .is_some_and(|v| !matches!(v.as_str(), Some("http" | "streamable-http")))
                    {
                        return Err(ConnectionError::Configuration);
                    }
                    TransportConfig::Http {
                        url: canonical_resource(url)?,
                    }
                }
                (None, Some(command)) if secrets.headers.is_empty() => {
                    if entry
                        .get("type")
                        .is_some_and(|v| v.as_str() != Some("stdio"))
                    {
                        return Err(ConnectionError::Configuration);
                    }
                    let args: Vec<String> = entry
                        .get("args")
                        .map(|v| serde_json::from_value(v.clone()))
                        .transpose()
                        .map_err(|_| ConnectionError::Configuration)?
                        .unwrap_or_default();
                    validate_command(command, &args)?;
                    TransportConfig::Stdio {
                        command: command.into(),
                        args,
                    }
                }
                _ => return Err(ConnectionError::Configuration),
            };
            // Never place env/header secrets in persisted or returned command/URL text.
            if super::credentials::contains_protected_value(
                &serde_json::to_value(&transport).map_err(|_| ConnectionError::Configuration)?,
                &secrets.protected_values(),
            ) {
                return Err(ConnectionError::Configuration);
            }
            Ok(ParsedConnection {
                name: name.clone(),
                transport,
                secrets,
            })
        })
        .collect()
}

fn find_executable(command: &str) -> Result<PathBuf, ConnectionError> {
    #[cfg(windows)]
    fn windows_candidate(base: &Path, pathext: &str) -> Option<PathBuf> {
        let has_ext = base.extension().is_some();
        if has_ext {
            return base.is_file().then(|| base.to_path_buf());
        }
        for ext in pathext
            .split(';')
            .map(str::trim)
            .filter(|ext| !ext.is_empty())
        {
            let with_ext = PathBuf::from(format!("{}{}", base.display(), ext));
            if with_ext.is_file() {
                return Some(with_ext);
            }
        }
        base.is_file().then(|| base.to_path_buf())
    }

    let path = Path::new(command);
    #[cfg(windows)]
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_owned());
    let found = if path.components().count() > 1 {
        if path.is_absolute() {
            #[cfg(windows)]
            {
                windows_candidate(path, &pathext)
            }
            #[cfg(not(windows))]
            {
                path.is_file().then(|| path.to_path_buf())
            }
        } else {
            None
        }
    } else {
        std::env::var_os("PATH").and_then(|paths| {
            std::env::split_paths(&paths).find_map(|dir| {
                let candidate = dir.join(command);
                #[cfg(windows)]
                {
                    windows_candidate(&candidate, &pathext)
                }
                #[cfg(not(windows))]
                {
                    candidate.is_file().then_some(candidate)
                }
            })
        })
    }
    .ok_or(ConnectionError::Configuration)?;
    let canonical = found
        .canonicalize()
        .map_err(|_| ConnectionError::Configuration)?;
    #[cfg(windows)]
    {
        Ok(dunce::simplified(&canonical).to_path_buf())
    }
    #[cfg(not(windows))]
    {
        Ok(canonical)
    }
}

/// Resolve a shebang before spawning so process-lease identity is the actual
/// interpreter. This preserves lifecycle recovery for npx/python entry points.
pub fn launch_command(
    command: &str,
    args: &[String],
) -> Result<(PathBuf, Vec<String>), ConnectionError> {
    validate_command(command, args)?;
    let executable = find_executable(command)?;
    use std::io::Read;
    let mut bytes = [0u8; 512];
    let count = std::fs::File::open(&executable)
        .and_then(|mut file| file.read(&mut bytes))
        .map_err(|_| ConnectionError::Configuration)?;
    if bytes[..count].starts_with(b"#!") {
        let line = std::str::from_utf8(bytes[..count].split(|b| *b == b'\n').next().unwrap())
            .map_err(|_| ConnectionError::Configuration)?;
        let mut words = line[2..].split_whitespace();
        let first = words.next().ok_or(ConnectionError::Configuration)?;
        let interpreter = if first == "/usr/bin/env" {
            words
                .next()
                .filter(|w| !w.starts_with('-'))
                .ok_or(ConnectionError::Configuration)?
        } else {
            first
        };
        let mut arguments = words.map(str::to_owned).collect::<Vec<_>>();
        arguments.push(
            executable
                .to_str()
                .ok_or(ConnectionError::Configuration)?
                .into(),
        );
        arguments.extend_from_slice(args);
        return Ok((find_executable(interpreter)?, arguments));
    }
    Ok((executable, args.to_vec()))
}

const ALLOWED_RUNTIME_ENV_VARS: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "PROGRAMDATA",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
];

pub(super) fn runtime_environment(
    secrets: &Secrets,
) -> Result<BTreeMap<String, String>, ConnectionError> {
    let host_vars: Vec<(String, String)> = ALLOWED_RUNTIME_ENV_VARS
        .iter()
        .filter_map(|&name| {
            std::env::var(name)
                .ok()
                .map(|value| (name.to_owned(), value))
        })
        .collect();
    build_runtime_environment(&host_vars, secrets)
}

fn build_runtime_environment(
    host_vars: &[(String, String)],
    secrets: &Secrets,
) -> Result<BTreeMap<String, String>, ConnectionError> {
    let mut env = BTreeMap::new();
    let mut host_sources: BTreeMap<String, String> = BTreeMap::new();
    for (raw_key, value) in host_vars {
        let upper = raw_key.to_ascii_uppercase();
        if !ALLOWED_RUNTIME_ENV_VARS.contains(&upper.as_str()) {
            continue;
        }
        if let Some(prev) = host_sources.insert(upper.clone(), raw_key.clone()) {
            if prev != *raw_key {
                return Err(ConnectionError::Configuration);
            }
        }
        env.insert(upper, value.clone());
    }
    let mut configured_sources: BTreeMap<String, String> = BTreeMap::new();
    for (raw_key, value) in &secrets.env {
        let upper = raw_key.to_ascii_uppercase();
        if let Some(prev) = configured_sources.insert(upper.clone(), raw_key.clone()) {
            if prev != *raw_key {
                return Err(ConnectionError::Configuration);
            }
        }
        env.insert(upper, value.clone());
    }
    crate::mcp::validate_launch_environment(&env).map_err(|_| ConnectionError::Configuration)?;
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_runners_require_exact_versions_without_running_commands() {
        for (command, args) in [
            ("npx", vec!["-y", "@vendor/server@1.2.3"]),
            ("uvx", vec!["server==1.2.3"]),
            ("pipx", vec!["run", "server==1.2.3"]),
        ] {
            assert!(validate_command(
                command,
                &args.into_iter().map(str::to_owned).collect::<Vec<_>>()
            )
            .is_ok());
        }
        for package in [
            "server",
            "server@latest",
            "server@^1.2.3",
            "server@1.2",
            "server@1.2.*",
            "server@https://evil.example",
        ] {
            for runner in [
                "npx", "npx.cmd", "NPX.CMD", "npx.bat", "NPX.EXE", "uvx.exe", "pipx.cmd",
            ] {
                assert!(
                    validate_command(runner, &[package.into()]).is_err(),
                    "runner {runner} allowed unpinned package {package}"
                );
            }
        }
        assert!(validate_command(
            r"C:\Program Files\nodejs\npx.cmd",
            &["-y".into(), "@vendor/server@1.2.3".into()]
        )
        .is_ok());
        let imported = parse_json(r#"{"mcpServers":{"never-run":{"command":"/does/not/exist","args":["side-effect"],"env":{"API_KEY":"fixture-secret"}},"remote":{"url":"https://read.example/mcp","headers":{"Authorization":"Bearer fixture-secret"}}}}"#).unwrap();
        assert_eq!(imported.len(), 2);
        assert!(imported
            .iter()
            .any(|p| p.transport.command_line().as_deref() == Some("/does/not/exist side-effect")));
        for pending in imported {
            assert!(!serde_json::to_string(&pending.transport)
                .unwrap()
                .contains("fixture-secret"));
        }
    }

    #[test]
    fn windows_runtime_environment_canonicalizes_keys_and_rejects_case_duplicates() {
        let mut secrets = Secrets::default();
        secrets
            .env
            .insert("Custom_Token".into(), "secret-token".into());
        let host = vec![
            ("SystemDrive".to_owned(), "C:".to_owned()),
            ("ProgramData".to_owned(), r"C:\ProgramData".to_owned()),
            ("SystemRoot".to_owned(), r"C:\Windows".to_owned()),
            ("Path".to_owned(), r"C:\Windows\System32".to_owned()),
            ("UNRELATED_SECRET".to_owned(), "ignored".to_owned()),
        ];
        let env = build_runtime_environment(&host, &secrets).unwrap();
        assert_eq!(env.get("SYSTEMDRIVE").map(String::as_str), Some("C:"));
        assert_eq!(
            env.get("PROGRAMDATA").map(String::as_str),
            Some(r"C:\ProgramData")
        );
        assert_eq!(
            env.get("SYSTEMROOT").map(String::as_str),
            Some(r"C:\Windows")
        );
        assert_eq!(
            env.get("CUSTOM_TOKEN").map(String::as_str),
            Some("secret-token")
        );
        assert!(!env.contains_key("UNRELATED_SECRET"));
        assert!(!env.contains_key("SystemDrive"));
        assert!(!env.contains_key("ProgramData"));
        assert!(crate::mcp::validate_launch_environment(&env).is_ok());

        // Differently cased duplicates in either secrets or host vars are explicitly rejected.
        let mut dup_secrets = Secrets::default();
        dup_secrets.env.insert("api_key".into(), "one".into());
        dup_secrets.env.insert("API_KEY".into(), "two".into());
        assert!(validate_secrets(&dup_secrets).is_err());
        assert!(build_runtime_environment(&host, &dup_secrets).is_err());

        let dup_host = vec![
            ("SystemDrive".to_owned(), "C:".to_owned()),
            ("SYSTEMDRIVE".to_owned(), "D:".to_owned()),
        ];
        assert!(build_runtime_environment(&dup_host, &Secrets::default()).is_err());
    }
}
