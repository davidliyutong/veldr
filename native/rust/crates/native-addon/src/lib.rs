use napi_derive::napi;

/// Current native addon ABI version verified by the JS loader.
pub const ABI_VERSION: u32 = 1;

/// Minimal liveness probe for cross-runtime addon verification.
#[napi]
pub fn ping() -> String {
    "pong".to_string()
}

/// Returns the numeric ABI version exported by this native addon.
#[napi]
pub fn abi_version() -> u32 {
    ABI_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_exports_match_contract() {
        assert_eq!(ping(), "pong");
        assert_eq!(abi_version(), ABI_VERSION);
    }
}
