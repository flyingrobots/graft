//! The package registration path (B1' T4, M03 scope).
//!
//! This is the only host module that imports Echo. It installs the
//! Wesley-generated package through `TrustedRuntimeHost::register_contract_package`,
//! which is why `warp-core` is built with `native_rule_bootstrap`. The host
//! writes no rule, handler or observer of its own; the package carries none.

use echo_registry_api::ContractArtifactVerificationPolicy;
use warp_core::{
    make_head_id, make_intent_kind, make_node_id, make_type_id, AtomPayload, AttachmentKey,
    AttachmentValue, ContractMutationHandler, ContractPackageIdentity, EngineBuilder,
    ExecutionGraphView, Footprint, GraphStore, GraphView, InboxPolicy, IngressEnvelope,
    IngressPayload, IngressTarget, InstalledContractPackage, IntentOutcome, NodeId, NodeKey,
    NodeRecord, PlaybackMode, SchedulerKind, TickDelta, TrustedRuntimeHost,
    TrustedRuntimeWalConfig, WarpOp, WorldlineId, WorldlineRuntime, WorldlineState, WriterHead,
    WriterHeadKey,
};

use crate::generated::contract::__echo_wesley_generated::{
    encode_record_occurrence_vars, pack_record_occurrence_intent, record_occurrence_contract_rule,
    record_occurrence_contract_runtime_ingress_footprint, record_occurrence_contract_vars,
    RecordOccurrenceVars,
};
use crate::generated::contract::{
    CODEC_ID, CONTRACT_HOST_HELPER_API_VERSION, ECHO_CONTRACT_ABI_VERSION,
    GENERATED_RUST_ARTIFACT_HASH, REGISTRY, REGISTRY_VERSION, SCHEMA_SHA256,
    WESLEY_GENERATOR_VERSION,
};

const PACKAGE_NAME: &str = "graft-host-package";
const PACKAGE_VERSION: &str = "0.1.0";

/// Why the host cannot start: the package did not verify, or the WAL could not
/// be recovered. They are told apart so an operator knows which to repair, and
/// neither carries Echo's message.
#[derive(Debug, PartialEq, Eq)]
pub enum StartRefused {
    Package,
    Recovery,
}

/// The WAL holds a submission record the host cannot read as an occurrence.
#[derive(Debug, PartialEq, Eq)]
pub struct RecoveryRefused;

/// What Echo's recovery says happened to a recovered submission.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Posture {
    /// Accepted, with no decision: the host re-admits it.
    Pending,
    Applied,
    Rejected,
    /// Echo cannot interpret the outcome evidence.
    Unknown,
}

/// One occurrence the WAL held at startup.
pub struct RecoveredOccurrence {
    pub vars: RecordOccurrenceVars,
    pub submission: warp_core::Hash,
    pub posture: Posture,
}

/// Where the namespace WAL lives.
pub enum Storage {
    /// Nothing survives the process.
    Memory,
    /// A filesystem WAL under this directory (created if absent).
    Directory(std::path::PathBuf),
}

/// How an admitted occurrence ended in Echo.
#[derive(Debug, PartialEq, Eq)]
pub enum Settlement {
    /// The scheduler tick applied the mutation.
    Applied,
    /// The tick decided the mutation and did not apply it.
    Rejected,
    /// Echo gave no decision (a scheduler or WAL error).
    Undecided,
}

/// An occurrence's mutation was not made durable. It may still be.
#[derive(Debug, PartialEq, Eq)]
pub struct AdmissionFailed;

/// The installed package, owning the runtime host it was registered into.
pub struct Registered {
    host: TrustedRuntimeHost,
    identity: String,
    worldline: WorldlineId,
}

type Submission = warp_core::Hash;

impl Registered {
    /// `name@version+artifact-hash`, taken from the record Echo kept.
    pub fn identity(&self) -> &str {
        &self.identity
    }

    /// Makes the occurrence's generated mutation durable. Echo returns only
    /// after the WAL acknowledged the acceptance transaction that holds the
    /// binding, so a returned submission is `admitted`.
    pub fn admit(&mut self, vars: &RecordOccurrenceVars) -> Result<Submission, AdmissionFailed> {
        let bytes = pack_record_occurrence_intent(vars).map_err(|_| AdmissionFailed)?;
        let envelope = IngressEnvelope::local_intent(
            IngressTarget::DefaultWriter {
                worldline_id: self.worldline,
            },
            make_intent_kind("echo.intent/eint-v1"),
            bytes,
        );
        let handle = self
            .host
            .app()
            .submit_intent_with_runtime_wal_ack(envelope)
            .map_err(|_| AdmissionFailed)?;
        Ok(handle.submission_id)
    }

    /// Every occurrence the recovered WAL holds, in submission order. A record
    /// that is not a well-formed occurrence mutation refuses the whole recovery:
    /// a history the host cannot read is never partly served.
    pub fn recovered(&self) -> Result<Vec<RecoveredOccurrence>, RecoveryRefused> {
        let runtime = self.host.runtime();
        let mut found = Vec::new();
        for record in runtime.witnessed_submission_replay_records() {
            let envelope = runtime
                .witnessed_submission_envelope(&record.submission_id)
                .ok_or(RecoveryRefused)?;
            let IngressPayload::LocalIntent { intent_bytes, .. } = envelope.payload();
            let (op, vars) =
                echo_wasm_abi::unpack_intent_v1(intent_bytes).map_err(|_| RecoveryRefused)?;
            if op != crate::generated::contract::OP_RECORD_OCCURRENCE {
                return Err(RecoveryRefused);
            }
            let vars: RecordOccurrenceVars =
                echo_wasm_abi::codec::decode_from_bytes(vars).map_err(|_| RecoveryRefused)?;
            let posture = match runtime.observe_app_intent_outcome(&record.submission_id) {
                IntentOutcome::Pending { .. } => Posture::Pending,
                IntentOutcome::Applied { .. } => Posture::Applied,
                IntentOutcome::Rejected { .. } => Posture::Rejected,
                _ => Posture::Unknown,
            };
            found.push(RecoveredOccurrence {
                vars,
                submission: record.submission_id,
                posture,
            });
        }
        Ok(found)
    }

    /// How many occurrence nodes the committed worldline state holds.
    pub fn occurrence_nodes(&self) -> usize {
        let ty = make_type_id("graft.echo-host.occurrence");
        self.host
            .runtime()
            .worldlines()
            .get(&self.worldline)
            .map(|frontier| {
                let state = frontier.state();
                state
                    .store(&state.root().warp_id)
                    .map(|store| store.iter_nodes().filter(|(_, n)| n.ty == ty).count())
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    }

    /// Stages an admitted submission and ticks it to a decision. A tick that
    /// applied but left no new occurrence node is not a commit.
    pub fn settle(&mut self, submission: Submission) -> Settlement {
        let before = self.occurrence_nodes();
        let decision = self.decide(submission);
        if decision == Settlement::Applied && self.occurrence_nodes() <= before {
            return Settlement::Undecided;
        }
        decision
    }

    fn decide(&mut self, submission: Submission) -> Settlement {
        if self
            .host
            .admit_installed_contract_submission(submission)
            .is_err()
            || self.host.run_until_idle(8).is_err()
        {
            return Settlement::Undecided;
        }
        match self.host.app().observe_intent_outcome(&submission) {
            IntentOutcome::Applied { .. } => Settlement::Applied,
            IntentOutcome::Rejected { .. } => Settlement::Rejected,
            _ => Settlement::Undecided,
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The node that holds one occurrence record. It is derived from the ingress
/// event, so each submission writes its own node.
fn occurrence_node(scope: &NodeId) -> NodeId {
    make_node_id(&format!(
        "graft.echo-host.occurrence.{}",
        hex(scope.as_bytes())
    ))
}

fn occurrence_footprint(view: GraphView<'_>, scope: &NodeId) -> Footprint {
    let mut footprint = record_occurrence_contract_runtime_ingress_footprint(view, scope);
    let warp_id = view.warp_id();
    let node = occurrence_node(scope);
    footprint.n_write.insert_with_warp(warp_id, node);
    footprint.a_write.insert(AttachmentKey::node_alpha(NodeKey {
        warp_id,
        local_id: node,
    }));
    footprint
}

/// Test hook: makes `record_occurrence` unable to write its node.
#[cfg(feature = "test-hooks")]
static FAIL_OCCURRENCE_WRITE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(feature = "test-hooks")]
pub fn fail_occurrence_write(on: bool) {
    FAIL_OCCURRENCE_WRITE.store(on, std::sync::atomic::Ordering::SeqCst);
}

fn write_is_forced_to_fail() -> bool {
    #[cfg(feature = "test-hooks")]
    {
        FAIL_OCCURRENCE_WRITE.load(std::sync::atomic::Ordering::SeqCst)
    }
    #[cfg(not(feature = "test-hooks"))]
    {
        false
    }
}

/// Writes the occurrence record with the effect, in the same tick commit.
///
/// A rule executor has no error channel, so a record that cannot be written
/// leaves no node. `Registered::settle` reads the committed state back and
/// never reports such a tick as applied.
fn record_occurrence(view: &mut ExecutionGraphView<'_, '_>, scope: &NodeId, delta: &mut TickDelta) {
    if write_is_forced_to_fail() {
        return;
    }
    let Some(vars) = record_occurrence_contract_vars(view, scope) else {
        return;
    };
    let Ok(payload) = encode_record_occurrence_vars(&vars) else {
        return;
    };
    let warp_id = view.warp_id();
    let key = NodeKey {
        warp_id,
        local_id: occurrence_node(scope),
    };
    let ty = make_type_id("graft.echo-host.occurrence");
    delta.push(WarpOp::UpsertNode {
        node: key,
        record: NodeRecord { ty },
    });
    delta.push(WarpOp::SetAttachment {
        key: AttachmentKey::node_alpha(key),
        value: Some(AttachmentValue::Atom(AtomPayload::new(
            ty,
            bytes::Bytes::from(payload),
        ))),
    });
}

fn installed_package(schema_sha256: &'static str) -> InstalledContractPackage<'static> {
    InstalledContractPackage {
        identity: ContractPackageIdentity {
            package_name: PACKAGE_NAME,
            package_version: PACKAGE_VERSION,
            artifact_hash_hex: GENERATED_RUST_ARTIFACT_HASH,
        },
        registry: &REGISTRY,
        verification_policy: ContractArtifactVerificationPolicy {
            echo_abi_version: ECHO_CONTRACT_ABI_VERSION,
            codec_id: CODEC_ID,
            registry_version: REGISTRY_VERSION,
            schema_sha256_hex: schema_sha256,
            wesley_generator_version: WESLEY_GENERATOR_VERSION,
            helper_api_version: CONTRACT_HOST_HELPER_API_VERSION,
            footprint_certificates: &[],
            require_mutation_footprint_certificates: false,
        },
        mutation_handlers: vec![ContractMutationHandler {
            op_id: crate::generated::contract::OP_RECORD_OCCURRENCE,
            rule: record_occurrence_contract_rule(record_occurrence, occurrence_footprint),
        }],
        inverse_handlers: vec![],
        query_observers: vec![],
    }
}

/// Registers the generated package. `corrupt` makes the policy expect a schema
/// digest the registry does not carry, so Echo's artifact verification must
/// refuse it (test hook only). Echo does not check the identity's hash string
/// against the registry, so that is not the field to corrupt.
pub fn register(corrupt: bool, storage: Storage) -> Result<Registered, StartRefused> {
    let schema: &'static str = if corrupt {
        "0000000000000000000000000000000000000000000000000000000000000000"
    } else {
        SCHEMA_SHA256
    };
    let mut store = GraphStore::default();
    let root = make_node_id("graft.echo-host.root");
    store.insert_node(
        root,
        NodeRecord {
            ty: make_type_id("graft.echo-host.root"),
        },
    );
    let engine = EngineBuilder::new(store, root)
        .scheduler(SchedulerKind::Radix)
        .workers(1)
        .build();
    let worldline = WorldlineId::from_bytes(make_node_id("graft.echo-host.worldline.main").0);
    let mut runtime = WorldlineRuntime::new();
    runtime
        .register_worldline(worldline, WorldlineState::empty())
        .map_err(|_| StartRefused::Package)?;
    runtime
        .register_writer_head(WriterHead::with_routing(
            WriterHeadKey {
                worldline_id: worldline,
                head_id: make_head_id("default"),
            },
            PlaybackMode::Play,
            InboxPolicy::AcceptAll,
            None,
            true,
        ))
        .map_err(|_| StartRefused::Package)?;
    let mut host = TrustedRuntimeHost::new(runtime, engine).map_err(|_| StartRefused::Package)?;
    // The package is verified before the WAL opens: a refused package must not
    // append a writer epoch to a history it will not serve.
    let record = host
        .register_contract_package(installed_package(schema))
        .map_err(|_| StartRefused::Package)?;
    let wal = match storage {
        Storage::Memory => TrustedRuntimeWalConfig::in_memory(),
        Storage::Directory(root) => {
            std::fs::create_dir_all(&root).map_err(|_| StartRefused::Recovery)?;
            TrustedRuntimeWalConfig::filesystem(root)
        }
    };
    host.enable_runtime_wal(wal)
        .map_err(|_| StartRefused::Recovery)?;
    Ok(Registered {
        identity: format!(
            "{}@{}+{}",
            record.package_name, record.package_version, record.artifact_hash_hex
        ),
        host,
        worldline,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_generated_package_registers_and_reports_its_identity() {
        let registered = register(false, Storage::Memory).expect("registers");
        assert_eq!(
            registered.identity(),
            format!("{PACKAGE_NAME}@{PACKAGE_VERSION}+{GENERATED_RUST_ARTIFACT_HASH}")
        );
    }

    #[test]
    fn a_package_whose_schema_digest_does_not_verify_is_refused() {
        assert!(matches!(
            register(true, Storage::Memory),
            Err(StartRefused::Package)
        ));
    }

    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn vars(n: u8) -> RecordOccurrenceVars {
        RecordOccurrenceVars {
            occurrenceId: format!("occ-unit-{n}"),
            repository: "repo".into(),
            context: "ctx".into(),
            operation: "op".into(),
            basis: None,
            inputDigest: "d".repeat(64),
        }
    }

    #[test]
    fn an_applied_tick_commits_the_occurrence_node() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut r = register(false, Storage::Memory).expect("registers");
        assert_eq!(r.occurrence_nodes(), 0);
        let s = r.admit(&vars(1)).expect("admits");
        assert_eq!(r.settle(s), Settlement::Applied);
        assert_eq!(r.occurrence_nodes(), 1);
    }

    #[test]
    fn a_tick_that_cannot_write_the_node_is_not_reported_applied() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut r = register(false, Storage::Memory).expect("registers");
        let s = r.admit(&vars(2)).expect("admits");
        fail_occurrence_write(true);
        let settled = r.settle(s);
        fail_occurrence_write(false);
        assert_eq!(settled, Settlement::Undecided);
        assert_eq!(r.occurrence_nodes(), 0);
    }

    fn wal_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("graft-t7-unit-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_pending_submission_recovers_as_pending_and_settles_once() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let dir = wal_dir("pending");
        let submission = {
            let mut first = register(false, Storage::Directory(dir.clone())).expect("registers");
            first.admit(&vars(3)).expect("admits")
        };
        let mut second = register(false, Storage::Directory(dir.clone())).expect("recovers");
        let found = second.recovered().expect("reads the WAL");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].posture, Posture::Pending);
        assert_eq!(found[0].vars, vars(3));
        assert_eq!(found[0].submission, submission);
        assert_eq!(second.settle(submission), Settlement::Applied);
        assert_eq!(second.occurrence_nodes(), 1);
        drop(second);
        let third = register(false, Storage::Directory(dir.clone())).expect("recovers");
        assert_eq!(
            third.recovered().expect("reads")[0].posture,
            Posture::Applied
        );
        assert_eq!(third.occurrence_nodes(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_wal_path_that_is_a_file_refuses_recovery_and_is_left_alone() {
        let dir = wal_dir("file");
        std::fs::write(&dir, "not a wal").expect("writes");
        assert!(matches!(
            register(false, Storage::Directory(dir.clone())),
            Err(StartRefused::Recovery)
        ));
        assert_eq!(std::fs::read_to_string(&dir).expect("reads"), "not a wal");
        let _ = std::fs::remove_file(dir);
    }
}
