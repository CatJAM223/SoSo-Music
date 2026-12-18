//! Private service pipe only. No generic decryption command is exposed to webviews.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

const ERROR: &str = "Windows could not access the Last.fm key";

fn valid(bytes: &[u8]) -> bool {
    bytes.len() == 32 && bytes.iter().all(u8::is_ascii_hexdigit)
}

fn blob(bytes: &mut [u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_mut_ptr(),
    }
}

pub(super) fn transform(packet: &Value) -> Result<Value, String> {
    let value = packet["value"]
        .as_str()
        .filter(|s| s.len() <= 4096)
        .ok_or(ERROR)?;
    let protect = packet["operation"] == "lastfm:protect";
    let mut bytes = if protect && valid(value.as_bytes()) {
        value.as_bytes().to_vec()
    } else if !protect && !value.is_empty() {
        STANDARD.decode(value).map_err(|_| ERROR)?
    } else {
        return Err(ERROR.into());
    };
    let input = blob(&mut bytes);
    let mut context = *b"SoSo Music/Last.fm/v1";
    let entropy = blob(&mut context);
    let mut out = CRYPT_INTEGER_BLOB::default();
    // Both inputs remain alive for the synchronous call. DPAPI allocates the
    // output with LocalAlloc and binds it to the current Windows user.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    };
    if ok == 0 || out.pbData.is_null() {
        return Err(ERROR.into());
    }
    // Copy before freeing, including on invalid plaintext.
    let result = unsafe {
        let data = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = if protect {
            Ok(STANDARD.encode(&*data))
        } else if valid(data) {
            Ok(String::from_utf8_lossy(data).into_owned())
        } else {
            Err(ERROR.to_owned())
        };
        data.fill(0);
        LocalFree(out.pbData.cast());
        result
    }?;
    Ok(json!({"value":result}))
}

#[test]
fn dpapi_round_trip_and_reject_invalid_data() {
    let key = "a".repeat(32);
    let sealed = transform(&json!({"operation":"lastfm:protect","value":key})).unwrap();
    assert_ne!(sealed["value"], key);
    assert_eq!(
        transform(&json!({"operation":"lastfm:unprotect","value":sealed["value"]})).unwrap()
            ["value"],
        key
    );
    assert!(transform(&json!({"operation":"lastfm:unprotect","value":"AAAA"})).is_err());
    assert!(transform(&json!({"operation":"lastfm:protect","value":"not a key"})).is_err());
}
