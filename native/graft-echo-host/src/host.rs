//! The protocol state machine. Echo owns the history: a `submit` becomes one
//! generated mutation whose acceptance is appended to the namespace WAL with
//! the occurrence binding (B1' T6), so `admitted` is sent only after the WAL
//! acknowledged it and `committed` only after the scheduler applied it. The
//! occurrence index here is rebuilt from the WAL after a restart by T7.

use crate::frame::{Line, LineReader};
use crate::generated::contract::__echo_wesley_generated::RecordOccurrenceVars;
use crate::package::{Posture, RecoveredOccurrence, RecoveryRefused, Registered, Settlement};
use crate::protocol::{
    has_unsafe_integer, recover_request_id, request_id, valid_request, KINDS, PROTOCOL,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub const BINARY: &str = concat!("graft-echo-host ", env!("CARGO_PKG_VERSION"));
pub const ECHO_PIN: &str = "d1701c13";
const BASE_CONTEXT: &str = "main";

#[derive(Clone)]
pub struct Limits {
    pub max_frame_bytes: usize,
    pub max_requests_in_flight: usize,
    pub max_queued_responses: usize,
    pub max_response_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_frame_bytes: 1_048_576,
            max_requests_in_flight: 16,
            max_queued_responses: 64,
            max_response_bytes: 4_194_304,
        }
    }
}

#[derive(Clone, Default)]
pub struct Faults {
    pub held: Vec<String>,
    pub deferred: Vec<String>,
    pub indeterminate: Vec<String>,
    pub oversize_response: Vec<String>,
    /// `(point, operation)`: the host aborts when a submission reaches the point.
    pub crash: Vec<(String, String)>,
}

#[derive(Clone)]
pub struct Config {
    pub limits: Limits,
    pub indexer: bool,
    pub binary: String,
    pub echo_pin: String,
    pub package: String,
    pub faults: Faults,
    pub effects_file: Option<String>,
    /// Directory of the namespace WAL; absent means a WAL in memory.
    pub wal_dir: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            indexer: false,
            binary: BINARY.to_string(),
            echo_pin: ECHO_PIN.to_string(),
            package: String::new(),
            faults: Faults::default(),
            effects_file: None,
            wal_dir: None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Stage {
    Admitted,
    Committed,
    Rejected,
    Deferred,
    Indeterminate,
}

impl Stage {
    fn name(self) -> &'static str {
        match self {
            Stage::Admitted => "admitted",
            Stage::Committed => "committed",
            Stage::Rejected => "refused",
            Stage::Deferred => "deferred",
            Stage::Indeterminate => "indeterminate",
        }
    }
}

struct Record {
    binding: String,
    stage: Stage,
}

#[cfg_attr(not(feature = "test-hooks"), allow(dead_code))]
struct Held {
    request_id: u64,
    occurrence_id: String,
    submission: warp_core::Hash,
}

pub struct Host {
    config: Config,
    registered: Registered,
    reader: LineReader,
    queue: Vec<Vec<u8>>,
    occurrences: HashMap<String, Record>,
    held: Vec<Held>,
    in_flight: HashSet<u64>,
    effects: u64,
    /// Diagnostics for stderr; outcome names only, never request content.
    pub diagnostics: Vec<String>,
}

#[derive(Default)]
struct Frame {
    request_id: u64,
    stage: &'static str,
    last: bool,
    occurrence: Option<String>,
    code: Option<&'static str>,
    resource: Option<&'static str>,
    reason: Option<&'static str>,
    body: Option<Value>,
}

impl Host {
    pub fn new(config: Config, registered: Registered) -> Self {
        let reader = LineReader::new(config.limits.max_frame_bytes);
        Self {
            config,
            registered,
            reader,
            queue: Vec::new(),
            occurrences: HashMap::new(),
            held: Vec::new(),
            in_flight: HashSet::new(),
            effects: 0,
            diagnostics: Vec::new(),
        }
    }

    /// Rebuilds the occurrence index from the recovered WAL before any frame is
    /// read. A pending submission is re-admitted and settled once through the
    /// path a live submission takes; an outcome Echo cannot interpret is
    /// `indeterminate`. The effect count becomes the number of committed
    /// occurrence nodes, so it describes history rather than this process.
    pub fn recover(&mut self) -> Result<(), RecoveryRefused> {
        let recovered = self.registered.recovered()?;
        self.restore(recovered)
    }

    fn restore(&mut self, recovered: Vec<RecoveredOccurrence>) -> Result<(), RecoveryRefused> {
        for found in recovered {
            let id = found.vars.occurrenceId.clone();
            let key = json!([
                found.vars.repository,
                found.vars.context,
                found.vars.operation,
                found.vars.basis,
                found.vars.inputDigest
            ])
            .to_string();
            if self.occurrences.contains_key(&id) {
                return Err(RecoveryRefused);
            }
            let stage = match found.posture {
                Posture::Applied => Stage::Committed,
                Posture::Rejected => Stage::Rejected,
                Posture::Unknown => Stage::Indeterminate,
                Posture::Pending => match self.registered.settle(found.submission) {
                    Settlement::Applied => Stage::Committed,
                    Settlement::Rejected => Stage::Rejected,
                    Settlement::Undecided => Stage::Indeterminate,
                },
            };
            self.occurrences.insert(
                id,
                Record {
                    binding: key,
                    stage,
                },
            );
        }
        self.effects = self.registered.occurrence_nodes() as u64;
        if self.effects > 0 {
            self.write_effects();
        }
        Ok(())
    }

    /// Feeds stdin bytes and queues the responses they produce.
    pub fn feed(&mut self, bytes: &[u8]) {
        let mut lines = Vec::new();
        self.reader.push(bytes, &mut lines);
        for line in lines {
            match line {
                Line::Oversized { head } => {
                    self.refuse(recover_request_id(&head), "frame-too-large", None, None)
                }
                Line::Frame { bytes, head } => self.handle_line(&bytes, &head),
            }
        }
    }

    /// Takes the responses queued since the last call.
    pub fn take_output(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.queue)
    }

    fn handle_line(&mut self, line: &[u8], head: &[u8]) {
        let parsed = std::str::from_utf8(line)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(text).ok());
        let Some(parsed) = parsed else {
            self.refuse(recover_request_id(head), "malformed", None, None);
            return;
        };
        let Value::Object(request) = parsed else {
            self.refuse(0, "malformed", None, None);
            return;
        };
        let id = request_id(request.get("requestId")).unwrap_or(0);
        if let Some(Value::String(protocol)) = request.get("protocol") {
            if protocol != PROTOCOL && id != 0 {
                self.refuse(id, "protocol-mismatch", None, None);
                return;
            }
        }
        if let Some(Value::String(kind)) = request.get("kind") {
            if !KINDS.contains(&kind.as_str()) && id != 0 {
                self.refuse(id, "unknown-kind", None, None);
                return;
            }
        }
        if !valid_request(&request) || request.get("body").is_some_and(has_unsafe_integer) {
            self.refuse(id, "malformed", None, None);
            return;
        }
        self.dispatch(id, &request);
    }

    fn dispatch(&mut self, id: u64, request: &Map<String, Value>) {
        if self.in_flight.contains(&id) {
            self.refuse(id, "duplicate-request", None, None);
            return;
        }
        if self.queue.len() >= self.config.limits.max_queued_responses {
            self.refuse(id, "exhausted", Some("queuedResponses"), None);
            return;
        }
        let empty = Map::new();
        let occurrence = match request.get("occurrence") {
            Some(Value::Object(map)) => map,
            _ => &empty,
        };
        match request.get("kind").and_then(Value::as_str) {
            Some("hello") => {
                let l = &self.config.limits;
                let body = json!({
                    "protocol": PROTOCOL,
                    "binary": self.config.binary,
                    "echoPin": self.config.echo_pin,
                    "package": self.config.package,
                    "limits": {
                        "maxFrameBytes": l.max_frame_bytes,
                        "maxRequestsInFlight": l.max_requests_in_flight,
                        "maxQueuedResponses": l.max_queued_responses,
                        "maxResponseBytes": l.max_response_bytes,
                    },
                });
                self.emit(Frame {
                    request_id: id,
                    stage: "settled",
                    last: true,
                    body: Some(body),
                    ..Frame::default()
                });
            }
            Some("status") => self.status(id, text(occurrence, "id")),
            Some("submit") => self.submit(id, occurrence),
            _ => self.refuse(id, "unknown-kind", None, None),
        }
    }

    fn status(&mut self, id: u64, occurrence_id: String) {
        let Some(record) = self.occurrences.get(&occurrence_id) else {
            let body = json!({ "known": false });
            self.emit(Frame {
                request_id: id,
                stage: "settled",
                last: true,
                occurrence: Some(occurrence_id),
                body: Some(body),
                ..Frame::default()
            });
            return;
        };
        // A request that has not settled is reported as unknown, never as an effect.
        let stage = if record.stage == Stage::Admitted {
            Stage::Indeterminate
        } else {
            record.stage
        };
        self.terminal(id, occurrence_id, stage, json!({ "known": true }));
    }

    /// The final frame for an occurrence at `stage`, with the field its stage requires.
    fn terminal(&mut self, id: u64, occurrence_id: String, stage: Stage, body: Value) {
        self.emit(Frame {
            request_id: id,
            stage: stage.name(),
            last: true,
            occurrence: Some(occurrence_id),
            code: (stage == Stage::Rejected).then_some("rejected"),
            reason: (stage == Stage::Deferred).then_some("deferred by fault plan"),
            body: Some(body),
            ..Frame::default()
        });
    }

    fn submit(&mut self, id: u64, occurrence: &Map<String, Value>) {
        let occurrence_id = text(occurrence, "id");
        let operation = text(occurrence, "operation");
        let context = text(occurrence, "context");
        let key = binding_key(occurrence);
        if let Some(existing) = self.occurrences.get(&occurrence_id) {
            if existing.binding != key {
                self.refuse(id, "occurrence-conflict", None, Some(occurrence_id));
                return;
            }
            let stage = if existing.stage == Stage::Admitted {
                Stage::Indeterminate
            } else {
                existing.stage
            };
            self.terminal(id, occurrence_id, stage, json!({}));
            return;
        }
        if !self.config.indexer && context == BASE_CONTEXT {
            self.refuse(id, "unauthorized", None, Some(occurrence_id));
            return;
        }
        if context != BASE_CONTEXT {
            self.refuse(id, "unsupported", None, Some(occurrence_id));
            return;
        }
        if self.in_flight.len() >= self.config.limits.max_requests_in_flight {
            self.refuse(
                id,
                "exhausted",
                Some("requestsInFlight"),
                Some(occurrence_id),
            );
            return;
        }
        let progress = |stage: &'static str| Frame {
            request_id: id,
            stage,
            occurrence: Some(occurrence_id.clone()),
            body: Some(json!({})),
            ..Frame::default()
        };
        self.emit(progress("received"));
        let faults = self.config.faults.clone();
        if faults.oversize_response.contains(&operation) {
            self.refuse(id, "exhausted", Some("responseBytes"), Some(occurrence_id));
            return;
        }
        let vars = RecordOccurrenceVars {
            occurrenceId: occurrence_id.clone(),
            repository: text(occurrence, "repository"),
            context,
            operation: operation.clone(),
            basis: occurrence
                .get("basis")
                .and_then(Value::as_str)
                .map(str::to_string),
            inputDigest: text(occurrence, "inputDigest"),
        };
        let finish = |stage: &'static str| Frame {
            last: true,
            ..progress(stage)
        };
        self.crash_point("before-admission", &operation);
        let submission = match self.registered.admit(&vars) {
            Ok(submission) => submission,
            Err(_) => {
                // Whether the WAL holds the record is unknown: never guessed.
                self.occurrences.insert(
                    occurrence_id.clone(),
                    Record {
                        binding: key,
                        stage: Stage::Indeterminate,
                    },
                );
                self.emit(finish("indeterminate"));
                return;
            }
        };
        self.occurrences.insert(
            occurrence_id.clone(),
            Record {
                binding: key,
                stage: Stage::Admitted,
            },
        );
        self.emit(progress("admitted"));
        self.crash_point("after-admission", &operation);
        if faults.held.contains(&operation) {
            self.in_flight.insert(id);
            self.held.push(Held {
                request_id: id,
                occurrence_id,
                submission,
            });
        } else if faults.deferred.contains(&operation) {
            self.set_stage(&occurrence_id, Stage::Deferred);
            self.emit(Frame {
                reason: Some("deferred by fault plan"),
                ..finish("deferred")
            });
        } else if faults.indeterminate.contains(&operation) {
            self.set_stage(&occurrence_id, Stage::Indeterminate);
            self.emit(finish("indeterminate"));
        } else {
            self.settle(id, occurrence_id, submission);
            self.crash_point("after-commit", &operation);
        }
    }

    /// Ticks an admitted submission and reports the decision as the final frame.
    fn settle(&mut self, id: u64, occurrence_id: String, submission: warp_core::Hash) {
        let stage = match self.registered.settle(submission) {
            Settlement::Applied => {
                self.count_effect();
                Stage::Committed
            }
            Settlement::Rejected => Stage::Rejected,
            Settlement::Undecided => Stage::Indeterminate,
        };
        self.set_stage(&occurrence_id, stage);
        self.terminal(id, occurrence_id, stage, json!({}));
    }

    fn set_stage(&mut self, occurrence_id: &str, stage: Stage) {
        if let Some(record) = self.occurrences.get_mut(occurrence_id) {
            record.stage = stage;
        }
    }

    fn count_effect(&mut self) {
        self.effects += 1;
        self.write_effects();
    }

    fn write_effects(&self) {
        if let Some(path) = &self.config.effects_file {
            // Written before the terminal frame is queued, so a client that has
            // read the frame always sees the effect counted.
            let _ = std::fs::write(path, self.effects.to_string());
        }
    }

    /// Test seam: a deterministic crash. A default build never crashes here.
    fn crash_point(&self, point: &str, operation: &str) {
        #[cfg(feature = "test-hooks")]
        if self
            .config
            .faults
            .crash
            .iter()
            .any(|(p, o)| p == point && o == operation)
        {
            std::process::abort();
        }
        #[cfg(not(feature = "test-hooks"))]
        let _ = (point, operation);
    }

    /// Lets held operations settle (test hook; a default build never holds).
    #[cfg_attr(not(feature = "test-hooks"), allow(dead_code))]
    pub fn release(&mut self) {
        for held in std::mem::take(&mut self.held) {
            if !self.occurrences.contains_key(&held.occurrence_id) {
                continue;
            }
            self.in_flight.remove(&held.request_id);
            self.settle(held.request_id, held.occurrence_id, held.submission);
        }
    }

    /// Refusals are typed outcomes: they are never dropped, even past the queue limit.
    fn refuse(
        &mut self,
        request_id: u64,
        code: &'static str,
        resource: Option<&'static str>,
        occurrence: Option<String>,
    ) {
        self.diagnostics.push(format!("refused code={code}\n"));
        self.emit(Frame {
            request_id,
            stage: "refused",
            last: true,
            occurrence,
            code: Some(code),
            resource,
            body: Some(json!({})),
            ..Frame::default()
        });
    }

    fn emit(&mut self, frame: Frame) {
        let mut out = Map::new();
        out.insert("protocol".into(), json!(PROTOCOL));
        out.insert("requestId".into(), json!(frame.request_id));
        out.insert("stage".into(), json!(frame.stage));
        out.insert("final".into(), json!(frame.last));
        if let Some(id) = frame.occurrence {
            out.insert("occurrence".into(), json!({ "id": id }));
        }
        if let Some(code) = frame.code {
            out.insert("code".into(), json!(code));
        }
        if let Some(resource) = frame.resource {
            out.insert("resource".into(), json!(resource));
        }
        if let Some(reason) = frame.reason {
            out.insert("reason".into(), json!(reason));
        }
        out.insert("body".into(), frame.body.unwrap_or_else(|| json!({})));
        let mut line = serde_json::to_vec(&Value::Object(out)).unwrap_or_default();
        line.push(b'\n');
        self.queue.push(line);
    }
}

fn text(map: &Map<String, Value>, key: &str) -> String {
    map.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn binding_key(occurrence: &Map<String, Value>) -> String {
    let field = |name: &str| occurrence.get(name).cloned().unwrap_or(Value::Null);
    json!([
        field("repository"),
        field("context"),
        field("operation"),
        field("basis"),
        field("inputDigest")
    ])
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::package::{register, Storage};

    fn found(id: &str, posture: Posture) -> RecoveredOccurrence {
        RecoveredOccurrence {
            vars: RecordOccurrenceVars {
                occurrenceId: id.into(),
                repository: "repo".into(),
                context: "ctx".into(),
                operation: "op".into(),
                basis: None,
                inputDigest: "d".repeat(64),
            },
            submission: [0u8; 32],
            posture,
        }
    }

    fn host() -> Host {
        let registered = register(false, Storage::Memory).expect("registers");
        Host::new(Config::default(), registered)
    }

    #[test]
    fn an_outcome_echo_cannot_interpret_recovers_as_indeterminate() {
        let mut h = host();
        h.restore(vec![found("occ-a", Posture::Unknown)])
            .expect("restores");
        assert_eq!(h.occurrences["occ-a"].stage, Stage::Indeterminate);
    }

    #[test]
    fn a_repeated_occurrence_id_refuses_recovery() {
        let mut h = host();
        let refused = h.restore(vec![
            found("occ-b", Posture::Applied),
            found("occ-b", Posture::Applied),
        ]);
        assert_eq!(refused, Err(RecoveryRefused));
    }
}
