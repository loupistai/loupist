//! Isolated process-death and writer-occupancy probes for the native host tests.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

struct CrashPoint {
    phase: String,
    occurrence: usize,
    observed: AtomicUsize,
}

static POINT: OnceLock<CrashPoint> = OnceLock::new();

pub(crate) fn arm(point: String) {
    let (phase, occurrence) = point
        .split_once('#')
        .map_or((point.as_str(), 1), |(phase, n)| {
            (phase, n.parse::<usize>().expect("valid crash occurrence"))
        });
    assert!(occurrence > 0);
    assert!(
        POINT
            .set(CrashPoint {
                phase: phase.to_owned(),
                occurrence,
                observed: AtomicUsize::new(0),
            })
            .is_ok(),
        "one injected crash per process"
    );
}

pub(crate) fn at(point: &str) {
    if POINT.get().is_some_and(|target| {
        target.phase == point
            && target.observed.fetch_add(1, Ordering::Relaxed) + 1 == target.occurrence
    }) {
        // Deliberately bypass destructors. SQLite and the OS must recover
        // uncommitted pages, descriptors and locks on the next process open.
        std::process::exit(86);
    }
}

// The large-input acceptance test opens its own catalog. Other concurrent
// tests never participate in its intentionally slow file preparation.
pub(crate) struct Sample {
    pub phase: &'static str,
    pub at: std::time::Instant,
    pub reader_started: Option<std::sync::mpsc::Sender<()>>,
}
type Observation = (std::path::PathBuf, std::sync::mpsc::Sender<Sample>);
static MEASUREMENT: std::sync::Mutex<Option<Observation>> = std::sync::Mutex::new(None);

pub(crate) fn measure(store: &crate::store::SqliteStore) -> std::sync::mpsc::Receiver<Sample> {
    let (events, receive) = std::sync::mpsc::channel();
    *MEASUREMENT.lock().unwrap() = Some((store.database_path().unwrap().into(), events));
    receive
}

pub(crate) fn phase(store: &crate::store::SqliteStore, phase: &'static str) {
    let sender = MEASUREMENT
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(catalog, _)| Some(catalog.as_path()) == store.database_path())
        .map(|(_, sender)| sender.clone());
    if let Some(sender) = sender {
        let (started, wait) = std::sync::mpsc::channel();
        sender
            .send(Sample {
                phase,
                at: std::time::Instant::now(),
                reader_started: (phase == "writer").then_some(started),
            })
            .unwrap();
        if phase == "writer" {
            wait.recv_timeout(std::time::Duration::from_secs(5))
                .expect("reader polled the exclusive writer");
        }
        if phase == "prepare" {
            std::thread::sleep(std::time::Duration::from_secs(31));
        }
    }
}
