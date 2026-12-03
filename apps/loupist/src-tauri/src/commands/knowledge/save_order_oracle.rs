//! The save-order oracle (`design-notes/memory-save-concurrency.md`, section 4).
//!
//! Reference, written from the design: a turn is a sequence of units, its
//! setup with its first broker call (U0), each later broker call, and its save.
//! Property P: for any interleaving the real coordinator admits, there is a
//! serial order of all units, each turn's units in order, in which every read
//! returns what it returned, and whose Memory equals the result when each save
//! applies a write with a basis only while that basis is current (otherwise
//! the write is left out and listed on its receipt) and applies a blind write.
//! The reference searches those serial orders.
//!
//! The generator builds a few concurrent turns over a small keyed Memory with
//! revisions; the driver runs them through `RunCoordinator` in a seeded
//! interleaving: registration, setup reads, `begin_chat_tool`, reads inside the
//! call, an `ask_user` park and resume, completion, `queue_chat_save` and
//! `wait_for_chat_save`. A save applies its writes in one step, as the Memory
//! transaction is one SQLite transaction.
//!
//! `LOUPIST_ORACLE_SEEDS` sets the seeds (default 200) and
//! `LOUPIST_ORACLE_SEED` runs one, as in `as_of_oracle`. A failure prints each
//! failing seed with its turns and the interleaving that broke P.
use std::collections::HashSet;

use futures_util::FutureExt;

use super::as_of_oracle::{seeds_with_default, Rng};
use crate::runs::coordinator::{
    with_saves_ignoring_readers, ChatToolAdmission, RunCoordinator, RunKind, RunLease,
    RunRegistration, RunSpec, RunTarget, SavingMessage,
};

const LOUPIST: &str = "loupist-oracle";
const KEYS: usize = 4;
/// What each key stands for in a printed failure; the names are fictional.
const NAMES: [&str; KEYS] = [
    "Source «Kestrel Lojística, relatório anual»",
    "Lens «Mirela Foods SA»",
    "Bot memory «返信は短く»",
    "Principle «Cash flow before earnings»",
];

#[derive(Clone, Debug)]
enum Call {
    Reads(Vec<usize>),
    /// An `ask_user` card: the call parks and resumes, reading nothing.
    Park,
}

#[derive(Clone, Debug)]
struct Write {
    key: usize,
    /// Keys whose last value the written value is computed from.
    from: Vec<usize>,
    /// Whether the write carries the revision of its key as last read (a Lens
    /// digest, a principle revision, Bot memory basis); otherwise it is blind.
    based: bool,
}

#[derive(Clone, Debug)]
struct Turn {
    setup: Vec<usize>,
    calls: Vec<Call>,
    writes: Vec<Write>,
}

impl Turn {
    /// Keys read in each read unit: U0 is setup with the first call.
    fn read_units(&self) -> Vec<Vec<usize>> {
        let mut units = vec![self.setup.clone()];
        for (index, call) in self.calls.iter().enumerate() {
            let reads = match call {
                Call::Reads(keys) => keys.clone(),
                Call::Park => Vec::new(),
            };
            if index == 0 {
                units[0].extend(reads);
            } else {
                units.push(reads);
            }
        }
        units
    }

    fn read_keys(&self) -> Vec<usize> {
        self.read_units().concat()
    }
}

type Memory = [(u64, u32); KEYS];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct Seen {
    key: usize,
    value: u64,
    revision: u32,
}

fn initial_memory() -> Memory {
    std::array::from_fn(|key| (1_000 + key as u64, 0))
}

fn mix(mut hash: u64, value: u64) -> u64 {
    hash ^= value;
    hash.wrapping_mul(0x0100_0000_01b3)
}

/// The writes a turn's save applies, from what the turn saw: (key, value, basis).
fn planned(index: usize, turn: &Turn, seen: &[Seen]) -> Vec<(usize, u64, Option<u32>)> {
    let last = |key: usize| seen.iter().rev().find(|read| read.key == key).copied();
    turn.writes
        .iter()
        .map(|write| {
            let mut value = mix(0xcbf2_9ce4_8422_2325, index as u64 + 1);
            value = mix(value, write.key as u64);
            for key in &write.from {
                value = mix(value, last(*key).map_or(0, |read| read.value));
            }
            let basis = write
                .based
                .then(|| last(write.key).map(|read| read.revision))
                .flatten();
            (write.key, value, basis)
        })
        .collect()
}

/// Applies one save; returns the keys left out because their basis moved.
fn apply(memory: &mut Memory, writes: &[(usize, u64, Option<u32>)], validate: bool) -> Vec<usize> {
    let mut left_out = Vec::new();
    for (key, value, basis) in writes {
        if validate && basis.is_some_and(|basis| memory[*key].1 != basis) {
            left_out.push(*key);
            continue;
        }
        memory[*key] = (*value, memory[*key].1 + 1);
    }
    left_out
}

fn generate(seed: u64) -> Vec<Turn> {
    let mut rng = Rng::new(seed);
    let keys = |rng: &mut Rng, most: usize| -> Vec<usize> {
        (0..rng.below(most + 1)).map(|_| rng.below(KEYS)).collect()
    };
    (0..2 + rng.below(2))
        .map(|_| {
            let setup = keys(&mut rng, 2);
            let calls = (0..rng.below(3))
                .map(|_| {
                    if rng.chance(1, 4) {
                        Call::Park
                    } else {
                        let mut reads = keys(&mut rng, 1);
                        reads.push(rng.below(KEYS));
                        Call::Reads(reads)
                    }
                })
                .collect::<Vec<_>>();
            let mut turn = Turn {
                setup,
                calls,
                writes: Vec::new(),
            };
            let read = turn.read_keys();
            turn.writes = (0..rng.below(3))
                .map(|_| {
                    let key = rng.below(KEYS);
                    let from = read
                        .iter()
                        .copied()
                        .filter(|_| rng.chance(1, 2))
                        .collect::<Vec<_>>();
                    Write {
                        key,
                        from,
                        based: read.contains(&key) && rng.chance(3, 4),
                    }
                })
                .collect();
            turn
        })
        .collect()
}

fn describe(turns: &[Turn]) -> String {
    let mut text = String::new();
    for (index, turn) in turns.iter().enumerate() {
        text.push_str(&format!(
            "turn {index}: setup reads {:?}; calls {:?}; writes {:?}\n",
            turn.setup, turn.calls, turn.writes
        ));
    }
    for (key, name) in NAMES.iter().enumerate() {
        text.push_str(&format!("key {key}: {name}\n"));
    }
    text
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Register,
    SetupRead(usize),
    Begin,
    Read(usize),
    Park,
    Resume,
    End,
    Claim,
    Retry,
    Queue,
    Save,
}

fn program(turn: &Turn, retry: bool) -> Vec<Step> {
    let mut steps = vec![Step::Register];
    steps.extend(turn.setup.iter().map(|key| Step::SetupRead(*key)));
    for call in &turn.calls {
        steps.push(Step::Begin);
        match call {
            Call::Reads(keys) => steps.extend(keys.iter().map(|key| Step::Read(*key))),
            Call::Park => steps.extend([Step::Park, Step::Resume]),
        }
        steps.push(Step::End);
    }
    steps.push(Step::Claim);
    if retry {
        steps.push(Step::Retry);
    }
    steps.extend([Step::Queue, Step::Save]);
    steps
}

/// What one interleaving produced.
struct Actual {
    memory: Memory,
    /// Per turn, per read unit, what each read returned.
    seen: Vec<Vec<Vec<Seen>>>,
    left_out: Vec<Vec<usize>>,
    /// A save committed while another turn had made its first call, had no
    /// call open (parked or not) and had not completed: the interleaving
    /// step (a) adds.
    committed_mid_turn: bool,
    trace: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Variant {
    /// The coordinator as it is, with saves that revalidate their basis.
    Coordinator,
    /// A save that does not wait and does not revalidate.
    NoWaitNoCheck,
}

struct Running {
    registration: Option<RunRegistration>,
    retry: Option<RunLease>,
    admission: Option<ChatToolAdmission>,
    pc: usize,
    call: usize,
    called: bool,
}

fn run_id(index: usize) -> String {
    format!("turn-{index}")
}

async fn drive(turns: &[Turn], seed: u64, variant: Variant) -> Result<Actual, String> {
    let coordinator = RunCoordinator::default();
    let programs = turns
        .iter()
        .enumerate()
        .map(|(index, turn)| program(turn, index == seed as usize % turns.len()))
        .collect::<Vec<_>>();
    let mut running = turns
        .iter()
        .map(|_| Running {
            registration: None,
            retry: None,
            admission: None,
            pc: 0,
            call: 0,
            called: false,
        })
        .collect::<Vec<_>>();
    let mut actual = Actual {
        memory: initial_memory(),
        seen: turns
            .iter()
            .map(|turn| vec![Vec::new(); turn.read_units().len()])
            .collect(),
        left_out: vec![Vec::new(); turns.len()],
        committed_mid_turn: false,
        trace: Vec::new(),
    };
    let mut rng = Rng::new(seed ^ 0x5a5a_5a5a);
    loop {
        let mut order = (0..turns.len())
            .filter(|index| running[*index].pc < programs[*index].len())
            .collect::<Vec<_>>();
        if order.is_empty() {
            return Ok(actual);
        }
        rng.shuffle(&mut order);
        let mut progressed = false;
        for index in order {
            let step = programs[index][running[index].pc];
            let id = if running[index].retry.is_some() {
                format!("retry-{index}")
            } else {
                run_id(index)
            };
            let done = match step {
                Step::Register => match coordinator.register(
                    RunSpec {
                        run_id: id.clone(),
                        loupist_id: LOUPIST.into(),
                        kind: RunKind::Chat,
                        target: RunTarget::ChatThread(format!("chat-{index}")),
                    },
                    || Ok(()),
                ) {
                    Ok(registration) => {
                        running[index].registration = Some(registration);
                        true
                    }
                    Err(_) => false,
                },
                Step::SetupRead(key) | Step::Read(key) => {
                    let (value, revision) = actual.memory[key];
                    let unit = if step == Step::Read(key) {
                        running[index].call
                    } else {
                        0
                    };
                    actual.seen[index][unit].push(Seen {
                        key,
                        value,
                        revision,
                    });
                    true
                }
                Step::Begin => match coordinator.begin_chat_tool(&id).now_or_never() {
                    Some(Ok(admission)) => {
                        running[index].admission = Some(admission);
                        running[index].called = true;
                        true
                    }
                    Some(Err(error)) => return Err(format!("{id} call refused: {error:?}")),
                    None => false,
                },
                Step::Park => {
                    running[index].admission.as_mut().expect("in a call").park();
                    true
                }
                Step::Resume => {
                    let admission = running[index].admission.as_mut().expect("in a call");
                    match admission.resume().now_or_never() {
                        Some(Ok(())) => true,
                        Some(Err(error)) => return Err(format!("{id} resume refused: {error:?}")),
                        None => false,
                    }
                }
                Step::End => {
                    running[index].admission = None;
                    running[index].call += 1;
                    true
                }
                Step::Claim => coordinator
                    .claim_completion(&id, RunKind::Chat)
                    .map_err(|error| format!("{id} claim: {error:?}"))?,
                Step::Retry => {
                    // The answer was checkpointed; a restart releases the old
                    // run. Replay retains the reads this turn actually saw.
                    running[index].registration.take();
                    let reply = SavingMessage {
                        thread_id: format!("chat-{index}"),
                        message_id: format!("reply-{index}"),
                        reviewed: Vec::new(),
                        leaving: Default::default(),
                    };
                    running[index].retry = coordinator
                        .prepare_stored_save(
                            LOUPIST,
                            &format!("retry-{index}"),
                            reply,
                            true,
                            || Ok(()),
                        )
                        .map_err(|error| format!("{id} retry: {error:?}"))?;
                    running[index].retry.is_some()
                }
                Step::Queue => {
                    if running[index].retry.is_some() {
                        coordinator.queue_prepared_save(&id)
                    } else {
                        coordinator.queue_chat_save(&id, None)
                    }
                    .map_err(|error| format!("{id} queue: {error:?}"))?;
                    true
                }
                Step::Save => match coordinator.wait_for_chat_save(&id, |_| {}).now_or_never() {
                    Some(Ok(None)) => {
                        let seen = actual.seen[index].concat();
                        let writes = planned(index, &turns[index], &seen);
                        actual.left_out[index] =
                            apply(&mut actual.memory, &writes, variant == Variant::Coordinator);
                        actual.committed_mid_turn |=
                            running.iter().enumerate().any(|(other, run)| {
                                other != index
                                    && run.called
                                    && run.admission.is_none()
                                    && !programs[other][..run.pc].contains(&Step::Claim)
                            });
                        coordinator.finish_chat_save(&id);
                        running[index].registration = None;
                        running[index].retry = None;
                        true
                    }
                    Some(Ok(Some(reason))) => return Err(format!("{id} save skipped: {reason:?}")),
                    Some(Err(error)) => return Err(format!("{id} save: {error:?}")),
                    None => false,
                },
            };
            if done {
                actual.trace.push(format!("{id} {step:?}"));
                running[index].pc += 1;
                progressed = true;
                break;
            }
        }
        if !progressed {
            return Err(format!(
                "no turn can move after: {}",
                actual.trace.join(", ")
            ));
        }
    }
}

/// Whether some serial order of the turns' units reproduces `actual`.
fn reference_admits(turns: &[Turn], actual: &Actual) -> bool {
    type State = (Vec<usize>, Memory, Vec<Option<Vec<usize>>>);
    let units = turns
        .iter()
        .map(|turn| turn.read_units().len() + 1)
        .collect::<Vec<_>>();
    let mut stack: Vec<State> = vec![(
        vec![0; turns.len()],
        initial_memory(),
        vec![None; turns.len()],
    )];
    let mut visited = HashSet::new();
    while let Some(state) = stack.pop() {
        if !visited.insert(state.clone()) {
            continue;
        }
        let (pcs, memory, left) = &state;
        if pcs.iter().zip(&units).all(|(pc, count)| pc == count) {
            if *memory == actual.memory
                && left
                    .iter()
                    .zip(&actual.left_out)
                    .all(|(reference, actual)| reference.as_ref() == Some(actual))
            {
                return true;
            }
            continue;
        }
        for (index, turn) in turns.iter().enumerate() {
            let pc = pcs[index];
            if pc == units[index] {
                continue;
            }
            let mut next = state.clone();
            next.0[index] += 1;
            if pc + 1 < units[index] {
                let reads_match = actual.seen[index][pc]
                    .iter()
                    .all(|read| memory[read.key] == (read.value, read.revision));
                if !reads_match {
                    continue;
                }
            } else {
                let seen = actual.seen[index].concat();
                next.2[index] = Some(apply(&mut next.1, &planned(index, turn, &seen), true));
            }
            stack.push(next);
        }
    }
    false
}

/// Runs one seed: the turns, one interleaving, and the reference search.
fn check(seed: u64, variant: Variant) -> Result<bool, String> {
    let turns = generate(seed);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("runtime");
    let run = || runtime.block_on(drive(&turns, seed, variant));
    let actual = match variant {
        Variant::Coordinator => run(),
        Variant::NoWaitNoCheck => with_saves_ignoring_readers(run),
    }
    .map_err(|error| format!("{error}\n{}", describe(&turns)))?;
    if reference_admits(&turns, &actual) {
        Ok(actual.committed_mid_turn)
    } else {
        Err(format!(
            "no serial order of units reproduces this run\n{}memory {:?}\nleft out {:?}\nseen {:?}\ninterleaving: {}",
            describe(&turns),
            actual.memory,
            actual.left_out,
            actual.seen,
            actual.trace.join(", ")
        ))
    }
}

struct Outcome {
    failures: Vec<(u64, String)>,
    mid_turn_commits: usize,
}

fn run_seeds(variant: Variant) -> Outcome {
    let mut outcome = Outcome {
        failures: Vec::new(),
        mid_turn_commits: 0,
    };
    for seed in seeds_with_default("save-order", 200) {
        match check(seed, variant) {
            Ok(mid_turn) => outcome.mid_turn_commits += usize::from(mid_turn),
            Err(message) => outcome.failures.push((seed, message)),
        }
    }
    outcome
}

fn report(failures: &[(u64, String)]) -> String {
    let seeds = failures
        .iter()
        .map(|(seed, _)| seed.to_string())
        .collect::<Vec<_>>();
    let mut text = format!("{} failing seeds: {}\n", failures.len(), seeds.join(" "));
    for (seed, message) in failures.iter().take(3) {
        text.push_str(&format!(
            "--- seed {seed} (LOUPIST_ORACLE_SEED={seed})\n{message}\n"
        ));
    }
    text
}

#[test]
fn p_every_interleaving_the_coordinator_admits_is_a_serial_order_of_units() {
    let outcome = run_seeds(Variant::Coordinator);
    assert!(outcome.failures.is_empty(), "{}", report(&outcome.failures));
    // Step (a): a save no longer waits for a turn that waits on the model, so
    // some runs commit a save between another turn's broker calls.
    assert!(
        outcome.mid_turn_commits > 0,
        "no save committed while another turn was between its calls"
    );
}

#[test]
fn a_save_that_neither_waits_nor_revalidates_breaks_p_with_a_printed_seed() {
    let outcome = run_seeds(Variant::NoWaitNoCheck);
    eprintln!("{}", report(&outcome.failures));
    assert!(
        !outcome.failures.is_empty(),
        "the oracle cannot tell a save that ignores readers and bases from the coordinator"
    );
}

#[test]
fn the_reference_rejects_a_torn_read_and_a_lost_update() {
    // Turn 0 reads key 1 twice in one call around turn 1's save of key 1.
    let turns = vec![
        Turn {
            setup: Vec::new(),
            calls: vec![Call::Reads(vec![1, 1])],
            writes: Vec::new(),
        },
        Turn {
            setup: vec![1],
            calls: Vec::new(),
            writes: vec![Write {
                key: 1,
                from: Vec::new(),
                based: true,
            }],
        },
    ];
    let mut memory = initial_memory();
    let before = memory[1];
    let writes = planned(
        1,
        &turns[1],
        &[Seen {
            key: 1,
            value: before.0,
            revision: before.1,
        }],
    );
    apply(&mut memory, &writes, true);
    let torn = Actual {
        memory,
        seen: vec![
            vec![vec![
                Seen {
                    key: 1,
                    value: before.0,
                    revision: before.1,
                },
                Seen {
                    key: 1,
                    value: memory[1].0,
                    revision: memory[1].1,
                },
            ]],
            vec![vec![Seen {
                key: 1,
                value: before.0,
                revision: before.1,
            }]],
        ],
        left_out: vec![Vec::new(), Vec::new()],
        committed_mid_turn: false,
        trace: Vec::new(),
    };
    assert!(!reference_admits(&turns, &torn));
    // The same reads, one before and one after the save, in two calls are allowed.
    let split = vec![
        Turn {
            calls: vec![Call::Reads(vec![1]), Call::Reads(vec![1])],
            ..turns[0].clone()
        },
        turns[1].clone(),
    ];
    let mut allowed = torn;
    allowed.seen[0] = vec![vec![allowed.seen[0][0][0]], vec![allowed.seen[0][0][1]]];
    assert!(reference_admits(&split, &allowed));
    // Two turns read key 1 at one revision and both write it on that basis.
    // Applying both is a lost update; leaving the second out is P.
    let both = vec![turns[1].clone(), turns[1].clone()];
    let first = Seen {
        key: 1,
        value: before.0,
        revision: before.1,
    };
    let mut overwritten = initial_memory();
    for (index, turn) in both.iter().enumerate() {
        apply(&mut overwritten, &planned(index, turn, &[first]), false);
    }
    let lost = Actual {
        memory: overwritten,
        seen: vec![vec![vec![first]], vec![vec![first]]],
        left_out: vec![Vec::new(), Vec::new()],
        committed_mid_turn: false,
        trace: Vec::new(),
    };
    assert!(!reference_admits(&both, &lost));
    let mut kept = initial_memory();
    apply(&mut kept, &planned(0, &both[0], &[first]), true);
    let validated = Actual {
        memory: kept,
        left_out: vec![Vec::new(), vec![1]],
        ..lost
    };
    assert!(reference_admits(&both, &validated));
}
