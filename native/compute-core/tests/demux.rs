use soso_compute_core::TsAudioDemuxer;

const MIB: usize = 1 << 20;
const PAT: &[u8] = &[0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0];

fn section(data: &[u8]) -> Vec<u8> {
    let mut crc = u32::MAX;
    for &byte in data {
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 {
            crc = (crc << 1) ^ if crc >> 31 == 1 { 0x04c11db7 } else { 0 };
        }
    }
    [&[0][..], data, &crc.to_be_bytes()].concat()
}

fn packet(pid: u16, data: &[u8], start: bool, counter: u8) -> [u8; 188] {
    let mut bytes = [255; 188];
    let offset = 188 - data.len();
    bytes[..4].copy_from_slice(&[
        0x47,
        (pid >> 8) as u8 | if start { 64 } else { 0 },
        pid as u8,
        counter | if offset == 4 { 0x10 } else { 0x30 },
    ]);
    if offset > 4 {
        bytes[4] = (offset - 5) as u8;
        bytes[5] = 0;
    }
    bytes[offset..].copy_from_slice(data);
    bytes
}

fn transport(audio: &[u8], codec: u8, header: u8) -> Vec<u8> {
    let pmt = section(&[
        2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 1, 0xf0, 0, 0x1b, 0xe1, 2, 0xf0, 0, codec, 0xe1, 1,
        0xf0, 0,
    ]);
    let mut stream = packet(0, &section(PAT), true, 0).to_vec();
    stream.extend(packet(256, &pmt, true, 0));
    let mut cc = 0;
    for body in audio.chunks(30000) {
        let length = body.len() + 3 + header as usize;
        let mut pes = vec![
            0,
            0,
            1,
            0xc0,
            (length >> 8) as u8,
            length as u8,
            0x80,
            0x80,
            header,
        ];
        pes.resize(9 + header as usize, 0);
        pes.extend_from_slice(body);
        for (i, chunk) in pes.chunks(184).enumerate() {
            stream.extend(packet(258, &[0, 0, 1, 0xe0, 42], true, 0));
            stream.extend(packet(257, chunk, i == 0, cc));
            stream.extend(packet(8191, &[127; 184], false, 0));
            cc = (cc + 1) & 15;
        }
    }
    stream
}

fn payload() -> Vec<u8> {
    (0..78000).map(|i| (i * 73 + 3) as u8).collect()
}

fn extract(input: &[u8], size: usize) -> Option<(Vec<u8>, u32)> {
    let mut demux = TsAudioDemuxer::default();
    let mut audio = Vec::new();
    for chunk in input.chunks(size) {
        audio.extend(demux.push(chunk)?);
    }
    Some((audio, demux.finish()?))
}

#[test]
fn selected_audio_is_exact_across_chunk_sizes() {
    let audio = payload();
    let stream = transport(&audio, 15, 5);
    for size in [1, 7, 187, 188, 189, 511, 16384, MIB] {
        let (bytes, codec) = extract(&stream, size).unwrap();
        assert_eq!(bytes, audio);
        assert_eq!(codec, 1);
    }
    assert!(TsAudioDemuxer::default().push(&vec![0; MIB + 1]).is_none());
}

#[test]
fn concurrent_streams_and_discontinuities_keep_independent_state() {
    let audio = payload();
    let a = transport(&audio, 15, 5);
    let b = transport(&audio[..5000], 3, 5);
    let mut left = TsAudioDemuxer::default();
    let mut right = TsAudioDemuxer::default();
    let (mut x, mut y) = (Vec::new(), Vec::new());
    let mut other = b.chunks(188);
    for chunk in a.chunks(188) {
        x.extend(left.push(chunk).unwrap());
        if let Some(part) = other.next() {
            y.extend(right.push(part).unwrap());
        }
    }
    assert_eq!(x, audio);
    assert_eq!(y, audio[..5000]);
    assert_eq!(left.finish(), Some(1));
    assert_eq!(right.finish(), Some(2));
    left.boundary().unwrap();
    assert_eq!(left.push(&a).unwrap(), audio);
    right.boundary().unwrap();
    assert!(right.push(&a).is_none());
}

#[test]
fn corrupt_scrambled_and_incomplete_streams_are_rejected() {
    let audio = payload();
    let stream = transport(&audio, 15, 5);
    for (offset, mask) in [(187, 1), (3 * 188 + 3, 0x80)] {
        let mut bad = stream.clone();
        bad[offset] ^= mask;
        assert!(extract(&bad, MIB).is_none());
    }
    let mut missing = stream.clone();
    missing.drain(6 * 188..7 * 188);
    assert!(extract(&missing, MIB).is_none());
    for cut in [1, 3 * 188] {
        let incomplete = &stream[..stream.len() - cut];
        assert!(extract(incomplete, MIB).is_none());
        let mut job = TsAudioDemuxer::default();
        job.push(incomplete).unwrap();
        assert!(job.boundary().is_none());
    }
    assert!(extract(&transport(&audio, 0x11, 5), MIB).is_none());
}

#[test]
fn fragmented_psi_and_pes_headers_and_duplicate_packets() {
    let audio = payload();
    let stream = transport(&audio, 15, 255);
    let pat = section(PAT);
    let mut fragmented = packet(0, &pat[..7], true, 0).to_vec();
    fragmented.extend(packet(0, &pat[7..], false, 1));
    fragmented.extend_from_slice(&stream[188..]);
    fragmented.splice(8 * 188..8 * 188, stream[6 * 188..7 * 188].iter().copied());
    assert_eq!(extract(&fragmented, 257).unwrap().0, audio);
}

#[test]
#[ignore = "run by npm run bench:audio"]
fn benchmark_demux() {
    let audio: Vec<_> = (0..4 * MIB).map(|i| i as u8).collect();
    let stream = transport(&audio, 15, 5);
    let mut samples = Vec::new();
    for i in 0..37 {
        let start = std::time::Instant::now();
        let (bytes, _) = extract(&stream, MIB).unwrap();
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(bytes, audio);
        if i >= 6 {
            samples.push(ms);
        }
    }
    println!(
        "DEMUX {}",
        serde_json::json!({"inputBytes": stream.len(), "outputBytes": audio.len(), "samples":samples})
    );
}
