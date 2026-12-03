use base64::Engine;
use base64::engine::general_purpose::STANDARD;

/// 从 PNG/JPEG 等图片字节中识别并解码二维码文本（优先返回 `agycap://` 链接）。
pub fn decode_qr_from_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("二维码图片数据为空".into());
    }
    let img = image::load_from_memory(bytes).map_err(|e| format!("无法解析图片数据: {e}"))?;
    let luma = img.to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(luma);
    let grids = prepared.detect_grids();
    if grids.is_empty() {
        return Err("未在图片中识别到有效的二维码".into());
    }

    let mut fallback: Option<String> = None;
    let mut last_err: Option<String> = None;
    for grid in grids {
        match grid.decode() {
            Ok((_meta, content)) => {
                let trimmed = content.trim().to_owned();
                if trimmed.starts_with("agycap://") {
                    return Ok(trimmed);
                }
                if fallback.is_none() && !trimmed.is_empty() {
                    fallback = Some(trimmed);
                }
            }
            Err(e) => {
                last_err = Some(format!("{e:?}"));
            }
        }
    }

    if let Some(found) = fallback {
        return Ok(found);
    }
    Err(format!(
        "二维码解码失败: {}",
        last_err.unwrap_or_else(|| "未知内容".into())
    ))
}

/// 从 Base64（支持 `data:image/...;base64,` 前缀）解码图片并识别二维码文本。
pub fn decode_qr_base64(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    let b64 = match trimmed.find("base64,") {
        Some(idx) => &trimmed[idx + "base64,".len()..],
        None => trimmed,
    };
    let bytes = STANDARD
        .decode(b64.trim().as_bytes())
        .map_err(|e| format!("图片 Base64 解码失败: {e}"))?;
    decode_qr_from_bytes(&bytes)
}
