//! Percent naming conventions for reviewed connector schemas. Producers use
//! these to declare units on their own results.

pub(super) fn is_kis_percent_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    let base = key.trim_end_matches(|c: char| c.is_ascii_digit());
    matches!(base, "rate" | "n_rate")
        || ["_ctrt", "_rate", "_rt"]
            .iter()
            .any(|suffix| base.ends_with(suffix))
}

pub(crate) fn is_market_percent_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    let base = key.trim_end_matches(|c: char| c.is_ascii_digit());
    base.ends_with("_pc") || base.contains("percent") || base.contains("pct")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_percent_fields_are_listed_and_ratios_are_not() {
        for key in [
            "prdy_ctrt",
            "w52_hgpr_vrss_prpr_ctrt",
            "prdy_vrss_vol_rate",
            "seln_ernn_rate3",
            "evlu_pfls_rt",
            "rate",
        ] {
            assert!(is_kis_percent_field(key), "{key}");
        }
        for key in ["change_percent", "dividend_yield_pct"] {
            assert!(is_market_percent_field(key), "{key}");
        }
        for key in [
            "to_per_from",
            "KRW_per_EUR",
            "current_ratio",
            "price_to_earnings_ratio",
            "TDD_CLSPRC",
            "prdy_vrss",
            "ctrt_size",
            "grmn_rate_cls_code",
        ] {
            assert!(!is_kis_percent_field(key), "{key}");
            assert!(!is_market_percent_field(key), "{key}");
        }
    }
}
