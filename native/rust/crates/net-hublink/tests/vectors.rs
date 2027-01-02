//! Mandatory golden-vector byte-for-byte parity tests against all 4 files in
//! `spec/vectors/hublink/{frames,fragmentation,hello,noise-ik}.json`.

use std::fs;
use std::path::PathBuf;

use bytes::Bytes;
use net_hublink::{
    concat_chunks, decode_cancel_reason, decode_credit_payload, decode_frame,
    decode_goaway_payload, decode_hello, decode_hello_reply, decode_open_aux,
    derive_per_lane_ciphers, derive_session_verify_key, encode_frame, encode_hello,
    encode_hello_reply, encode_length_prefixed, encode_open_aux, fragment_message, negotiate_hello,
    x25519_public_from_private, CancelCode, FrameType, Hello, HelloAccept, HelloReject, HelloReply,
    LaneClass, NegotiatedHello, NegotiationOutcome, NoiseIKInitiator, NoiseIKResponder, PeerRanges,
    Role, SessionMode, StreamKind, StreamLanes, VersionRange, X25519KeyPair, DIAL_RELAY_MAGIC,
    ENCRYPTED_OVERHEAD, FRAME_HEADER_LEN, HUBLINK_PROLOGUE, MAX_FRAME_PAYLOAD, MAX_MESSAGE_BYTES,
    MAX_PLAINTEXT_FRAME, MAX_WIRE_FRAME, SESSION_VERIFY_KEY_INFO,
};
use serde::Deserialize;

fn vector_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../spec/vectors/hublink")
        .join(name)
}

fn load_json<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let path = vector_path(name);
    let data = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read vector {}: {e}", path.display()));
    serde_json::from_str(&data)
        .unwrap_or_else(|e| panic!("failed to parse vector {}: {e}", path.display()))
}

fn unhex(s: &str) -> Vec<u8> {
    hex::decode(s).unwrap_or_else(|e| panic!("invalid hex {s:?}: {e}"))
}

fn unhex32(s: &str) -> [u8; 32] {
    unhex(s).try_into().expect("expected 32-byte hex")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FramesVector {
    constants: FrameConstants,
    open_frames: Vec<OpenFrameCase>,
    frames: Vec<FrameCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameConstants {
    header_len: usize,
    max_wire_frame: usize,
    encrypted_overhead: usize,
    max_plaintext_frame: usize,
    max_frame_payload: usize,
    dial_relay_magic_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenFrameCase {
    name: String,
    #[serde(rename = "type")]
    frame_type: u8,
    flags: u8,
    stream_id: u32,
    aux: u32,
    kind: StreamKind,
    lanes: StreamLanes,
    payload_hex: String,
    frame_hex: String,
    length_prefixed_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameCase {
    name: String,
    #[serde(rename = "type")]
    frame_type: u8,
    flags: u8,
    stream_id: u32,
    aux: u32,
    payload_hex: String,
    frame_hex: String,
    reason: Option<String>,
    cumulative: Option<String>,
    goaway_code: Option<u16>,
    goaway_reason: Option<String>,
}

#[test]
fn vector_frames_json_byte_parity() {
    let vec: FramesVector = load_json("frames.json");

    assert_eq!(vec.constants.header_len, FRAME_HEADER_LEN);
    assert_eq!(vec.constants.max_wire_frame, MAX_WIRE_FRAME);
    assert_eq!(vec.constants.encrypted_overhead, ENCRYPTED_OVERHEAD);
    assert_eq!(vec.constants.max_plaintext_frame, MAX_PLAINTEXT_FRAME);
    assert_eq!(vec.constants.max_frame_payload, MAX_FRAME_PAYLOAD);
    assert_eq!(
        vec.constants.dial_relay_magic_hex,
        hex::encode(DIAL_RELAY_MAGIC)
    );

    for case in &vec.open_frames {
        let ft = FrameType::from_u8(case.frame_type).expect("valid frame type");
        let payload = unhex(&case.payload_hex);
        assert_eq!(
            encode_open_aux(case.kind, case.lanes),
            case.aux,
            "open aux mismatch in {}",
            case.name
        );
        let encoded = encode_frame(ft, case.flags, case.stream_id, case.aux, &payload)
            .expect("encode open frame");
        assert_eq!(
            hex::encode(&encoded),
            case.frame_hex,
            "frame hex mismatch in {}",
            case.name
        );
        let lp = encode_length_prefixed(&encoded, None).expect("encode length-prefixed");
        assert_eq!(
            hex::encode(&lp),
            case.length_prefixed_hex,
            "length-prefixed hex mismatch in {}",
            case.name
        );
        let decoded = decode_frame(Bytes::from(unhex(&case.frame_hex))).expect("decode open frame");
        assert_eq!(decoded.frame_type, ft);
        assert_eq!(decoded.flags, case.flags);
        assert_eq!(decoded.stream_id, case.stream_id);
        assert_eq!(decoded.aux, case.aux);
        assert_eq!(hex::encode(&decoded.payload), case.payload_hex);
        assert_eq!(decode_open_aux(decoded.aux), Some((case.kind, case.lanes)));
    }

    for case in &vec.frames {
        let ft = FrameType::from_u8(case.frame_type).expect("valid frame type");
        let payload = unhex(&case.payload_hex);
        let encoded =
            encode_frame(ft, case.flags, case.stream_id, case.aux, &payload).expect("encode frame");
        assert_eq!(
            hex::encode(&encoded),
            case.frame_hex,
            "frame hex mismatch in {}",
            case.name
        );
        let decoded = decode_frame(Bytes::from(unhex(&case.frame_hex))).expect("decode frame");
        assert_eq!(decoded.frame_type, ft);
        assert_eq!(decoded.flags, case.flags);
        assert_eq!(decoded.stream_id, case.stream_id);
        assert_eq!(decoded.aux, case.aux);
        assert_eq!(hex::encode(&decoded.payload), case.payload_hex);

        if ft == FrameType::Cancel {
            if let Some(ref reason) = case.reason {
                assert_eq!(case.aux, CancelCode::Overflow.as_u8() as u32);
                assert_eq!(decode_cancel_reason(&decoded.payload), *reason);
            }
        }
        if ft == FrameType::Credit {
            if let Some(ref cum) = case.cumulative {
                let expected: u64 = cum.parse().expect("u64 credit");
                assert_eq!(decode_credit_payload(&decoded.payload), Some(expected));
            }
        }
        if ft == FrameType::Goaway {
            if let Some(code) = case.goaway_code {
                let reason = case.goaway_reason.clone().unwrap_or_default();
                assert_eq!(
                    decode_goaway_payload(&decoded.payload),
                    Some((code, reason))
                );
            }
        }
    }
}

#[derive(Deserialize)]
struct FragmentationVector {
    cases: Vec<FragmentationCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FragmentationCase {
    name: String,
    #[serde(rename = "type")]
    frame_type: u8,
    stream_id: u32,
    aux: u32,
    max_payload: usize,
    fin: bool,
    message_hex: String,
    frames_hex: Vec<String>,
}

#[test]
fn vector_fragmentation_json_byte_parity() {
    let vec: FragmentationVector = load_json("fragmentation.json");

    for case in &vec.cases {
        let ft = FrameType::from_u8(case.frame_type).expect("valid frame type");
        let msg = unhex(&case.message_hex);
        let frames = fragment_message(
            ft,
            case.stream_id,
            case.aux,
            &msg,
            case.max_payload,
            case.fin,
            MAX_MESSAGE_BYTES,
        )
        .unwrap_or_else(|e| panic!("fragment failed in {}: {e}", case.name));

        let got_hex: Vec<String> = frames.iter().map(hex::encode).collect();
        assert_eq!(
            got_hex, case.frames_hex,
            "fragment frames mismatch in {}",
            case.name
        );

        let payloads: Vec<Bytes> = frames
            .into_iter()
            .map(|raw| decode_frame(raw).expect("decode fragment").payload)
            .collect();
        let total: usize = payloads.iter().map(Bytes::len).sum();
        assert_eq!(
            hex::encode(concat_chunks(&payloads, total)),
            case.message_hex
        );
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloVector {
    prologue_hex: String,
    hellos: Vec<HelloCase>,
    replies: Vec<ReplyCase>,
    negotiation: Vec<NegotiationCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloCase {
    name: String,
    hello: Hello,
    bytes_hex: String,
}

#[derive(Deserialize)]
struct RawReplyJson {
    ok: bool,
    proto: Option<serde_json::Value>,
    api: Option<serde_json::Value>,
    caps: Option<Vec<String>>,
    build: Option<String>,
    mode: Option<SessionMode>,
    peer: Option<PeerRanges>,
    error: Option<net_hublink::HandshakeErrorCode>,
}

impl RawReplyJson {
    fn into_reply(self) -> HelloReply {
        if self.ok {
            HelloReply::Accept(HelloAccept {
                proto: self.proto.unwrap().as_u64().unwrap() as u32,
                api: self.api.unwrap().as_u64().unwrap() as u32,
                caps: self.caps.unwrap(),
                build: self.build.unwrap(),
                mode: self.mode,
                peer: self.peer,
            })
        } else {
            HelloReply::Reject(HelloReject {
                error: self.error.unwrap(),
                proto: self
                    .proto
                    .map(|v| serde_json::from_value::<VersionRange>(v).unwrap()),
                api: self
                    .api
                    .map(|v| serde_json::from_value::<VersionRange>(v).unwrap()),
                build: self.build,
            })
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyCase {
    name: String,
    reply: RawReplyJson,
    bytes_hex: String,
}

#[derive(Deserialize)]
struct NegotiationCase {
    name: String,
    client: Hello,
    server: Hello,
    expected: ExpectedNeg,
}

#[derive(Deserialize)]
struct ExpectedNeg {
    ok: bool,
    negotiated: Option<ExpectedNegotiated>,
    error: Option<net_hublink::HandshakeErrorCode>,
}

#[derive(Deserialize)]
struct ExpectedNegotiated {
    proto: u32,
    api: u32,
    caps: Vec<String>,
}

#[test]
fn vector_hello_json_byte_parity() {
    let vec: HelloVector = load_json("hello.json");
    assert_eq!(vec.prologue_hex, hex::encode(HUBLINK_PROLOGUE));

    for case in vec.hellos {
        let encoded = encode_hello(&case.hello).expect("encode hello");
        assert_eq!(
            hex::encode(&encoded),
            case.bytes_hex,
            "hello bytes mismatch in {}",
            case.name
        );
        let decoded = decode_hello(&unhex(&case.bytes_hex)).expect("decode hello");
        assert_eq!(
            decoded, case.hello,
            "decoded hello mismatch in {}",
            case.name
        );
    }

    for case in vec.replies {
        let expected_reply = case.reply.into_reply();
        let encoded = encode_hello_reply(&expected_reply).expect("encode reply");
        assert_eq!(
            hex::encode(&encoded),
            case.bytes_hex,
            "reply bytes mismatch in {}",
            case.name
        );
        let decoded = decode_hello_reply(&unhex(&case.bytes_hex)).expect("decode reply");
        assert_eq!(
            decoded, expected_reply,
            "decoded reply mismatch in {}",
            case.name
        );
    }

    for case in vec.negotiation {
        let got = negotiate_hello(&case.client, &case.server);
        if case.expected.ok {
            let n = case.expected.negotiated.unwrap();
            assert_eq!(
                got,
                NegotiationOutcome::Ok(NegotiatedHello {
                    proto: n.proto,
                    api: n.api,
                    caps: n.caps,
                }),
                "negotiation mismatch in {}",
                case.name
            );
        } else {
            assert_eq!(
                got,
                NegotiationOutcome::Err(case.expected.error.unwrap()),
                "negotiation error mismatch in {}",
                case.name
            );
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoiseIkVector {
    cacophony: CacophonyVector,
    hublink_session: HublinkSessionVector,
}

#[derive(Deserialize)]
struct CacophonyVector {
    init_prologue: String,
    init_static: String,
    init_ephemeral: String,
    init_remote_static: String,
    resp_static: String,
    resp_ephemeral: String,
    handshake_hash: String,
    messages: Vec<NoiseMsgVector>,
}

#[derive(Deserialize)]
struct NoiseMsgVector {
    payload: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HublinkSessionVector {
    prologue_hex: String,
    client_static_priv: String,
    client_static_pub: String,
    client_ephemeral_priv: String,
    server_static_priv: String,
    server_static_pub: String,
    server_ephemeral_priv: String,
    client_hello: Hello,
    server_reply: RawReplyJson,
    msg1_hex: String,
    msg2_hex: String,
    handshake_hash_hex: String,
    verify_key_info: String,
    session_verify_key: String,
    per_lane_frames: Vec<PerLaneFrameVector>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PerLaneFrameVector {
    dir: String,
    lane: LaneClass,
    plaintext_hex: String,
    wire_hex: String,
}

#[test]
fn vector_noise_ik_json_byte_parity() {
    let vec: NoiseIkVector = load_json("noise-ik.json");

    // 1. Official cacophony Noise_IK_25519_ChaChaPoly_BLAKE2s vector
    let c = &vec.cacophony;
    let init_s = unhex32(&c.init_static);
    let init_e = unhex32(&c.init_ephemeral);
    let resp_s = unhex32(&c.resp_static);
    let resp_e = unhex32(&c.resp_ephemeral);
    assert_eq!(
        hex::encode(x25519_public_from_private(&resp_s)),
        c.init_remote_static
    );

    let mut initiator = NoiseIKInitiator::with_ephemeral(
        X25519KeyPair::from_private_bytes(init_s),
        unhex32(&c.init_remote_static),
        &unhex(&c.init_prologue),
        Some(X25519KeyPair::from_private_bytes(init_e)),
    );
    let mut responder = NoiseIKResponder::with_ephemeral(
        X25519KeyPair::from_private_bytes(resp_s),
        &unhex(&c.init_prologue),
        Some(X25519KeyPair::from_private_bytes(resp_e)),
    );

    let m1 = initiator
        .write_message_1(&unhex(&c.messages[0].payload))
        .expect("cacophony msg1");
    assert_eq!(hex::encode(&m1), c.messages[0].ciphertext);
    let (p1, _) = responder.read_message_1(&m1).expect("cacophony read msg1");
    assert_eq!(hex::encode(&p1), c.messages[0].payload);

    let (m2, mut resp_res) = responder
        .write_message_2(&unhex(&c.messages[1].payload))
        .expect("cacophony msg2");
    assert_eq!(hex::encode(&m2), c.messages[1].ciphertext);
    let (p2, mut init_res) = initiator.read_message_2(&m2).expect("cacophony read msg2");
    assert_eq!(hex::encode(&p2), c.messages[1].payload);
    assert_eq!(hex::encode(init_res.handshake_hash), c.handshake_hash);
    assert_eq!(hex::encode(resp_res.handshake_hash), c.handshake_hash);

    for (idx, m) in c.messages.iter().enumerate().skip(2) {
        let init_to_resp = idx % 2 == 0;
        let (enc, dec) = if init_to_resp {
            (&mut init_res.c_i2r, &mut resp_res.c_i2r)
        } else {
            (&mut resp_res.c_r2i, &mut init_res.c_r2i)
        };
        let ct = enc
            .encrypt_with_ad(&[], &unhex(&m.payload))
            .expect("encrypt transport msg");
        assert_eq!(hex::encode(&ct), m.ciphertext);
        let pt = dec
            .decrypt_with_ad(&[], &ct)
            .expect("decrypt transport msg");
        assert_eq!(hex::encode(&pt), m.payload);
    }

    // 2. Hublink session vector (hello + per-lane ciphers + HKDF-SHA256 vault verify key)
    let s = vec.hublink_session;
    assert_eq!(s.verify_key_info, SESSION_VERIFY_KEY_INFO);
    let cs = unhex32(&s.client_static_priv);
    let ce = unhex32(&s.client_ephemeral_priv);
    let ss = unhex32(&s.server_static_priv);
    let se = unhex32(&s.server_ephemeral_priv);
    assert_eq!(
        hex::encode(x25519_public_from_private(&cs)),
        s.client_static_pub
    );
    assert_eq!(
        hex::encode(x25519_public_from_private(&ss)),
        s.server_static_pub
    );

    let prologue = unhex(&s.prologue_hex);
    let mut h_init = NoiseIKInitiator::with_ephemeral(
        X25519KeyPair::from_private_bytes(cs),
        unhex32(&s.server_static_pub),
        &prologue,
        Some(X25519KeyPair::from_private_bytes(ce)),
    );
    let mut h_resp = NoiseIKResponder::with_ephemeral(
        X25519KeyPair::from_private_bytes(ss),
        &prologue,
        Some(X25519KeyPair::from_private_bytes(se)),
    );

    let hm1 = h_init
        .write_message_1(&encode_hello(&s.client_hello).expect("encode client hello"))
        .expect("write hublink msg1");
    assert_eq!(hex::encode(&hm1), s.msg1_hex);
    let (hr1_payload, hr1_pub) = h_resp.read_message_1(&hm1).expect("read hublink msg1");
    assert_eq!(decode_hello(&hr1_payload).unwrap(), s.client_hello);
    assert_eq!(hex::encode(hr1_pub), s.client_static_pub);

    let expected_reply = s.server_reply.into_reply();
    let (hr2_msg, hr2_res) = h_resp
        .write_message_2(&encode_hello_reply(&expected_reply).expect("encode reply"))
        .expect("write hublink msg2");
    assert_eq!(hex::encode(&hr2_msg), s.msg2_hex);
    let (hi2_payload, hi2_res) = h_init.read_message_2(&hr2_msg).expect("read hublink msg2");
    assert_eq!(decode_hello_reply(&hi2_payload).unwrap(), expected_reply);
    assert_eq!(hex::encode(hi2_res.handshake_hash), s.handshake_hash_hex);
    assert_eq!(hex::encode(hr2_res.handshake_hash), s.handshake_hash_hex);
    assert_eq!(
        derive_session_verify_key(&hi2_res.handshake_hash),
        s.session_verify_key
    );

    let mut ic = derive_per_lane_ciphers(&hi2_res.k_i2r, &hi2_res.k_r2i, Role::Initiator);
    let mut rc = derive_per_lane_ciphers(&hr2_res.k_i2r, &hr2_res.k_r2i, Role::Responder);

    for sample in &s.per_lane_frames {
        let pt = unhex(&sample.plaintext_hex);
        let wire = if sample.dir == "i2r" {
            ic.encrypt_lane_frame(sample.lane, &pt, MAX_WIRE_FRAME)
                .expect("i2r encrypt")
        } else {
            rc.encrypt_lane_frame(sample.lane, &pt, MAX_WIRE_FRAME)
                .expect("r2i encrypt")
        };
        assert_eq!(hex::encode(&wire), sample.wire_hex);

        let (dec_lane, dec_pt) = if sample.dir == "i2r" {
            rc.decrypt_lane_frame(Some(sample.lane), &wire)
                .expect("i2r decrypt")
        } else {
            ic.decrypt_lane_frame(Some(sample.lane), &wire)
                .expect("r2i decrypt")
        };
        assert_eq!(dec_lane, sample.lane);
        assert_eq!(hex::encode(&dec_pt), sample.plaintext_hex);
    }
}
