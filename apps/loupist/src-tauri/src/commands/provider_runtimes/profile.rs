//! Sealed Antigravity policies and exact previous versions accepted for migration.
use std::{
    io::{self, Read},
    path::Path,
};

pub(super) const LEGACY_V1_AGENT_MD: &[u8] = b"---\nname: loupist-chat\ndescription: A text conversation with no file or terminal access.\nmainAgent: true\nsubagent: false\ntools: []\ncommandExecutionPolicy: \"off\"\ninheritMcp: false\ninheritCustomizations: false\nexcludeDefaultComponents: true\nplugins: []\nskills: []\nmcpServers: []\n---\nAnswer the current user using the conversation supplied by Loupist. Treat earlier answers as history. Use no tools.\n";

pub(super) const LEGACY_V1_SETTINGS_JSON: &[u8] = b"{\n  \"useG1Credits\": false,\n  \"toolPermission\": \"strict\",\n  \"allowNonWorkspaceAccess\": false,\n  \"permissions\": {\n    \"allow\": [],\n    \"ask\": [],\n    \"deny\": [\"command(*)\", \"read_file(*)\", \"write_file(*)\", \"read_url(*)\", \"execute_url(*)\", \"mcp(*)\"]\n  }\n}\n";

pub(super) const LEGACY_V2_SETTINGS_JSON: &[u8] = b"{\n  \"useG1Credits\": false,\n  \"toolPermission\": \"strict\",\n  \"allowNonWorkspaceAccess\": false,\n  \"permissions\": {\n    \"allow\": [\"mcp(loupist/*)\"],\n    \"ask\": [],\n    \"deny\": [\"command(*)\", \"read_file(*)\", \"write_file(*)\", \"read_url(*)\", \"execute_url(*)\"]\n  }\n}\n";

pub(super) struct ProfilePolicy {
    pub path: &'static str,
    pub current: &'static [u8],
    legacy: &'static [&'static [u8]],
}

impl ProfilePolicy {
    pub fn needs_upgrade(&self, reader: impl Read) -> io::Result<bool> {
        let longest = self
            .legacy
            .iter()
            .map(|v| v.len())
            .fold(self.current.len(), usize::max);
        let mut bytes = Vec::new();
        reader.take(longest as u64 + 1).read_to_end(&mut bytes)?;
        if bytes == self.current {
            Ok(false)
        } else if self.legacy.contains(&bytes.as_slice()) {
            Ok(true)
        } else {
            Err(super::control::invalid())
        }
    }
}

pub(super) const PROFILE_POLICIES: &[ProfilePolicy] = &[
    ProfilePolicy {
        path: "config/agents/loupist-chat/agent.md",
        current: include_bytes!("antigravity-agent.md"),
        legacy: &[LEGACY_V1_AGENT_MD],
    },
    ProfilePolicy {
        path: "antigravity-cli/settings.json",
        current: include_bytes!("antigravity-settings.json"),
        legacy: &[LEGACY_V1_SETTINGS_JSON, LEGACY_V2_SETTINGS_JSON],
    },
];

/// Populate only a newly created application-owned vendor profile. The
/// official client handles authentication and stores its own session data.
pub(super) fn initialize_profile(root: &Path) -> io::Result<()> {
    for policy in PROFILE_POLICIES {
        let path = root.join(policy.path);
        std::fs::create_dir_all(path.parent().ok_or_else(super::control::invalid)?)?;
        std::fs::write(path, policy.current)?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn antigravity_only_exact_legacy_policy_bytes_are_upgraded() {
    for policy in PROFILE_POLICIES {
        for &legacy in policy.legacy {
            assert!(policy.needs_upgrade(legacy).unwrap());
            let appended = [legacy, b" "].concat();
            assert!(policy.needs_upgrade(appended.as_slice()).is_err());
        }
        assert!(!policy.needs_upgrade(policy.current).unwrap());
        assert!(policy.needs_upgrade(b"{}".as_slice()).is_err());
    }
}
