//! `captain-mobile-native`: Whitehole Mobile 原生端到端加密与二维码/安全保险库模块。
//!
//! 职责边界：
//! - Noise XXpsk0 配对与 Noise IK 重连全状态机（所有私钥运算严格保留在 Rust 内存空间）；
//! - 60000B 明文分片与 16 MiB 逻辑帧重组；
//! - `agycap://pair` 协议 URI 解析与图片二维码识别（`rqrr`）；
//! - 基于平台密钥保护（Windows DPAPI / 移动端 Keychain-Keystore 抽象）的多电脑绑定保险库。

pub mod noise;
pub mod qr;
pub mod uri;
pub mod vault;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use nsh_core::prelude::*;
use serde::Serialize;

use crate::noise::{NoiseEngine, PeerClientMeta};
use crate::qr::{decode_qr_base64, decode_qr_from_bytes};
use crate::uri::parse_pairing_uri;
use crate::vault::{
    HostVault, PairedHostRecord, cache_process_identity, get_cached_priv_key,
};

#[native_module("captain-mobile-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<CaptainNative>()
        .class::<NoiseSession>();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultSummary {
    device_id: String,
    noise_static_pub_b64: String,
    protector_id: String,
    hosts: Vec<PairedHostRecord>,
}

fn ensure_vault_and_cache() -> Result<HostVault, String> {
    let vault = HostVault::load_or_create_nsh_storage()?;
    cache_process_identity(vault.device_id().to_owned(), vault.noise_static_priv());
    Ok(vault)
}

fn ensure_cached_priv_key() -> Result<[u8; 32], String> {
    if let Some(k) = get_cached_priv_key() {
        return Ok(k);
    }
    let vault = ensure_vault_and_cache()?;
    Ok(vault.noise_static_priv())
}

/// Whitehole 移动端原生安全、配对解析与二维码解码能力集合。
#[module]
pub struct CaptainNative;

#[module]
impl CaptainNative {
    /// 解析并校验 `agycap://pair?...` 配对二维码链接，返回 JSON 字符串。
    pub fn parse_pairing_uri(raw: String) -> Result<String, String> {
        let parsed = parse_pairing_uri(&raw)?;
        serde_json::to_string(&parsed).map_err(|e| format!("序列化配对信息失败: {e}"))
    }

    /// 从 PNG/JPEG 图片二进制字节中识别并解码二维码内容。
    pub fn decode_qr_bytes(bytes: Vec<u8>) -> Result<String, String> {
        decode_qr_from_bytes(&bytes)
    }

    /// 从 Base64 / DataURL 图片数据中识别并解码二维码内容。
    pub fn decode_qr_base64(data: String) -> Result<String, String> {
        decode_qr_base64(&data)
    }

    /// 初始化或加载密封后的设备安全保险库，返回设备公钥身份与已绑定主机列表 JSON。
    pub fn load_vault(cx: &mut ModuleCx) -> Result<String, String> {
        let _ = cx;
        let vault = ensure_vault_and_cache()?;
        let summary = VaultSummary {
            device_id: vault.device_id().to_owned(),
            noise_static_pub_b64: vault.noise_static_pub_b64(),
            protector_id: vault.protector_id().to_owned(),
            hosts: vault.hosts(),
        };
        serde_json::to_string(&summary).map_err(|e| format!("序列化 Vault 状态失败: {e}"))
    }

    /// 持久化一条已审批通过的主机绑定记录（JSON 序列化 `PairedHostRecord`），返回最新主机列表 JSON。
    pub fn save_paired_host(record_json: String, cx: &mut ModuleCx) -> Result<String, String> {
        let _ = cx;
        let record: PairedHostRecord =
            serde_json::from_str(&record_json).map_err(|e| format!("主机记录格式无效: {e}"))?;
        let mut vault = ensure_vault_and_cache()?;
        let hosts = vault.upsert_host(record)?;
        serde_json::to_string(&hosts).map_err(|e| format!("序列化主机列表失败: {e}"))
    }

    /// 更新指定主机的最近连接时间戳。
    pub fn touch_paired_host(host_id: String, cx: &mut ModuleCx) -> Result<bool, String> {
        let _ = cx;
        let mut vault = ensure_vault_and_cache()?;
        vault.touch_host(&host_id)
    }

    /// 从安全保险库中移除指定电脑主机，返回更新后的主机列表 JSON。
    pub fn remove_paired_host(host_id: String, cx: &mut ModuleCx) -> Result<String, String> {
        let _ = cx;
        let mut vault = ensure_vault_and_cache()?;
        let hosts = vault.remove_host(&host_id)?;
        serde_json::to_string(&hosts).map_err(|e| format!("序列化主机列表失败: {e}"))
    }

    /// 创建用于首次配对的 `Noise_XXpsk0` 会话对象（私钥不出 Rust 内存）。
    pub fn create_pair_session(
        pair_uri: String,
        device_name: String,
        platform: String,
        push_token: Option<String>,
        cx: &mut ModuleCx,
    ) -> Result<NoiseSession, String> {
        let _ = cx;
        let priv_key = ensure_cached_priv_key()?;
        let parsed = parse_pairing_uri(&pair_uri)?;
        let meta = PeerClientMeta {
            device_name,
            platform,
            push_token: push_token.unwrap_or_default(),
        };
        let engine = NoiseEngine::new_pair(&priv_key, &parsed, meta)?;
        Ok(NoiseSession {
            engine,
            pending_outbound: None,
        })
    }

    /// 创建用于业务重连的 1-RTT `Noise_IK` 会话对象（私钥不出 Rust 内存）。
    pub fn create_connect_session(
        host_id: String,
        host_noise_pub_b64: String,
        device_name: String,
        platform: String,
        push_token: Option<String>,
        cx: &mut ModuleCx,
    ) -> Result<NoiseSession, String> {
        let _ = cx;
        let priv_key = ensure_cached_priv_key()?;
        let decoded = URL_SAFE_NO_PAD
            .decode(host_noise_pub_b64.trim().as_bytes())
            .map_err(|e| format!("主机 Noise 公钥解码失败: {e}"))?;
        if decoded.len() != 32 {
            return Err("主机 Noise 公钥长度必须为 32 字节".into());
        }
        let mut host_pub = [0u8; 32];
        host_pub.copy_from_slice(&decoded);
        let meta = PeerClientMeta {
            device_name,
            platform,
            push_token: push_token.unwrap_or_default(),
        };
        let engine = NoiseEngine::new_connect(&priv_key, &host_id, &host_pub, meta)?;
        Ok(NoiseSession {
            engine,
            pending_outbound: None,
        })
    }
}

/// 端到端加密通道会话实例，承载 Noise 握手状态与分片加解密上下文。
#[class]
pub struct NoiseSession {
    engine: NoiseEngine,
    pending_outbound: Option<Vec<u8>>,
}

#[class]
impl NoiseSession {
    /// 生成连接打开后立即发送的首个握手包字节。
    pub fn take_initial_handshake(&mut self) -> Result<Vec<u8>, String> {
        self.engine.take_initial_handshake()
    }

    /// 推进服务端握手回包；若配对成功则返回包含 `outboundPacket`（`Msg3` Base64）和 `sas` 的 JSON 字符串。
    pub fn advance_handshake(&mut self, inbound: Vec<u8>) -> Result<String, String> {
        let step = self.engine.advance_handshake(&inbound)?;
        self.pending_outbound = step.outbound_packet.clone();
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct JsStep {
            finished: bool,
            outbound_packet_b64: Option<String>,
            sas: Option<String>,
            host_meta: Option<crate::noise::HostHandshakeMeta>,
        }
        let js_step = JsStep {
            finished: step.finished,
            outbound_packet_b64: step
                .outbound_packet
                .as_ref()
                .map(|b| URL_SAFE_NO_PAD.encode(b)),
            sas: step.sas,
            host_meta: step.host_meta,
        };
        serde_json::to_string(&js_step).map_err(|e| format!("序列化握手结果失败: {e}"))
    }

    /// 取出上一步 `advanceHandshake` 产生的待发送二进制握手响应包（例如 XXpsk0 Msg3）。
    pub fn take_pending_outbound(&mut self) -> Option<Vec<u8>> {
        self.pending_outbound.take()
    }

    /// 将 UTF-8 JSON/文本帧加密拆分为一个或多个二进制分片。
    pub fn encrypt_text(&mut self, text: String) -> Result<Vec<Vec<u8>>, String> {
        self.engine.encrypt_frame(text.as_bytes())
    }

    /// 将任意二进制载荷加密拆分为一个或多个二进制分片。
    pub fn encrypt_bytes(&mut self, bytes: Vec<u8>) -> Result<Vec<Vec<u8>>, String> {
        self.engine.encrypt_frame(&bytes)
    }

    /// 喂入来自 WebSocket 的加密分片；集齐逻辑帧后返回 UTF-8 字符串，未完结返回 `null`。
    pub fn decrypt_chunk_text(&mut self, packet: Vec<u8>) -> Result<Option<String>, String> {
        match self.engine.decrypt_chunk(&packet)? {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| format!("解密帧不是合法 UTF-8 文本: {e}")),
            None => Ok(None),
        }
    }

    /// 喂入来自 WebSocket 的加密分片；集齐逻辑帧后返回完整字节数组，未完结返回 `null`。
    pub fn decrypt_chunk_bytes(&mut self, packet: Vec<u8>) -> Result<Option<Vec<u8>>, String> {
        self.engine.decrypt_chunk(&packet)
    }

    /// 当前通道是否已完成握手进入加密传输态。
    #[getter]
    pub fn is_ready(&self) -> bool {
        self.engine.is_transport_ready()
    }

    /// 返回当前配对握手派生出的 6 位 SAS 验证码（未进入配对传输态前为 `null`）。
    #[getter]
    pub fn sas(&self) -> Option<String> {
        self.engine.sas().map(|s| s.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use qrcode::QrCode;
    use crate::qr::decode_qr_from_bytes;
    use crate::uri::parse_pairing_uri_at;

    #[test]
    fn test_qr_decode_and_uri_validation() {
        let valid_pub = URL_SAFE_NO_PAD.encode([0x11u8; 32]);
        let valid_psk = URL_SAFE_NO_PAD.encode([0x22u8; 32]);
        let uri = format!(
            "agycap://pair?v=1&r=wss%3A%2F%2Frelay.whitehole.bot%2Fws&h=h_abc123&p={valid_pub}&i=p_xyz789&k={valid_psk}&e=2000000000&n=MyMac"
        );

        let code = QrCode::new(uri.as_bytes()).unwrap();
        let img = code
            .render::<image::Luma<u8>>()
            .min_dimensions(280, 280)
            .build();
        let mut png_bytes = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut png_bytes);
        image::ImageEncoder::write_image(
            encoder,
            img.as_raw(),
            img.width(),
            img.height(),
            image::ExtendedColorType::L8,
        )
        .unwrap();

        let decoded = decode_qr_from_bytes(&png_bytes).unwrap();
        assert_eq!(decoded, uri);

        let parsed = parse_pairing_uri_at(&decoded, 1_900_000_000).unwrap();
        assert_eq!(parsed.host_id, "h_abc123");
        assert_eq!(parsed.pair_id, "p_xyz789");
        assert_eq!(parsed.host_name, "MyMac");
        assert_eq!(parsed.relay_url, "wss://relay.whitehole.bot/ws");

        // 过期 URI 必须拒绝
        assert!(parse_pairing_uri_at(&decoded, 2_000_000_001).is_err());

        // 非法 scheme 必须拒绝
        assert!(parse_pairing_uri_at("https://evil.example/pair", 1_000).is_err());

        // 公网明文 ws:// 必须拒绝（loopback 允许 ws://）
        let insecure_pub = URL_SAFE_NO_PAD.encode([0x33u8; 32]);
        let insecure_uri = format!(
            "agycap://pair?v=1&r=ws%3A%2F%2Frelay.example.com%2Fws&h=h_1&p={insecure_pub}&i=p_1&k={valid_psk}&e=2000000000"
        );
        assert!(parse_pairing_uri_at(&insecure_uri, 1_000).is_err());
    }
}
