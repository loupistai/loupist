use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    auth::{AuthorizationMetadata, Registration, Tokens},
    ConnectionError,
};

/// Never implement Debug, or expose this type through a command result.
#[derive(Default, Clone, Deserialize, Serialize)]
pub(crate) struct Secrets {
    pub headers: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
    pub registration: Option<Registration>,
    pub metadata: Option<AuthorizationMetadata>,
    pub tokens: Option<Tokens>,
    #[serde(default)]
    pub retired_values: Vec<String>,
}

impl Secrets {
    pub fn protected_values(&self) -> Vec<String> {
        self.headers
            .iter()
            .chain(self.env.iter())
            .filter(|(name, value)| protected_setting(name, value))
            .map(|(_, value)| value.clone())
            .chain(
                self.registration
                    .iter()
                    .filter_map(|r| r.client_secret.clone()),
            )
            .chain(self.tokens.iter().flat_map(|t| {
                std::iter::once(t.access_token.clone()).chain(t.refresh_token.clone())
            }))
            .chain(self.retired_values.clone())
            .collect()
    }

    pub fn retire_values(&mut self, values: impl IntoIterator<Item = String>) {
        self.retired_values.extend(values);
        let mut seen = BTreeSet::new();
        self.retired_values
            .retain(|value| seen.insert(value.clone()));
        let excess = self.retired_values.len().saturating_sub(256);
        self.retired_values.drain(..excess);
    }

    pub fn replace_tokens(&mut self, tokens: Tokens) {
        let previous = self.tokens.replace(tokens);
        self.retire_values(
            previous.into_iter().flat_map(|tokens| {
                std::iter::once(tokens.access_token).chain(tokens.refresh_token)
            }),
        );
    }

    pub fn replace_registration(&mut self, registration: Registration) {
        let previous = self.registration.replace(registration);
        self.retire_values(previous.into_iter().filter_map(|entry| entry.client_secret));
    }
}

/// Ordinary short settings (ports, locales, flags) are not secret substrings.
/// Secret-bearing names and OAuth credentials remain protected at every length.
fn protected_setting(name: &str, value: &str) -> bool {
    value.chars().count() >= 8
        || [
            "token",
            "key",
            "secret",
            "password",
            "auth",
            "cookie",
            "credential",
        ]
        .iter()
        .any(|marker| name.to_ascii_lowercase().contains(marker))
}

/// A custom peer can echo a numeric or boolean credential as a JSON scalar.
/// Keep the shared string/key scan and also cover those scalar representations.
pub(super) fn contains_protected_value(value: &Value, protected: &[String]) -> bool {
    fn scalar(value: &Value, protected: &[String]) -> bool {
        match value {
            Value::Number(_) | Value::Bool(_) => {
                crate::mcp::contains_protected_value(&Value::String(value.to_string()), protected)
            }
            Value::Array(values) => values.iter().any(|value| scalar(value, protected)),
            Value::Object(values) => values.values().any(|value| scalar(value, protected)),
            _ => false,
        }
    }
    crate::mcp::contains_protected_value(value, protected) || scalar(value, protected)
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    target_os = "macos"
))]
fn entry(environment: &str, id: &str) -> Result<keyring::Entry, ConnectionError> {
    keyring::Entry::new(SERVICE, &format!("{environment}:{id}"))
        .map_err(|_| ConnectionError::CredentialStore)
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    target_os = "macos"
))]
fn store_load(environment: &str, id: &str) -> Result<Option<Secrets>, ConnectionError> {
    match entry(environment, id)?.get_password() {
        Ok(encoded) => serde_json::from_str(&encoded)
            .map(Some)
            .map_err(|_| ConnectionError::CredentialStore),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(ConnectionError::CredentialStore),
    }
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    target_os = "macos"
))]
fn store_save(environment: &str, id: &str, secrets: &Secrets) -> Result<(), ConnectionError> {
    let encoded = serde_json::to_string(secrets).map_err(|_| ConnectionError::CredentialStore)?;
    entry(environment, id)?
        .set_password(&encoded)
        .map_err(|_| ConnectionError::CredentialStore)
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    target_os = "macos"
))]
fn store_remove(environment: &str, id: &str) -> Result<(), ConnectionError> {
    crate::keychain_operation::delete_entry(entry(environment, id)?).map_err(Into::into)
}

#[cfg(all(not(any(debug_assertions, test, feature = "webdriver")), windows))]
fn store_load(environment: &str, id: &str) -> Result<Option<Secrets>, ConnectionError> {
    match crate::keychain_operation::blob_store::load_text(SERVICE, &format!("{environment}:{id}"))
    {
        Ok(Some(encoded)) => serde_json::from_str(&encoded)
            .map(Some)
            .map_err(|_| ConnectionError::CredentialStore),
        Ok(None) => Ok(None),
        Err(()) => Err(ConnectionError::CredentialStore),
    }
}

#[cfg(all(not(any(debug_assertions, test, feature = "webdriver")), windows))]
fn store_save(environment: &str, id: &str, secrets: &Secrets) -> Result<(), ConnectionError> {
    let encoded = serde_json::to_string(secrets).map_err(|_| ConnectionError::CredentialStore)?;
    crate::keychain_operation::blob_store::save_text(
        SERVICE,
        &format!("{environment}:{id}"),
        &encoded,
    )
    .map_err(|()| ConnectionError::CredentialStore)
}

#[cfg(all(not(any(debug_assertions, test, feature = "webdriver")), windows))]
fn store_remove(environment: &str, id: &str) -> Result<(), ConnectionError> {
    crate::keychain_operation::blob_store::delete_text(SERVICE, &format!("{environment}:{id}"))
        .map_err(Into::into)
}

#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    not(any(target_os = "macos", windows))
))]
fn store_load(_: &str, _: &str) -> Result<Option<Secrets>, ConnectionError> {
    Err(ConnectionError::CredentialStore)
}
#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    not(any(target_os = "macos", windows))
))]
fn store_save(_: &str, _: &str, _: &Secrets) -> Result<(), ConnectionError> {
    Err(ConnectionError::CredentialStore)
}
#[cfg(all(
    not(any(debug_assertions, test, feature = "webdriver")),
    not(any(target_os = "macos", windows))
))]
fn store_remove(_: &str, _: &str) -> Result<(), ConnectionError> {
    Err(ConnectionError::CredentialStore)
}

#[cfg(any(debug_assertions, test, feature = "webdriver"))]
fn memory_store() -> &'static std::sync::Mutex<BTreeMap<(String, String), Secrets>> {
    static STORE: std::sync::OnceLock<std::sync::Mutex<BTreeMap<(String, String), Secrets>>> =
        std::sync::OnceLock::new();
    STORE.get_or_init(Default::default)
}
/// Test seam: reads of each connection's secrets, and connections whose reads
/// fail as a denied macOS prompt does.
#[cfg(test)]
pub(crate) fn test_reads() -> &'static std::sync::Mutex<BTreeMap<String, (usize, bool)>> {
    static READS: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, (usize, bool)>>> =
        std::sync::OnceLock::new();
    READS.get_or_init(Default::default)
}

#[cfg(test)]
fn test_mutations() -> &'static std::sync::Mutex<BTreeMap<String, usize>> {
    static MUTATIONS: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, usize>>> =
        std::sync::OnceLock::new();
    MUTATIONS.get_or_init(Default::default)
}

#[cfg(test)]
pub(crate) fn backend_calls(environment: &str) -> usize {
    let prefix = format!("{environment}:");
    let reads: usize = test_reads()
        .lock()
        .unwrap()
        .iter()
        .filter(|(account, _)| account.starts_with(&prefix))
        .map(|(_, (reads, _))| *reads)
        .sum();
    reads
        + test_mutations()
            .lock()
            .unwrap()
            .get(environment)
            .copied()
            .unwrap_or_default()
}

#[cfg(any(debug_assertions, test, feature = "webdriver"))]
fn store_load(environment: &str, id: &str) -> Result<Option<Secrets>, ConnectionError> {
    #[cfg(test)]
    {
        let mut reads = test_reads()
            .lock()
            .map_err(|_| ConnectionError::CredentialStore)?;
        let read = reads.entry(format!("{environment}:{id}")).or_default();
        read.0 += 1;
        if read.1 {
            return Err(ConnectionError::CredentialStore);
        }
    }
    Ok(memory_store()
        .lock()
        .map_err(|_| ConnectionError::CredentialStore)?
        .get(&(environment.into(), id.into()))
        .cloned())
}
#[cfg(any(debug_assertions, test, feature = "webdriver"))]
fn store_save(environment: &str, id: &str, secrets: &Secrets) -> Result<(), ConnectionError> {
    #[cfg(test)]
    {
        *test_mutations()
            .lock()
            .unwrap()
            .entry(environment.into())
            .or_default() += 1;
    }
    memory_store()
        .lock()
        .map_err(|_| ConnectionError::CredentialStore)?
        .insert((environment.into(), id.into()), secrets.clone());
    Ok(())
}
#[cfg(any(debug_assertions, test, feature = "webdriver"))]
fn store_remove(environment: &str, id: &str) -> Result<(), ConnectionError> {
    #[cfg(test)]
    {
        *test_mutations()
            .lock()
            .unwrap()
            .entry(environment.into())
            .or_default() += 1;
    }
    memory_store()
        .lock()
        .map_err(|_| ConnectionError::CredentialStore)?
        .remove(&(environment.into(), id.into()));
    Ok(())
}

const SERVICE: &str = "com.monarchjuno.loupist.custom-connections";

fn refused() -> &'static std::sync::Mutex<BTreeSet<String>> {
    static REFUSED: std::sync::OnceLock<std::sync::Mutex<BTreeSet<String>>> =
        std::sync::OnceLock::new();
    REFUSED.get_or_init(Default::default)
}

use crate::{
    extension_availability,
    keychain_operation::{check_mutation_deadline, KeychainError, KeychainOperation},
    runs::maintenance::MaintenanceCoordinator,
};

fn require_available() -> Result<(), ConnectionError> {
    if extension_availability::custom_connections() {
        Ok(())
    } else {
        Err(ConnectionError::Unavailable)
    }
}

impl From<KeychainError> for ConnectionError {
    fn from(error: KeychainError) -> Self {
        match error {
            KeychainError::UpdateInstalling => Self::UpdateInstalling,
            KeychainError::Busy => Self::KeychainBusy,
            KeychainError::Unavailable | KeychainError::TimedOut => Self::KeychainUnavailable,
        }
    }
}

pub(super) fn is_pending(environment: &str, id: &str) -> Result<bool, ConnectionError> {
    Ok(KeychainOperation::pending(
        SERVICE,
        format!("{environment}:{id}"),
    )?)
}

pub(super) fn read_blocked(environment: &str, id: &str) -> bool {
    let account = format!("{environment}:{id}");
    refused()
        .lock()
        .is_ok_and(|refused| refused.contains(&account))
        || KeychainOperation::read_timed_out(SERVICE, account)
}

pub(super) fn load(environment: &str, id: &str) -> Result<Secrets, ConnectionError> {
    load_item(environment, id, false).map(Option::unwrap_or_default)
}

fn load_item(
    environment: &str,
    id: &str,
    recheck: bool,
) -> Result<Option<Secrets>, ConnectionError> {
    require_available()?;
    let account = format!("{environment}:{id}");
    let operation = KeychainOperation::begin_read(SERVICE, account.clone())?;
    let environment = environment.to_owned();
    let id = id.to_owned();
    operation.read(move || {
        {
            let mut refused = refused()
                .lock()
                .map_err(|_| ConnectionError::CredentialStore)?;
            if recheck {
                refused.remove(&account);
            } else if refused.contains(&account) {
                return Err(ConnectionError::KeychainUnavailable);
            }
        }
        let result = store_load(&environment, &id);
        if result.is_err() {
            refused()
                .lock()
                .map_err(|_| ConnectionError::CredentialStore)?
                .insert(account);
            return Err(ConnectionError::KeychainUnavailable);
        }
        result
    })?
}

pub(super) async fn load_async(
    environment: &str,
    id: &str,
    recheck: bool,
) -> Result<Option<Secrets>, ConnectionError> {
    // Check on the caller before crossing to a blocking thread. The flags
    // are process-wide in the app and thread-local in tests.
    require_available()?;
    let environment = environment.to_owned();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || load_item(&environment, &id, recheck))
        .await
        .map_err(|_| ConnectionError::KeychainUnavailable)?
}

pub(super) fn save(
    environment: &str,
    id: &str,
    secrets: &Secrets,
    maintenance: &MaintenanceCoordinator,
    completed: impl FnOnce(bool) -> Result<(), ConnectionError> + Send + 'static,
) -> Result<(), ConnectionError> {
    require_available()?;
    let account = format!("{environment}:{id}");
    let operation = KeychainOperation::begin(SERVICE, account.clone())?;
    let environment = environment.to_owned();
    let id = id.to_owned();
    let secrets = secrets.clone();
    operation
        .mutate(maintenance, move || {
            let result = check_mutation_deadline()
                .map_err(ConnectionError::from)
                .and_then(|()| store_save(&environment, &id, &secrets));
            completed(result.is_ok())?;
            if result.is_ok() {
                refused()
                    .lock()
                    .map_err(|_| ConnectionError::CredentialStore)?
                    .remove(&account);
            }
            result
        })
        .map_err(|error| match error {
            KeychainError::TimedOut => ConnectionError::KeychainMutationPending,
            other => other.into(),
        })?
}

pub(super) fn remove(
    environment: &str,
    id: &str,
    maintenance: &MaintenanceCoordinator,
    completed: impl FnOnce(bool) -> Result<(), ConnectionError> + Send + 'static,
) -> Result<(), ConnectionError> {
    require_available()?;
    let account = format!("{environment}:{id}");
    let operation = KeychainOperation::begin(SERVICE, account.clone())?;
    let environment = environment.to_owned();
    let id = id.to_owned();
    operation
        .mutate(maintenance, move || {
            let result = check_mutation_deadline()
                .map_err(ConnectionError::from)
                .and_then(|()| store_remove(&environment, &id));
            completed(result.is_ok())?;
            if result.is_ok() {
                refused()
                    .lock()
                    .map_err(|_| ConnectionError::CredentialStore)?
                    .remove(&account);
            }
            result
        })
        .map_err(|error| match error {
            KeychainError::TimedOut => ConnectionError::KeychainMutationPending,
            other => other.into(),
        })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_connection_is_asked_once_until_its_secrets_change() {
        let environment = uuid::Uuid::new_v4().to_string();
        let account = format!("{environment}:custom-gate");
        save(
            &environment,
            "custom-gate",
            &Secrets::default(),
            &MaintenanceCoordinator::default(),
            |_| Ok(()),
        )
        .unwrap();
        test_reads()
            .lock()
            .unwrap()
            .insert(account.clone(), (0, true));
        for _ in 0..4 {
            assert!(load(&environment, "custom-gate").is_err());
        }
        assert_eq!(test_reads().lock().unwrap()[&account].0, 1);
        test_reads()
            .lock()
            .unwrap()
            .insert(account.clone(), (1, false));
        save(
            &environment,
            "custom-gate",
            &Secrets::default(),
            &MaintenanceCoordinator::default(),
            |_| Ok(()),
        )
        .unwrap();
        assert!(load(&environment, "custom-gate").is_ok());
        assert_eq!(test_reads().lock().unwrap()[&account].0, 2);
        remove(
            &environment,
            "custom-gate",
            &MaintenanceCoordinator::default(),
            |_| Ok(()),
        )
        .unwrap();
    }

    /// Parallel tool calls read one connection's secrets: a read waits for
    /// another read or a change of the same item instead of failing as busy.
    #[test]
    fn a_read_waits_for_another_read_or_a_change_of_the_same_connection() {
        let environment = uuid::Uuid::new_v4().to_string();
        let id = "custom-parallel";
        save(
            &environment,
            id,
            &Secrets::default(),
            &MaintenanceCoordinator::default(),
            |_| Ok(()),
        )
        .unwrap();
        let account = format!("{environment}:{id}");
        type Hold = fn(&'static str, String) -> Result<KeychainOperation, KeychainError>;
        for hold in [
            KeychainOperation::begin_read as Hold,
            KeychainOperation::begin,
        ] {
            let held = hold(SERVICE, account.clone()).unwrap();
            let reader = {
                let environment = environment.clone();
                std::thread::spawn(move || load(&environment, id))
            };
            std::thread::sleep(std::time::Duration::from_millis(50));
            drop(held);
            assert!(reader.join().unwrap().is_ok());
        }
        remove(&environment, id, &MaintenanceCoordinator::default(), |_| {
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn short_settings_do_not_hide_ordinary_results_but_secret_names_always_do() {
        for name in ["PORT", "locale", "CONTENT-TYPE", "mode", "X-Request-Id"] {
            for value in ["3000", "en-US", "true", "1234567", "한글설정값"] {
                let secrets = Secrets {
                    headers: BTreeMap::from([(name.into(), value.into())]),
                    env: BTreeMap::from([(name.into(), value.into())]),
                    ..Default::default()
                };
                assert!(secrets.protected_values().is_empty(), "{name}");
            }
            assert!(protected_setting(name, "12345678"), "{name}");
        }
        for name in [
            "TOKEN",
            "api_key",
            "clientSecret",
            "PASSWORD",
            "Authorization",
            "Cookie",
            "X-Credential",
            "monkey",
            "x-auth-header",
        ] {
            for value in ["x", "3000", "1234567", "12345678"] {
                assert!(protected_setting(name, value), "{name}");
            }
        }
        let mut secrets = Secrets {
            registration: Some(Registration {
                issuer: "https://issuer.example".into(),
                client_id: "fixture".into(),
                client_secret: Some("c".into()),
                token_endpoint_auth_method: "client_secret_post".into(),
                dynamically_registered: false,
            }),
            ..Default::default()
        };
        secrets.replace_tokens(tokens(1, "r"));
        secrets.replace_tokens(tokens(2, "s"));
        assert!(secrets.protected_values().contains(&"r".into()));
        assert!(secrets.protected_values().contains(&"s".into()));
        assert!(secrets.protected_values().contains(&"c".into()));
    }

    fn tokens(index: usize, refresh: &str) -> Tokens {
        Tokens {
            resource: "https://fixture.example/mcp".into(),
            issuer: "https://fixture.example".into(),
            access_token: format!("access-{index}"),
            refresh_token: Some(refresh.into()),
            scopes: Default::default(),
        }
    }

    #[test]
    fn replacing_a_client_registration_keeps_its_retired_secret_protected() {
        let mut secrets = Secrets::default();
        for secret in ["old-client-secret", "new-client-secret"] {
            secrets.replace_registration(Registration {
                issuer: "https://issuer.example".into(),
                client_id: "fixture-client".into(),
                client_secret: Some(secret.into()),
                token_endpoint_auth_method: "client_secret_post".into(),
                dynamically_registered: false,
            });
        }
        let encoded = serde_json::to_vec(&secrets).unwrap();
        let reloaded: Secrets = serde_json::from_slice(&encoded).unwrap();
        for secret in ["old-client-secret", "new-client-secret"] {
            assert!(contains_protected_value(
                &serde_json::json!({"content":secret}),
                &reloaded.protected_values()
            ));
        }
        assert_eq!(
            reloaded.registration.unwrap().client_secret.as_deref(),
            Some("new-client-secret")
        );
    }

    #[test]
    fn repeated_token_rotation_keeps_the_newest_256_distinct_retired_values() {
        let mut secrets = Secrets::default();
        for index in 0..300 {
            secrets.replace_tokens(tokens(index, &format!("refresh-{index}")));
        }
        assert_eq!(secrets.retired_values.len(), 256);
        assert_eq!(secrets.retired_values.first().unwrap(), "access-171");
        assert_eq!(secrets.retired_values.last().unwrap(), "refresh-298");
        let protected = secrets.protected_values();
        assert!(protected.contains(&"access-299".into()));
        assert!(protected.contains(&"refresh-299".into()));
        assert!(!protected.contains(&"access-0".into()));
        let encoded = serde_json::to_vec(&secrets).unwrap();
        let mut reloaded: Secrets = serde_json::from_slice(&encoded).unwrap();
        reloaded.replace_tokens(tokens(300, "refresh-300"));
        assert_eq!(reloaded.retired_values.len(), 256);
    }

    #[test]
    fn nonrotating_refresh_tokens_and_legacy_values_are_deduplicated() {
        let mut secrets = Secrets {
            retired_values: vec!["legacy".into(); 300],
            ..Default::default()
        };
        for index in 0..300 {
            secrets.replace_tokens(tokens(index, "stable-refresh"));
        }
        assert_eq!(secrets.retired_values.len(), 256);
        assert_eq!(
            secrets.retired_values.iter().collect::<BTreeSet<_>>().len(),
            256
        );
        assert!(secrets.retired_values.contains(&"access-298".into()));
        assert!(!secrets.retired_values.contains(&"access-0".into()));
        assert!(secrets
            .protected_values()
            .contains(&"stable-refresh".into()));
    }
}
