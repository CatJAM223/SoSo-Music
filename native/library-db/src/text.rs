use soso_compute_core::text::{decode_entities, fix_mojibake};

pub(super) fn canonical_playlist(value: &str) -> String {
    fix_mojibake(&decode_entities(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_legacy_titles_used_by_playlist_search() {
        assert_eq!(
            canonical_playlist("  &amp;#1040;льбом &amp; &#x42;  "),
            "Альбом & B"
        );
        assert_eq!(canonical_playlist("Ïðèâåò"), "Привет");
        assert_eq!(canonical_playlist("Музыка 🎵"), "Музыка 🎵");
    }
}
