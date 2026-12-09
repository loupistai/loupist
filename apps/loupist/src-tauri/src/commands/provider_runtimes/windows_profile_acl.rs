/// The package can create entries in either policy parent, but has neither DELETE
/// nor FILE_DELETE_CHILD there. Token files inherit DELETE for atomic refresh.
/// Bit 0x20 grants traversal on directories and execution on files, so only
/// directory children inherit it. Neither child mask grants WRITE_DAC or WRITE_OWNER.
pub(super) fn protected_parent_sddl(user: &str, package: &str) -> String {
    format!(
        "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})(A;;0x1200af;;;{package})\
         (A;OIIO;0x13019f;;;{package})(A;CIIO;0x1301bf;;;{package})S:(ML;OICI;NW;;;LW)"
    )
}

#[test]
fn policy_parent_separates_directory_file_and_subdirectory_rights() {
    assert_eq!(
        protected_parent_sddl("S-1-5-21-1", "S-1-15-2-2"),
        concat!(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-1)",
            "(A;;0x1200af;;;S-1-15-2-2)",
            "(A;OIIO;0x13019f;;;S-1-15-2-2)",
            "(A;CIIO;0x1301bf;;;S-1-15-2-2)",
            "S:(ML;OICI;NW;;;LW)"
        )
    );
}
