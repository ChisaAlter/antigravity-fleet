use std::net::IpAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use url::Url;

/// 解析并通过校验的桌面主机配对二维码载荷。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPairingUri {
    pub version: u32,
    pub relay_url: String,
    pub host_id: String,
    pub host_noise_pub_b64: String,
    pub pair_id: String,
    pub pair_psk_b64: String,
    pub expires_unix: i64,
    pub host_name: String,
}

impl ParsedPairingUri {
    /// 返回解码后的 32 字节主机静态 X25519 公钥。
    pub fn host_noise_pub_bytes(&self) -> Result<[u8; 32], String> {
        decode_b64url_32(&self.host_noise_pub_b64, "p")
    }

    /// 返回解码后的 32 字节一次性配对预共享密钥。
    pub fn pair_psk_bytes(&self) -> Result<[u8; 32], String> {
        decode_b64url_32(&self.pair_psk_b64, "k")
    }
}

/// 返回当前 Unix 秒级时间戳。
pub fn current_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 解析并校验 `agycap://pair?v=1&...` 配对链接（使用当前系统时间校验有效期）。
pub fn parse_pairing_uri(raw: &str) -> Result<ParsedPairingUri, String> {
    parse_pairing_uri_at(raw, current_unix_seconds())
}

/// 解析并校验 `agycap://pair?v=1&...` 配对链接（指定参考时间用于测试）。
pub fn parse_pairing_uri_at(raw: &str, now_unix: i64) -> Result<ParsedPairingUri, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("配对链接不能为空".into());
    }

    let parsed = Url::parse(trimmed).map_err(|e| format!("配对链接格式无效: {e}"))?;
    if !parsed.scheme().eq_ignore_ascii_case("agycap") {
        return Err(format!("不支持的配对协议: {}", parsed.scheme()));
    }
    if parsed.host_str() != Some("pair") {
        return Err("配对链接主机段必须为 pair".into());
    }

    let mut v: Option<String> = None;
    let mut r: Option<String> = None;
    let mut h: Option<String> = None;
    let mut p: Option<String> = None;
    let mut i: Option<String> = None;
    let mut k: Option<String> = None;
    let mut e: Option<String> = None;
    let mut n: Option<String> = None;

    for (key, val) in parsed.query_pairs() {
        let value = val.into_owned();
        match key.as_ref() {
            "v" => v = Some(value),
            "r" => r = Some(value),
            "h" => h = Some(value),
            "p" => p = Some(value),
            "i" => i = Some(value),
            "k" => k = Some(value),
            "e" => e = Some(value),
            "n" => n = Some(value),
            _ => {}
        }
    }

    let version_str = v.unwrap_or_default();
    if version_str.trim() != "1" {
        return Err(format!("不支持的配对协议版本: {version_str}"));
    }

    let relay_url = normalize_relay_url(r.as_deref().unwrap_or(""))?;
    let host_id = h.unwrap_or_default().trim().to_owned();
    if host_id.is_empty() {
        return Err("配对链接缺少主机标识 h".into());
    }
    let pair_id = i.unwrap_or_default().trim().to_owned();
    if pair_id.is_empty() {
        return Err("配对链接缺少配对会话标识 i".into());
    }

    let host_pub_raw = p.unwrap_or_default();
    let host_pub = decode_b64url_32(&host_pub_raw, "p")?;
    let host_noise_pub_b64 = URL_SAFE_NO_PAD.encode(host_pub);

    let psk_raw = k.unwrap_or_default();
    let psk = decode_b64url_32(&psk_raw, "k")?;
    let pair_psk_b64 = URL_SAFE_NO_PAD.encode(psk);

    let exp_str = e.unwrap_or_default();
    let expires_unix = exp_str
        .trim()
        .parse::<i64>()
        .map_err(|_| "配对链接过期时间格式无效".to_owned())?;
    if expires_unix <= now_unix {
        return Err("配对二维码已过期，请在电脑端重新生成".into());
    }

    let host_name = n
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| host_id.clone());

    Ok(ParsedPairingUri {
        version: 1,
        relay_url,
        host_id,
        host_noise_pub_b64,
        pair_id,
        pair_psk_b64,
        expires_unix,
        host_name,
    })
}

/// 标准化并校验证书中继 WebSocket 地址（公网强制 `wss://`，本机回环允许 `ws://`）。
pub fn normalize_relay_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("中继地址不能为空".into());
    }
    let mut parsed = Url::parse(trimmed).map_err(|e| format!("中继地址格式无效: {e}"))?;
    match parsed.scheme().to_ascii_lowercase().as_str() {
        "https" => {
            parsed
                .set_scheme("wss")
                .map_err(|_| "无法将 https 转换为 wss".to_owned())?;
        }
        "http" => {
            parsed
                .set_scheme("ws")
                .map_err(|_| "无法将 http 转换为 ws".to_owned())?;
        }
        "wss" | "ws" => {}
        other => return Err(format!("中继地址必须使用 wss:// 或 ws:// 协议: {other}")),
    }

    let host = parsed
        .host_str()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "中继地址缺少主机名".to_owned())?
        .to_owned();

    if parsed.scheme().eq_ignore_ascii_case("ws") && !is_loopback_host(&host) {
        return Err("公网中继地址必须使用加密的 wss:// 协议".into());
    }

    if parsed.path().is_empty() || parsed.path() == "/" {
        parsed.set_path("/ws");
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed.to_string())
}

fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if normalized == "localhost" || normalized == "127.0.0.1" || normalized == "::1" {
        return true;
    }
    normalized
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

fn decode_b64url_32(raw: &str, field: &str) -> Result<[u8; 32], String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("配对链接缺少公钥或密钥参数 {field}"));
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(trimmed.as_bytes())
        .map_err(|e| format!("参数 {field} Base64URL 解码失败: {e}"))?;
    if decoded.len() != 32 {
        return Err(format!("参数 {field} 长度必须为 32 字节（实际 {} 字节）", decoded.len()));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&decoded);
    Ok(out)
}
