use super::{
    open_private_file_for_write, read_reply, write_request, ParsedReply,
    ProviderInferenceDisposition, ProviderInferenceRequest,
};
use crate::{
    app::{AppArtifacts, CommandError},
    fs::artifact_trust::{read_private_regular_file_bounded, ArtifactTrustError},
    knowledge::MAX_WORLD_CALLS,
    pi::{
        support::{self, SupportFailure, SupportOutcome},
        PiError, PiProcess, PiSupportLaunchConfig,
    },
    providers::{
        catalog::provider_credential_from_environment,
        connection::{create_search_support_files, SupportFiles},
    },
};
use futures_util::future::{join_all, select_all};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{watch, Mutex, MutexGuard},
    time::{sleep_until, timeout, Instant},
};

const IDLE_TTL: Duration = Duration::from_secs(60);
const MAX_AUTH_BYTES: u64 = 64 * 1024;
const MAX_CATALOG_BYTES: u64 = 16 * 1024 * 1024;

#[derive(PartialEq)]
struct WorkerKey {
    agent_dir: PathBuf,
    provider: String,
    auth: Option<[u8; 32]>,
    environment: Option<[u8; 32]>,
    catalog: [Option<[u8; 32]>; 2],
}

impl WorkerKey {
    fn read(
        agent_dir: &Path,
        provider: &str,
        credential: Option<&(String, String)>,
    ) -> Result<Self, CommandError> {
        // Include access tokens and account metadata: Pi holds a launch-local
        // credential view, so even a routine token rotation ends reuse.
        let digest = |name, max, message| match read_private_regular_file_bounded(
            &agent_dir.join(name),
            max,
        ) {
            Ok(bytes) if bytes == b"{}" => Ok(None),
            Ok(bytes) => Ok(Some(Sha256::digest(&bytes).into())),
            Err(ArtifactTrustError::Io(error)) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err(CommandError::internal(message)),
        };
        let auth = digest(
            "auth.json",
            MAX_AUTH_BYTES,
            "Pi credentials could not be verified",
        )?;
        // Pi loads the custom configuration and its persisted dynamic model
        // cache at launch. A different discovery process may update either
        // while an inference worker is idle or busy.
        let catalog = [
            digest(
                "models.json",
                MAX_CATALOG_BYTES,
                "Pi model configuration could not be verified",
            )?,
            digest(
                "models-store.json",
                MAX_CATALOG_BYTES,
                "Pi model cache could not be verified",
            )?,
        ];
        let environment = credential.map(|(key, secret)| {
            let mut hash = Sha256::new();
            hash.update(key.as_bytes());
            hash.update([0]);
            hash.update(secret.as_bytes());
            hash.finalize().into()
        });
        Ok(Self {
            agent_dir: agent_dir.to_owned(),
            provider: provider.to_owned(),
            auth,
            environment,
            catalog,
        })
    }
}

struct Worker {
    process: PiProcess,
    files: SupportFiles,
    key: WorkerKey,
    idle_until: Instant,
}

impl Worker {
    fn reusable(&self, key: &WorkerKey) -> bool {
        self.key == *key && self.idle_until > Instant::now() && !self.process.rpc_closed()
    }

    async fn stop(self) -> Result<(), PiError> {
        self.process.shutdown_settled().await
    }
}

type Slot = Arc<Mutex<Option<Worker>>>;

/// Each slot owns a worker through launch, request handling and confirmed
/// shutdown. Taking it out of the slot also makes cancellation drop the
/// process and its private files instead of returning a partial request.
pub(crate) struct InferencePool {
    slots: [Slot; MAX_WORLD_CALLS],
    closed: watch::Sender<bool>,
}

impl Default for InferencePool {
    fn default() -> Self {
        Self {
            slots: std::array::from_fn(|_| Slot::default()),
            closed: watch::channel(false).0,
        }
    }
}

impl InferencePool {
    pub(crate) fn close(&self) {
        self.closed.send_replace(true);
    }

    pub(crate) async fn drain(&self) -> Result<(), PiError> {
        join_all(self.slots.iter().map(|slot| async {
            if let Some(worker) = slot.lock().await.take() {
                worker.stop().await?;
            }
            Ok(())
        }))
        .await
        .into_iter()
        .collect()
    }

    async fn checkout(&self, key: &WorkerKey) -> (usize, MutexGuard<'_, Option<Worker>>) {
        let mut fallback = None;
        for (index, slot) in self.slots.iter().enumerate() {
            let Ok(guard) = slot.try_lock() else { continue };
            if guard.as_ref().is_some_and(|worker| worker.reusable(key)) {
                return (index, guard);
            }
            // Retire a stale worker for this account before occupying another slot.
            let priority = match guard.as_ref() {
                Some(worker)
                    if worker.key.provider == key.provider
                        && worker.key.agent_dir == key.agent_dir =>
                {
                    0
                }
                None => 1,
                Some(_) => 2,
            };
            if fallback
                .as_ref()
                .is_none_or(|(_, best, _)| priority < *best)
            {
                fallback = Some((index, priority, guard));
            }
        }
        if let Some((index, _, guard)) = fallback {
            return (index, guard);
        }
        let (guard, index, _) =
            select_all(self.slots.iter().map(|slot| Box::pin(slot.lock()))).await;
        (index, guard)
    }

    pub(crate) async fn invalidate(&self, provider: &str) {
        join_all(self.slots.iter().map(|slot| async {
            let Ok(mut worker) = slot.try_lock() else {
                return;
            };
            if worker
                .as_ref()
                .is_some_and(|worker| worker.key.provider == provider)
            {
                if let Err(error) = worker.take().expect("matching worker").stop().await {
                    eprintln!("Could not stop an invalidated Pi support worker: {error}");
                }
            }
        }))
        .await;
    }

    pub(super) async fn run<F: Future<Output = Result<PiProcess, PiError>>>(
        &self,
        artifacts: &AppArtifacts,
        agent_dir: &Path,
        request: &ProviderInferenceRequest,
        command: &str,
        budget: Duration,
        spawn: impl FnOnce(PiSupportLaunchConfig) -> F,
    ) -> Result<(SupportOutcome<()>, Result<ParsedReply, ()>), CommandError> {
        let cancelled = || no_reply(SupportFailure::CancelledBeforeDispatch);
        let mut close = self.closed.subscribe();
        let credential = provider_credential_from_environment(&request.provider);
        let key = WorkerKey::read(agent_dir, &request.provider, credential.as_ref())?;
        let (index, mut slot) = tokio::select! {
            biased;
            _ = close.wait_for(|closed| *closed) => return Ok(cancelled()),
            slot = timeout(Duration::from_millis(request.timeout_ms), self.checkout(&key)) => {
                match slot {
                    Ok(slot) => slot,
                    Err(_) => return Ok(cancelled()),
                }
            }
        };
        // A refresh may have landed while this call was waiting for a slot.
        let credential = provider_credential_from_environment(&request.provider);
        let key = WorkerKey::read(agent_dir, &request.provider, credential.as_ref())?;
        let mut worker = match slot.take() {
            Some(worker) if worker.reusable(&key) => worker,
            previous => {
                if let Some(worker) = previous {
                    worker
                        .stop()
                        .await
                        .map_err(|_| CommandError::internal("Pi worker could not stop"))?;
                }
                let pi = artifacts
                    .pi
                    .as_ref()
                    .ok_or_else(|| CommandError::unavailable("pi"))?;
                let files = create_search_support_files(&artifacts.app_data_dir)?;
                let launch = PiSupportLaunchConfig {
                    executable: pi.executable.clone(),
                    runtime_dir: pi.runtime_dir.clone(),
                    extension: pi.provider_extension.clone(),
                    agent_data_dir: agent_dir.to_owned(),
                    private_working_dir: files.directory.clone(),
                    lease_dir: artifacts.process_lease_dir.clone(),
                    result_file: files.result.clone(),
                    request_file: files.request.clone(),
                    provider_credential: credential,
                    mutation_api_key: None,
                };
                let process = tokio::select! {
                    biased;
                    _ = close.wait_for(|closed| *closed) => return Ok(cancelled()),
                    result = spawn(launch) => match result {
                        Ok(process) => process,
                        Err(error) => return Ok(no_reply(SupportFailure::Launch(error))),
                    },
                };
                Worker {
                    process,
                    files,
                    key,
                    idle_until: Instant::now(),
                }
            }
        };
        let key_is_current = || {
            let credential = provider_credential_from_environment(&request.provider);
            WorkerKey::read(agent_dir, &request.provider, credential.as_ref())
                .is_ok_and(|current| current == worker.key)
        };
        let path = worker
            .files
            .request
            .as_ref()
            .expect("inference request file");
        if write_request(path, request).is_err() {
            worker
                .stop()
                .await
                .map_err(|_| CommandError::internal("Pi worker could not stop"))?;
            return Err(CommandError::internal(
                "Pi inference request could not be prepared",
            ));
        }
        if !key_is_current() {
            worker
                .stop()
                .await
                .map_err(|_| CommandError::internal("Pi worker could not stop"))?;
            return Err(CommandError::internal(
                "Pi credentials or models changed during setup",
            ));
        }
        let result = support::run_inference(
            &worker.process,
            command,
            &worker.files.result,
            budget,
            async {
                let _ = close.wait_for(|closed| *closed).await;
            },
        )
        .await;
        let mut reply = result
            .as_ref()
            .map_err(|_| ())
            .and_then(|()| read_reply(&worker.files.result));
        let retain = reply.as_ref().is_ok_and(|parsed| {
            parsed.reply.disposition == ProviderInferenceDisposition::Completed
        }) && !*close.borrow()
            && !worker.process.rpc_closed()
            && key_is_current()
            && open_private_file_for_write(path).is_ok()
            && open_private_file_for_write(&worker.files.result).is_ok();
        let shutdown = if retain {
            worker.idle_until = Instant::now() + IDLE_TTL;
            self.expire(index, worker.idle_until);
            *slot = Some(worker);
            Ok(())
        } else {
            // Retain the dispatch marker after a watchdog timeout only once
            // the process has stopped writing. An unreadable result remains
            // uncertain and cannot be used to split a Source chunk.
            let result_file = worker.files.result.clone();
            let shutdown = worker.process.shutdown_settled().await;
            if shutdown.is_ok() && matches!(result, Err(SupportFailure::Timeout)) {
                reply = read_reply(&result_file);
            }
            shutdown
        };
        Ok((SupportOutcome { result, shutdown }, reply))
    }

    fn expire(&self, index: usize, at: Instant) {
        let slot = Arc::downgrade(&self.slots[index]);
        tokio::spawn(async move {
            sleep_until(at).await;
            if let Some(slot) = slot.upgrade() {
                let mut worker = slot.lock().await;
                if worker
                    .as_ref()
                    .is_some_and(|worker| worker.idle_until <= Instant::now())
                {
                    if let Err(error) = worker.take().expect("expired worker").stop().await {
                        eprintln!("Could not stop an idle Pi support worker: {error}");
                    }
                }
            }
        });
    }
}

fn no_reply(failure: SupportFailure<()>) -> (SupportOutcome<()>, Result<ParsedReply, ()>) {
    (
        SupportOutcome {
            result: Err(failure),
            shutdown: Ok(()),
        },
        Err(()),
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::{
        app::{AppState, PiArtifacts},
        fs::artifact_trust::{ensure_private_directory, ensure_private_regular_file},
        process_lease::confirm_process_group_exit,
        providers::inference::ProviderInferenceMessage,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const RPC_FIXTURE: &str = r#"
catalog="$PI_CODING_AGENT_DIR/models-store.json"
[[ ! -f "$catalog" ]] || models=$(<"$catalog")
while IFS= read -r line; do
    [[ "$line" =~ \"id\":([0-9]+) ]] || exit 1
    id=${BASH_REMATCH[1]}
    [[ ! -s "$LOUPIST_PROVIDER_RESULT_FILE" ]] || exit 1
    [[ "$PWD" -ef "${LOUPIST_PROVIDER_RESULT_FILE%/*}" ]] || exit 1
    input=$(<"$LOUPIST_PROVIDER_REQUEST_FILE")
    case "$input" in
        *'"content":"first"'*) value=first ;;
        *'"content":"second"'*) value=second ;;
        *'"content":"error"'*) value=error ;;
        *'"content":"stall"'*) continue ;;
        *'"model":"new-model"'*)
            if [[ "$models" == *'"new-model"'* ]]; then
                value="new model"
            else
                value=error
            fi ;;

        *) exit 1 ;;
    esac
    disposition=completed
    [[ "$value" != error ]] || disposition=uncertain
    printf '{"protocol":"loupist-provider/1","type":"inference","disposition":"%s","body":{"value":"%s"},"usage":null}' "$disposition" "$value" > "$LOUPIST_PROVIDER_RESULT_FILE"
    printf '{"id":%s,"type":"response","success":true,"data":{"disposition":"handled"}}\n' "$id"
done
"#;

    struct Fixture {
        _root: tempfile::TempDir,
        app: AppState,
        auth: PathBuf,
        launches: AtomicUsize,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let mut app = AppState::for_test(root.path().join("app"));
            Arc::make_mut(&mut app.artifacts).pi = Some(PiArtifacts {
                executable: PathBuf::new(),
                runtime_dir: PathBuf::new(),
                extension: PathBuf::new(),
                provider_extension: PathBuf::new(),
                system_prompt: PathBuf::new(),
                provider: "openai".into(),
                model: "fixture".into(),
                thinking_level: "off".into(),
                run_options: Default::default(),
                provider_credential: None,
            });
            let agent_dir = app.artifacts.app_data_dir.join("pool-fixture");
            ensure_private_directory(&agent_dir).unwrap();
            let auth = agent_dir.join("auth.json");
            Self {
                _root: root,
                app,
                auth,
                launches: AtomicUsize::new(0),
            }
        }

        fn pool(&self) -> &InferencePool {
            &self.app.artifacts.inference_pool
        }

        async fn request(
            &self,
            value: &str,
            budget: Duration,
        ) -> (SupportOutcome<()>, Result<ParsedReply, ()>) {
            let request = ProviderInferenceRequest {
                provider: "pool-fixture".into(),
                model: if value == "new model" {
                    "new-model"
                } else {
                    "fixture"
                }
                .into(),
                messages: vec![ProviderInferenceMessage {
                    role: "user".into(),
                    content: value.into(),
                }],
                schema: json!({"type": "object"}),
                max_output_tokens: 256,
                timeout_ms: 1_000,
                thinking_level: "off".into(),
                run_options: Default::default(),
            };
            self.pool()
                .run(
                    &self.app.artifacts,
                    self.auth.parent().unwrap(),
                    &request,
                    "/loupist-provider-inference",
                    budget,
                    |launch| async move {
                        self.launches.fetch_add(1, Ordering::SeqCst);
                        PiProcess::spawn_support_fixture(launch, RPC_FIXTURE)
                    },
                )
                .await
                .unwrap()
        }

        async fn completed(&self, value: &str) -> i32 {
            let (outcome, reply) = self.request(value, Duration::from_secs(2)).await;
            outcome.result.unwrap();
            outcome.shutdown.unwrap();
            assert_eq!(reply.unwrap().reply.body, json!({"value": value}));
            let guard = self.pool().slots[0].lock().await;
            let worker = guard.as_ref().unwrap();
            for file in [worker.files.request.as_ref().unwrap(), &worker.files.result] {
                assert_eq!(std::fs::read(file).unwrap(), Vec::<u8>::new());
            }
            worker.process.process_group_id()
        }

        async fn assert_stopped(&self, group: i32) {
            assert!(confirm_process_group_exit(group, Duration::from_secs(2))
                .await
                .is_confirmed());
            assert!(self.pool().slots[0].lock().await.is_none());
        }
    }

    #[tokio::test]
    async fn reuses_workers_with_clean_files_and_restarts_after_auth_changes() {
        let fixture = Fixture::new();
        ensure_private_regular_file(&fixture.auth).unwrap();
        std::fs::write(
            &fixture.auth,
            br#"{"pool-fixture":{"type":"api_key","key":"first"}}"#,
        )
        .unwrap();
        let first = fixture.completed("first").await;
        assert_eq!(fixture.completed("second").await, first);
        assert_eq!(fixture.launches.load(Ordering::SeqCst), 1);
        std::fs::write(
            &fixture.auth,
            br#"{"pool-fixture":{"type":"api_key","key":"other"}}"#,
        )
        .unwrap();
        let second = fixture.completed("first").await;
        assert_ne!(first, second);
        assert!(confirm_process_group_exit(first, Duration::ZERO)
            .await
            .is_confirmed());
        assert_eq!(fixture.launches.load(Ordering::SeqCst), 2);
        fixture.app.shutdown().await.unwrap();
        fixture.assert_stopped(second).await;
        assert!(matches!(
            fixture
                .request("second", Duration::from_secs(1))
                .await
                .0
                .result,
            Err(SupportFailure::CancelledBeforeDispatch)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_pool_refuses_checkout_without_launch_or_execution_timeout() {
        let fixture = Fixture::new();
        let mut slots = Vec::new();
        for slot in &fixture.pool().slots {
            slots.push(slot.lock().await);
        }
        let started = Instant::now();
        let (outcome, reply) = fixture.request("first", Duration::from_millis(10)).await;
        assert!(matches!(
            outcome.result,
            Err(SupportFailure::CancelledBeforeDispatch)
        ));
        assert!(reply.is_err());
        assert!(started.elapsed() >= Duration::from_secs(1));
        assert_eq!(fixture.launches.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_catalog_refresh_restarts_the_worker_before_a_new_model_is_requested() {
        let fixture = Fixture::new();
        let first = fixture.completed("first").await;
        let catalog = fixture.auth.with_file_name("models-store.json");
        ensure_private_regular_file(&catalog).unwrap();
        std::fs::write(&catalog, br#"{"pool-fixture":{"models":["new-model"]}}"#).unwrap();
        let next = fixture.completed("new model").await;
        assert_ne!(next, first);
        assert!(confirm_process_group_exit(first, Duration::ZERO)
            .await
            .is_confirmed());
        assert_eq!(fixture.launches.load(Ordering::SeqCst), 2);
        fixture.app.shutdown().await.unwrap();
        fixture.assert_stopped(next).await;
    }

    #[tokio::test]
    async fn provider_error_and_timeout_both_evict_the_worker() {
        let fixture = Fixture::new();
        let first = fixture.completed("first").await;
        let (outcome, reply) = fixture.request("error", Duration::from_secs(2)).await;
        outcome.result.unwrap();
        outcome.shutdown.unwrap();
        assert_eq!(
            reply.unwrap().reply.disposition,
            ProviderInferenceDisposition::Uncertain
        );
        fixture.assert_stopped(first).await;

        let second = fixture.completed("second").await;
        let (outcome, reply) = fixture.request("stall", Duration::from_millis(30)).await;
        assert!(matches!(outcome.result, Err(SupportFailure::Timeout)));
        assert!(reply.is_err());
        outcome.shutdown.unwrap();
        fixture.assert_stopped(second).await;
        let third = fixture.completed("first").await;
        assert_eq!(fixture.launches.load(Ordering::SeqCst), 3);
        fixture.app.shutdown().await.unwrap();
        fixture.assert_stopped(third).await;
    }

    #[tokio::test]
    async fn idle_expiry_reaps_the_worker_without_another_request() {
        let fixture = Fixture::new();
        let first = fixture.completed("first").await;
        tokio::time::pause();
        tokio::time::advance(IDLE_TTL).await;
        tokio::task::yield_now().await;
        tokio::time::resume();
        fixture.assert_stopped(first).await;
    }

    #[tokio::test]
    async fn app_exit_cancels_active_workers_and_a_request_waiting_for_a_slot() {
        let fixture = Fixture::new();
        let requests = join_all(
            (0..=MAX_WORLD_CALLS).map(|_| fixture.request("stall", Duration::from_secs(30))),
        );
        let quit = async {
            tokio::time::timeout(Duration::from_secs(2), async {
                while fixture.launches.load(Ordering::SeqCst) < MAX_WORLD_CALLS {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            fixture.app.shutdown().await.unwrap();
        };
        let (outcomes, ()) = tokio::join!(requests, quit);
        assert_eq!(fixture.launches.load(Ordering::SeqCst), MAX_WORLD_CALLS);
        for (outcome, reply) in outcomes {
            assert!(matches!(
                outcome.result,
                Err(SupportFailure::Cancelled | SupportFailure::CancelledBeforeDispatch)
            ));
            assert!(reply.is_err());
            outcome.shutdown.unwrap();
        }
        assert_eq!(
            std::fs::read_dir(&fixture.app.artifacts.process_lease_dir)
                .unwrap()
                .count(),
            0
        );
    }
}
