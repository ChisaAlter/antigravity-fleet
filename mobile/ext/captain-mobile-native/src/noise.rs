use std::fmt;

use serde::{Deserialize, Serialize};
use snow::params::NoiseParams;
use snow::{HandshakeState, TransportState};

use crate::uri::ParsedPairingUri;

pub const PAIR_PATTERN: &str = "Noise_XXpsk0_25519_ChaChaPoly_SHA256";
pub const CONNECT_PATTERN: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
pub const MAX_NOISE_PLAIN_CHUNK: usize = 60_000;
pub const MAX_LOGICAL_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const FLAG_CHUNK_CONTINUE: u8 = 0x00;
pub const FLAG_CHUNK_FINAL: u8 = 0x01;

const MAX_NOISE_PACKET_BUF: usize = 65_535;

/// 计算 `Noise_XXpsk0` 配对阶段标准 Prologue，与 Go `desktop/internal/remote/noise.go` 一致。
pub fn pair_prologue(host_id: &str, pair_id: &str) -> Vec<u8> {
    format!("agy-captain-pair-v1:{host_id}:{pair_id}").into_bytes()
}

/// 计算 `Noise_IK` 业务重连阶段标准 Prologue，与 Go `desktop/internal/remote/noise.go` 一致。
pub fn conn_prologue(host_id: &str) -> Vec<u8> {
    format!("agy-captain-conn-v1:{host_id}").into_bytes()
}

/// 从握手哈希计算 6 位十进制 SAS 校验码（大端前 4 字节 % 1_000_000）。
pub fn derive_sas(handshake_hash: &[u8]) -> String {
    if handshake_hash.len() < 4 {
        return "000000".to_owned();
    }
    let val = u32::from_be_bytes([
        handshake_hash[0],
        handshake_hash[1],
        handshake_hash[2],
        handshake_hash[3],
    ]) % 1_000_000;
    format!("{val:06}")
}

/// 客户端在 Noise 握手密文载荷中携带的设备元信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerClientMeta {
    pub device_name: String,
    pub platform: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub push_token: String,
}

/// 桌面主机在 Noise 握手密文载荷中回传的主机元信息。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostHandshakeMeta {
    #[serde(default)]
    pub host_id: String,
    #[serde(default)]
    pub host_name: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub server_version: String,
}

/// 握手推进后的单步结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeStepResult {
    pub finished: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outbound_packet: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sas: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_meta: Option<HostHandshakeMeta>,
}

/// 分片密文信道包装，复用 Go `ChunkedNoiseConn` 语义（60000B 明文片 + 1B 标志 + 16 MiB 上限）。
pub struct ChunkedNoiseTransport {
    state: TransportState,
    recv_buf: Vec<u8>,
}

impl fmt::Debug for ChunkedNoiseTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChunkedNoiseTransport")
            .field("buffered_bytes", &self.recv_buf.len())
            .finish()
    }
}

impl ChunkedNoiseTransport {
    pub fn new(state: TransportState) -> Self {
        Self {
            state,
            recv_buf: Vec::new(),
        }
    }

    /// 将任意合法逻辑载荷分片并加密为一个或多个 WebSocket Binary 包。
    pub fn encrypt_frame(&mut self, plain: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        if plain.len() > MAX_LOGICAL_FRAME_BYTES {
            return Err(format!("逻辑帧大小超过 {MAX_LOGICAL_FRAME_BYTES} 字节上限"));
        }

        let mut packets = Vec::new();
        let mut out_buf = vec![0u8; MAX_NOISE_PACKET_BUF];
        let mut chunk_buf = Vec::with_capacity(MAX_NOISE_PLAIN_CHUNK + 1);

        if plain.is_empty() {
            chunk_buf.push(FLAG_CHUNK_FINAL);
            let n = self
                .state
                .write_message(&chunk_buf, &mut out_buf)
                .map_err(|e| format!("Noise 加密空帧失败: {e}"))?;
            packets.push(out_buf[..n].to_vec());
            return Ok(packets);
        }

        let total_chunks = (plain.len() + MAX_NOISE_PLAIN_CHUNK - 1) / MAX_NOISE_PLAIN_CHUNK;
        for (idx, slice) in plain.chunks(MAX_NOISE_PLAIN_CHUNK).enumerate() {
            chunk_buf.clear();
            let flag = if idx + 1 == total_chunks {
                FLAG_CHUNK_FINAL
            } else {
                FLAG_CHUNK_CONTINUE
            };
            chunk_buf.push(flag);
            chunk_buf.extend_from_slice(slice);

            let n = self
                .state
                .write_message(&chunk_buf, &mut out_buf)
                .map_err(|e| format!("Noise 加密分片失败: {e}"))?;
            packets.push(out_buf[..n].to_vec());
        }

        Ok(packets)
    }

    /// 解密单个 WebSocket Binary 分片；集齐 `FLAG_CHUNK_FINAL` 后返回完整逻辑帧。
    pub fn decrypt_chunk(&mut self, packet: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let mut plain_chunk = vec![0u8; MAX_NOISE_PACKET_BUF];
        let n = self
            .state
            .read_message(packet, &mut plain_chunk)
            .map_err(|e| format!("Noise 解密失败: {e}"))?;
        if n == 0 {
            self.recv_buf.clear();
            return Err("解密后的 Noise 分片缺少标志字节".into());
        }

        let flag = plain_chunk[0];
        let body = &plain_chunk[1..n];
        if flag != FLAG_CHUNK_CONTINUE && flag != FLAG_CHUNK_FINAL {
            self.recv_buf.clear();
            return Err(format!("非法的 Noise 分片标志位: 0x{flag:02x}"));
        }

        if self.recv_buf.len().saturating_add(body.len()) > MAX_LOGICAL_FRAME_BYTES {
            self.recv_buf.clear();
            return Err(format!(
                "重组后逻辑帧超过 {MAX_LOGICAL_FRAME_BYTES} 字节上限"
            ));
        }
        self.recv_buf.extend_from_slice(body);

        if flag == FLAG_CHUNK_FINAL {
            Ok(Some(std::mem::take(&mut self.recv_buf)))
        } else {
            Ok(None)
        }
    }
}

enum SessionInner {
    PairReady {
        hs: Box<HandshakeState>,
        expected_host_pub: [u8; 32],
        client_meta: PeerClientMeta,
    },
    PairAwaitMsg2 {
        hs: Box<HandshakeState>,
        expected_host_pub: [u8; 32],
        client_meta: PeerClientMeta,
    },
    ConnectReady {
        hs: Box<HandshakeState>,
        expected_host_pub: [u8; 32],
        client_meta: PeerClientMeta,
    },
    ConnectAwaitMsg2 {
        hs: Box<HandshakeState>,
        expected_host_pub: [u8; 32],
    },
    Transport {
        transport: ChunkedNoiseTransport,
        sas: Option<String>,
        host_meta: Option<HostHandshakeMeta>,
    },
    Failed(String),
}

/// 移动端端到端加密核心状态机（同时支持 `Noise_XXpsk0` 首次配对与 `Noise_IK` 1-RTT 重连）。
pub struct NoiseEngine {
    inner: SessionInner,
}

impl fmt::Debug for NoiseEngine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NoiseEngine")
            .field("ready", &self.is_transport_ready())
            .finish()
    }
}

impl NoiseEngine {
    /// 构建首次配对使用的 `Noise_XXpsk0` Initiator 会话。
    pub fn new_pair(
        local_priv: &[u8; 32],
        parsed: &ParsedPairingUri,
        client_meta: PeerClientMeta,
    ) -> Result<Self, String> {
        let expected_host_pub = parsed.host_noise_pub_bytes()?;
        let psk = parsed.pair_psk_bytes()?;
        let params: NoiseParams = PAIR_PATTERN
            .parse()
            .map_err(|e| format!("Noise 参数解析失败: {e}"))?;
        let prologue = pair_prologue(&parsed.host_id, &parsed.pair_id);
        let hs = snow::Builder::new(params)
            .prologue(&prologue)
            .local_private_key(local_priv)
            .psk(0, &psk)
            .build_initiator()
            .map_err(|e| format!("初始化 XXpsk0 握手失败: {e}"))?;

        Ok(Self {
            inner: SessionInner::PairReady {
                hs: Box::new(hs),
                expected_host_pub,
                client_meta,
            },
        })
    }

    /// 构建已信任主机的 1-RTT `Noise_IK` Initiator 会话。
    pub fn new_connect(
        local_priv: &[u8; 32],
        host_id: &str,
        host_noise_pub: &[u8; 32],
        client_meta: PeerClientMeta,
    ) -> Result<Self, String> {
        let trimmed_host = host_id.trim();
        if trimmed_host.is_empty() {
            return Err("hostId 不能为空".into());
        }
        let params: NoiseParams = CONNECT_PATTERN
            .parse()
            .map_err(|e| format!("Noise 参数解析失败: {e}"))?;
        let prologue = conn_prologue(trimmed_host);
        let hs = snow::Builder::new(params)
            .prologue(&prologue)
            .local_private_key(local_priv)
            .remote_public_key(host_noise_pub)
            .build_initiator()
            .map_err(|e| format!("初始化 IK 握手失败: {e}"))?;

        Ok(Self {
            inner: SessionInner::ConnectReady {
                hs: Box::new(hs),
                expected_host_pub: *host_noise_pub,
                client_meta,
            },
        })
    }

    pub fn is_transport_ready(&self) -> bool {
        matches!(self.inner, SessionInner::Transport { .. })
    }

    pub fn sas(&self) -> Option<&str> {
        match &self.inner {
            SessionInner::Transport { sas, .. } => sas.as_deref(),
            _ => None,
        }
    }

    pub fn host_meta(&self) -> Option<&HostHandshakeMeta> {
        match &self.inner {
            SessionInner::Transport { host_meta, .. } => host_meta.as_ref(),
            _ => None,
        }
    }

    /// 生成连接建立后应立即发送的 Initiator 首包（`XXpsk0 Msg1` 或 `IK Msg1`）。
    pub fn take_initial_handshake(&mut self) -> Result<Vec<u8>, String> {
        let state = std::mem::replace(
            &mut self.inner,
            SessionInner::Failed("握手状态已消费".into()),
        );
        match state {
            SessionInner::PairReady {
                mut hs,
                expected_host_pub,
                client_meta,
            } => {
                let mut out = vec![0u8; MAX_NOISE_PACKET_BUF];
                let n = hs
                    .write_message(&[], &mut out)
                    .map_err(|e| format!("写入 XXpsk0 Msg1 失败: {e}"))?;
                self.inner = SessionInner::PairAwaitMsg2 {
                    hs,
                    expected_host_pub,
                    client_meta,
                };
                Ok(out[..n].to_vec())
            }
            SessionInner::ConnectReady {
                mut hs,
                expected_host_pub,
                client_meta,
            } => {
                let payload = serde_json::to_vec(&client_meta)
                    .map_err(|e| format!("序列化客户端握手元信息失败: {e}"))?;
                let mut out = vec![0u8; MAX_NOISE_PACKET_BUF];
                let n = hs
                    .write_message(&payload, &mut out)
                    .map_err(|e| format!("写入 IK Msg1 失败: {e}"))?;
                self.inner = SessionInner::ConnectAwaitMsg2 {
                    hs,
                    expected_host_pub,
                };
                Ok(out[..n].to_vec())
            }
            SessionInner::Failed(msg) => {
                self.inner = SessionInner::Failed(msg.clone());
                Err(msg)
            }
            other => {
                self.inner = other;
                Err("初始握手包已发送，请勿重复调用".into())
            }
        }
    }

    /// 处理对端返回的握手响应消息，并完成校验与传输态切换。
    pub fn advance_handshake(&mut self, inbound: &[u8]) -> Result<HandshakeStepResult, String> {
        let state = std::mem::replace(
            &mut self.inner,
            SessionInner::Failed("握手处理失败".into()),
        );
        match state {
            SessionInner::PairAwaitMsg2 {
                mut hs,
                expected_host_pub,
                client_meta,
            } => {
                let mut host_payload = vec![0u8; MAX_NOISE_PACKET_BUF];
                let pn = hs.read_message(inbound, &mut host_payload).map_err(|e| {
                    format!("读取 XXpsk0 Msg2 失败（请确认配对二维码未过期或未被篡改）: {e}")
                })?;

                let peer_static = hs
                    .get_remote_static()
                    .ok_or_else(|| "主机端未提供静态公钥".to_owned())?;
                if peer_static != expected_host_pub {
                    return Err("电脑静态公钥与二维码声明不一致，已拒绝连接".into());
                }

                let host_meta = if pn > 0 {
                    Some(
                        serde_json::from_slice::<HostHandshakeMeta>(&host_payload[..pn])
                            .map_err(|e| format!("解析主机握手元信息失败: {e}"))?,
                    )
                } else {
                    None
                };

                let client_bytes = serde_json::to_vec(&client_meta)
                    .map_err(|e| format!("序列化设备信息失败: {e}"))?;
                let mut m3 = vec![0u8; MAX_NOISE_PACKET_BUF];
                let m3_len = hs
                    .write_message(&client_bytes, &mut m3)
                    .map_err(|e| format!("写入 XXpsk0 Msg3 失败: {e}"))?;

                let sas = derive_sas(hs.get_handshake_hash());
                let transport = hs
                    .into_transport_mode()
                    .map_err(|e| format!("XXpsk0 切换加密传输态失败: {e}"))?;

                self.inner = SessionInner::Transport {
                    transport: ChunkedNoiseTransport::new(transport),
                    sas: Some(sas.clone()),
                    host_meta: host_meta.clone(),
                };

                Ok(HandshakeStepResult {
                    finished: true,
                    outbound_packet: Some(m3[..m3_len].to_vec()),
                    sas: Some(sas),
                    host_meta,
                })
            }
            SessionInner::ConnectAwaitMsg2 {
                mut hs,
                expected_host_pub,
            } => {
                let mut host_payload = vec![0u8; MAX_NOISE_PACKET_BUF];
                let pn = hs
                    .read_message(inbound, &mut host_payload)
                    .map_err(|e| format!("读取 IK Msg2 失败: {e}"))?;

                if let Some(peer_static) = hs.get_remote_static() {
                    if peer_static != expected_host_pub {
                        return Err("电脑静态公钥校验失败".into());
                    }
                }

                let host_meta = if pn > 0 {
                    Some(
                        serde_json::from_slice::<HostHandshakeMeta>(&host_payload[..pn])
                            .map_err(|e| format!("解析主机元信息失败: {e}"))?,
                    )
                } else {
                    None
                };

                let transport = hs
                    .into_transport_mode()
                    .map_err(|e| format!("IK 切换加密传输态失败: {e}"))?;

                self.inner = SessionInner::Transport {
                    transport: ChunkedNoiseTransport::new(transport),
                    sas: None,
                    host_meta: host_meta.clone(),
                };

                Ok(HandshakeStepResult {
                    finished: true,
                    outbound_packet: None,
                    sas: None,
                    host_meta,
                })
            }
            SessionInner::Failed(msg) => {
                self.inner = SessionInner::Failed(msg.clone());
                Err(msg)
            }
            other => {
                self.inner = other;
                Err("当前阶段不接受握手响应包".into())
            }
        }
    }

    pub fn encrypt_frame(&mut self, plain: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        match &mut self.inner {
            SessionInner::Transport { transport, .. } => transport.encrypt_frame(plain),
            _ => Err("加密通道尚未完成握手".into()),
        }
    }

    pub fn decrypt_chunk(&mut self, packet: &[u8]) -> Result<Option<Vec<u8>>, String> {
        match &mut self.inner {
            SessionInner::Transport { transport, .. } => transport.decrypt_chunk(packet),
            _ => Err("加密通道尚未完成握手".into()),
        }
    }
}

/// 使用 `snow` 生成标准 X25519 静态密钥对。
pub fn generate_x25519_keypair() -> Result<([u8; 32], [u8; 32]), String> {
    let params: NoiseParams = CONNECT_PATTERN
        .parse()
        .map_err(|e| format!("Noise 参数解析失败: {e}"))?;
    let kp = snow::Builder::new(params)
        .generate_keypair()
        .map_err(|e| format!("生成 X25519 密钥对失败: {e}"))?;
    if kp.public.len() != 32 || kp.private.len() != 32 {
        return Err("生成的密钥长度异常".into());
    }
    let mut pub_k = [0u8; 32];
    let mut priv_k = [0u8; 32];
    pub_k.copy_from_slice(&kp.public);
    priv_k.copy_from_slice(&kp.private);
    Ok((pub_k, priv_k))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use snow::resolvers::{CryptoResolver, DefaultResolver};
    use snow::types::{Cipher, Dh, Hash, Random};

    struct FixedDh {
        inner: Box<dyn Dh>,
        fixed_priv: [u8; 32],
    }

    impl Dh for FixedDh {
        fn name(&self) -> &'static str {
            self.inner.name()
        }
        fn pub_len(&self) -> usize {
            self.inner.pub_len()
        }
        fn priv_len(&self) -> usize {
            self.inner.priv_len()
        }
        fn set(&mut self, privkey: &[u8]) {
            self.inner.set(privkey);
        }
        fn generate(&mut self, _rng: &mut dyn Random) {
            self.inner.set(&self.fixed_priv);
        }
        fn pubkey(&self) -> &[u8] {
            self.inner.pubkey()
        }
        fn privkey(&self) -> &[u8] {
            self.inner.privkey()
        }
        fn dh(&self, pubkey: &[u8], out: &mut [u8]) -> Result<(), snow::Error> {
            self.inner.dh(pubkey, out)
        }
    }

    struct FixedEphemeralResolver {
        ephemeral_priv: [u8; 32],
        default: DefaultResolver,
    }

    impl CryptoResolver for FixedEphemeralResolver {
        fn resolve_rng(&self) -> Option<Box<dyn Random>> {
            self.default.resolve_rng()
        }
        fn resolve_dh(&self, choice: &snow::params::DHChoice) -> Option<Box<dyn Dh>> {
            self.default.resolve_dh(choice).map(|inner| {
                Box::new(FixedDh {
                    inner,
                    fixed_priv: self.ephemeral_priv,
                }) as Box<dyn Dh>
            })
        }
        fn resolve_hash(&self, choice: &snow::params::HashChoice) -> Option<Box<dyn Hash>> {
            self.default.resolve_hash(choice)
        }
        fn resolve_cipher(
            &self,
            choice: &snow::params::CipherChoice,
        ) -> Option<Box<dyn Cipher>> {
            self.default.resolve_cipher(choice)
        }
    }

    #[test]
    fn test_deterministic_noise_xxpsk0_vector_matches_go() {
        let mut init_priv = [0u8; 32];
        let mut resp_priv = [0u8; 32];
        let mut psk = [0u8; 32];
        for i in 0..32 {
            init_priv[i] = 0x10 + i as u8;
            resp_priv[i] = 0x40 + i as u8;
            psk[i] = 0x80 + i as u8;
        }

        let host_id = "h_test_vector_host";
        let pair_id = "p_test_vector_pair";
        let prologue = pair_prologue(host_id, pair_id);
        let params: NoiseParams = PAIR_PATTERN.parse().unwrap();

        let mut hs_init = snow::Builder::with_resolver(
            params.clone(),
            Box::new(FixedEphemeralResolver {
                ephemeral_priv: init_priv,
                default: DefaultResolver,
            }),
        )
        .prologue(&prologue)
        .local_private_key(&init_priv)
        .psk(0, &psk)
        .build_initiator()
        .unwrap();

        let mut hs_resp = snow::Builder::with_resolver(
            params,
            Box::new(FixedEphemeralResolver {
                ephemeral_priv: resp_priv,
                default: DefaultResolver,
            }),
        )
        .prologue(&prologue)
        .local_private_key(&resp_priv)
        .psk(0, &psk)
        .build_responder()
        .unwrap();

        let mut buf = vec![0u8; 65535];
        let mut read_buf = vec![0u8; 65535];

        let n1 = hs_init.write_message(&[], &mut buf).unwrap();
        hs_resp.read_message(&buf[..n1], &mut read_buf).unwrap();

        let n2 = hs_resp
            .write_message(br#"{"hostId":"h_test_vector_host"}"#, &mut buf)
            .unwrap();
        hs_init.read_message(&buf[..n2], &mut read_buf).unwrap();

        let n3 = hs_init
            .write_message(br#"{"deviceName":"TestPhone"}"#, &mut buf)
            .unwrap();
        hs_resp.read_message(&buf[..n3], &mut read_buf).unwrap();

        let hash_init = hs_init.get_handshake_hash();
        let hash_resp = hs_resp.get_handshake_hash();
        assert_eq!(hash_init, hash_resp);

        let sas = derive_sas(hash_init);
        let hs_hash_b64 = URL_SAFE_NO_PAD.encode(hash_init);
        assert_eq!(sas, "520141");
        assert_eq!(hs_hash_b64, "bAjczR3nJ5AMok8YFhNOr8uTGaVk3klo0xrCvnGoXzQ");

        let mut t_init = ChunkedNoiseTransport::new(hs_init.into_transport_mode().unwrap());
        let mut t_resp = ChunkedNoiseTransport::new(hs_resp.into_transport_mode().unwrap());
        let packets = t_init.encrypt_frame(b"ok").unwrap();
        assert_eq!(packets.len(), 1);
        let plain = t_resp.decrypt_chunk(&packets[0]).unwrap().unwrap();
        assert_eq!(plain, b"ok");
    }

    #[test]
    fn test_chunking_roundtrip_and_16mib_limit() {
        let (_, init_priv) = generate_x25519_keypair().unwrap();
        let (resp_pub, resp_priv) = generate_x25519_keypair().unwrap();
        let host_id = "h_chunk_host";
        let params: NoiseParams = CONNECT_PATTERN.parse().unwrap();
        let prologue = conn_prologue(host_id);

        let mut hs_init = snow::Builder::new(params.clone())
            .prologue(&prologue)
            .local_private_key(&init_priv)
            .remote_public_key(&resp_pub)
            .build_initiator()
            .unwrap();
        let mut hs_resp = snow::Builder::new(params)
            .prologue(&prologue)
            .local_private_key(&resp_priv)
            .build_responder()
            .unwrap();

        let mut b1 = vec![0u8; 65535];
        let mut b2 = vec![0u8; 65535];
        let n1 = hs_init.write_message(b"c1", &mut b1).unwrap();
        hs_resp.read_message(&b1[..n1], &mut b2).unwrap();
        let n2 = hs_resp.write_message(b"s2", &mut b1).unwrap();
        hs_init.read_message(&b1[..n2], &mut b2).unwrap();

        let mut t_init = ChunkedNoiseTransport::new(hs_init.into_transport_mode().unwrap());
        let mut t_resp = ChunkedNoiseTransport::new(hs_resp.into_transport_mode().unwrap());

        // 超过 3 片（205 KiB）往返测试
        let mut payload = Vec::with_capacity(205_000);
        for i in 0..205_000_usize {
            payload.push((i % 251) as u8);
        }
        let chunks = t_init.encrypt_frame(&payload).unwrap();
        assert_eq!(chunks.len(), 4);

        for (i, c) in chunks.iter().enumerate() {
            let out = t_resp.decrypt_chunk(c).unwrap();
            if i + 1 < chunks.len() {
                assert!(out.is_none());
            } else {
                assert_eq!(out.unwrap(), payload);
            }
        }

        // 超过 16 MiB 上限必须拒绝
        let oversized = vec![0x42u8; MAX_LOGICAL_FRAME_BYTES + 1];
        assert!(t_init.encrypt_frame(&oversized).is_err());

        // 空帧同样应安全加解密
        let empty_pkts = t_init.encrypt_frame(&[]).unwrap();
        assert_eq!(empty_pkts.len(), 1);
        assert_eq!(t_resp.decrypt_chunk(&empty_pkts[0]).unwrap().unwrap(), b"");
    }
}
