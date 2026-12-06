//! The package registration path (B1' T4, M03 scope).
//!
//! This is the only host module that imports Echo. It installs the
//! Wesley-generated package through `TrustedRuntimeHost::register_contract_package`,
//! which is why `warp-core` is built with `native_rule_bootstrap`. The host
//! writes no rule, handler or observer of its own; the package carries none.

use echo_registry_api::ContractArtifactVerificationPolicy;
use warp_core::{
    make_node_id, make_type_id, ContractPackageIdentity, EngineBuilder, GraphStore,
    InstalledContractPackage, NodeRecord, SchedulerKind, TrustedRuntimeHost, WorldlineRuntime,
};

use crate::generated::contract::{
    CODEC_ID, CONTRACT_HOST_HELPER_API_VERSION, ECHO_CONTRACT_ABI_VERSION,
    GENERATED_RUST_ARTIFACT_HASH, REGISTRY, REGISTRY_VERSION, SCHEMA_SHA256,
    WESLEY_GENERATOR_VERSION,
};

const PACKAGE_NAME: &str = "graft-host-package";
const PACKAGE_VERSION: &str = "0.1.0";

/// What a failed registration says. It never carries Echo's message, which can
/// name package contents.
#[derive(Debug, PartialEq, Eq)]
pub struct RegistrationRefused;

/// The installed package, owning the runtime host it was registered into.
pub struct Registered {
    #[allow(dead_code)]
    host: TrustedRuntimeHost,
    identity: String,
}

impl Registered {
    /// `name@version+artifact-hash`, taken from the record Echo kept.
    pub fn identity(&self) -> &str {
        &self.identity
    }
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
        mutation_handlers: vec![],
        inverse_handlers: vec![],
        query_observers: vec![],
    }
}

/// Registers the generated package. `corrupt` makes the policy expect a schema
/// digest the registry does not carry, so Echo's artifact verification must
/// refuse it (test hook only). Echo does not check the identity's hash string
/// against the registry, so that is not the field to corrupt.
pub fn register(corrupt: bool) -> Result<Registered, RegistrationRefused> {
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
    let mut host = TrustedRuntimeHost::new(WorldlineRuntime::new(), engine)
        .map_err(|_| RegistrationRefused)?;
    let record = host
        .register_contract_package(installed_package(schema))
        .map_err(|_| RegistrationRefused)?;
    Ok(Registered {
        identity: format!(
            "{}@{}+{}",
            record.package_name, record.package_version, record.artifact_hash_hex
        ),
        host,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_generated_package_registers_and_reports_its_identity() {
        let registered = register(false).expect("registers");
        assert_eq!(
            registered.identity(),
            format!("{PACKAGE_NAME}@{PACKAGE_VERSION}+{GENERATED_RUST_ARTIFACT_HASH}")
        );
    }

    #[test]
    fn a_package_whose_schema_digest_does_not_verify_is_refused() {
        assert!(matches!(register(true), Err(RegistrationRefused)));
    }
}
