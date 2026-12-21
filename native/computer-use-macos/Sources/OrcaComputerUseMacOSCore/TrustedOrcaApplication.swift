/// Bundle ids of the apps whose computer-use sidecar may drive this helper.
public enum TrustedOrcaApplication {
    public static func isTrusted(bundleId: String) -> Bool {
        bundleId == "ai.loupist.desktop" ||
            bundleId == "ai.loupist.desktop.local" ||
            bundleId == "ai.loupist.desktop.dev" ||
            bundleId.hasPrefix("ai.loupist.desktop.dev.") ||
            bundleId == "com.github.Electron"
    }
}

/// Decides when the helper demands that its socket peer is signed by the helper's own team.
public enum AgentPeerSigningPolicy {
    /// The Team ID a peer must carry, or nil when the helper falls back to bundle-id matching.
    public static func requiredPeerTeamIdentifier(
        helperTeamIdentifier: String?,
        helperHasHardenedRuntime: Bool
    ) -> String? {
        // Why hardened runtime and not the Team ID alone: `pnpm dev` signs the helper with any
        // local Apple Development or Developer ID identity while its Electron peer stays ad-hoc,
        // so a Team ID alone would lock every dev build out. Only release signing adds the runtime.
        guard helperHasHardenedRuntime,
              let helperTeamIdentifier,
              !helperTeamIdentifier.isEmpty
        else {
            return nil
        }
        return helperTeamIdentifier
    }
}
