use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64_STD;
use captain_mobile_native::noise::{NoiseEngine, PeerClientMeta};
use captain_mobile_native::qr::decode_qr_base64;
use captain_mobile_native::uri::parse_pairing_uri;
use captain_mobile_native::vault::{HostVault, PairedHostRecord};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn repo_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .expect("unable to resolve repo root from CARGO_MANIFEST_DIR")
        .to_path_buf()
}

fn build_go_binary(module_dir: &Path, pkg: &str, out_path: &Path) {
    let status = Command::new("go")
        .arg("build")
        .arg("-o")
        .arg(out_path)
        .arg(pkg)
        .current_dir(module_dir)
        .status()
        .unwrap_or_else(|e| panic!("failed to invoke go build in {}: {e}", module_dir.display()));
    assert!(
        status.success(),
        "go build {pkg} in {} failed with {status}",
        module_dir.display()
    );
}

async fn reserve_loopback_addr() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap().to_string()
}

async fn wait_for_healthz(addr: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect(addr).await {
            let req = format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
            if stream.write_all(req.as_bytes()).await.is_ok() {
                let mut buf = [0u8; 256];
                if let Ok(n) = stream.read(&mut buf).await {
                    let s = String::from_utf8_lossy(&buf[..n]);
                    if s.contains("200 OK") {
                        return;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("relay-server at {addr} did not become healthy within 10s");
}

async fn wait_for_endpoint_file(path: &Path) -> (u16, String) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let (Some(port), Some(token)) = (v["port"].as_u64(), v["token"].as_str()) {
                    if port > 0 && !token.is_empty() {
                        return (port as u16, token.to_owned());
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("desktop endpoint file {} did not populate in time", path.display());
}

type WsStream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

async fn read_ws_binary(ws: &mut WsStream) -> Vec<u8> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let next = tokio::time::timeout_at(deadline, ws.next())
            .await
            .expect("timed out waiting for binary WebSocket message");
        match next {
            Some(Ok(Message::Binary(data))) => return data.to_vec(),
            Some(Ok(Message::Ping(p))) => {
                let _ = ws.send(Message::Pong(p)).await;
            }
            Some(Ok(other)) => panic!("expected binary WS frame, got {other:?}"),
            Some(Err(e)) => panic!("WebSocket read error: {e}"),
            None => panic!("WebSocket closed unexpectedly while expecting binary frame"),
        }
    }
}

async fn read_noise_json(ws: &mut WsStream, engine: &mut NoiseEngine) -> Value {
    loop {
        let pkt = read_ws_binary(ws).await;
        if let Some(frame) = engine
            .decrypt_chunk(&pkt)
            .expect("Noise decrypt_chunk failed")
        {
            return serde_json::from_slice::<Value>(&frame).expect("invalid decrypted JSON frame");
        }
    }
}

async fn send_noise_json(ws: &mut WsStream, engine: &mut NoiseEngine, val: &Value) {
    let text = serde_json::to_vec(val).unwrap();
    let pkts = engine.encrypt_frame(&text).unwrap();
    for pkt in pkts {
        ws.send(Message::Binary(pkt.into())).await.unwrap();
    }
}

async fn local_rpc(ws: &mut WsStream, id: &str, method: &str, params: Value) -> Result<Value, Value> {
    let req = json!({
        "type": "rpc",
        "id": id,
        "method": method,
        "params": params,
    });
    ws.send(Message::Text(req.to_string().into()))
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let msg = tokio::time::timeout_at(deadline, ws.next())
            .await
            .expect("local RPC timed out");
        match msg {
            Some(Ok(Message::Text(txt))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if v["type"] == "rpc_result" && v["id"] == id {
                        if !v["error"].is_null() {
                            return Err(v["error"].clone());
                        }
                        return Ok(v["result"].clone());
                    }
                }
            }
            Some(Ok(Message::Ping(p))) => {
                let _ = ws.send(Message::Pong(p)).await;
            }
            Some(Ok(_)) => {}
            other => panic!("unexpected local WS response for {method}: {other:?}"),
        }
    }
}

async fn remote_rpc(
    ws: &mut WsStream,
    engine: &mut NoiseEngine,
    id: &str,
    method: &str,
    params: Value,
) -> Result<Value, Value> {
    send_noise_json(
        ws,
        engine,
        &json!({
            "type": "rpc",
            "id": id,
            "method": method,
            "params": params,
        }),
    )
    .await;

    loop {
        let frame = read_noise_json(ws, engine).await;
        if frame["type"] == "rpc_result" && frame["id"] == id {
            if !frame["error"].is_null() {
                return Err(frame["error"].clone());
            }
            return Ok(frame["result"].clone());
        }
    }
}

fn make_valid_png_data_url() -> (String, String) {
    let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([37, 99, 235, 255]));
    let mut png = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png);
    image::ImageEncoder::write_image(encoder, img.as_raw(), 2, 2, image::ExtendedColorType::Rgba8)
        .unwrap();
    let b64 = B64_STD.encode(&png);
    (format!("data:image/png;base64,{b64}"), b64)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_go_rust_multiprocess_e2e() {
    let root = repo_root();
    assert!(
        root.join("dist").join("ui").join("index.html").exists(),
        "dist/ui/index.html must exist before building captain-desktop; run npm run build:ui first"
    );

    let tmp = tempfile::Builder::new().prefix("whitehole-e2e-").tempdir().unwrap();
    let bin_ext = if cfg!(windows) { ".exe" } else { "" };
    let relay_bin = tmp.path().join(format!("relay-server{bin_ext}"));
    let desktop_bin = tmp.path().join(format!("captain-desktop{bin_ext}"));

    build_go_binary(&root.join("relay"), "./cmd/relay-server", &relay_bin);
    build_go_binary(&root.join("desktop"), "./cmd/captain-desktop", &desktop_bin);

    // 1. 启动真实外部 Go 中继进程
    let relay_addr = reserve_loopback_addr().await;
    let relay_ws_url = format!("ws://{relay_addr}/ws");
    let _relay_guard = ChildGuard::new(
        Command::new(&relay_bin)
            .args(["-addr", &relay_addr])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn relay-server"),
    );
    wait_for_healthz(&relay_addr).await;

    // 2. 启动真实无头 captain-desktop 进程
    let data_dir = tmp.path().join("desktop-data");
    let ws_parent = tmp.path().join("workspaces");
    let ws_dir = ws_parent.join("demo-repo");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&ws_dir).unwrap();
    fs::write(ws_dir.join("README.md"), "# Whitehole Go-Rust E2E\n").unwrap();

    let endpoint_file = tmp.path().join("desktop-endpoint.json");
    let local_token = "e2e_local_secret_token_999";
    let _desktop_guard = ChildGuard::new(
        Command::new(&desktop_bin)
            .args([
                "--headless-server",
                "--port",
                "0",
                "--data-dir",
                data_dir.to_str().unwrap(),
                "--token",
                local_token,
                "--endpoint-file",
                endpoint_file.to_str().unwrap(),
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn captain-desktop"),
    );
    let (desktop_port, desktop_token) = wait_for_endpoint_file(&endpoint_file).await;
    assert_eq!(desktop_token, local_token);

    // 3. 建立本机管理 WebSocket，配置远程中继、头像与带 APIKey 的自定义模型
    let local_ws_url = format!("ws://127.0.0.1:{desktop_port}/ws");
    let (mut local_ws, _) = connect_async(&local_ws_url).await.unwrap();
    local_ws
        .send(Message::Text(
            json!({"type":"auth","token": local_token})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let auth_txt = match local_ws.next().await.unwrap().unwrap() {
        Message::Text(s) => s,
        other => panic!("expected auth_ok text, got {other:?}"),
    };
    assert!(auth_txt.contains("\"auth_ok\""));
    local_ws
        .send(Message::Text(
            json!({"type":"subscribe","sinceSeq":0})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let _ = local_ws.next().await.unwrap().unwrap(); // local snapshot

    let (png_data_url, png_b64) = make_valid_png_data_url();
    let avatar_res = local_rpc(
        &mut local_ws,
        "av_save",
        "desktop.saveAvatar",
        json!({"dataUrl": png_data_url, "mimeType": "image/png"}),
    )
    .await
    .expect("desktop.saveAvatar");
    let avatar_spec = avatar_res["avatar"].as_str().unwrap().to_owned();

    local_rpc(
        &mut local_ws,
        "cfg_models",
        "settings.update",
        json!({
            "settings": {
                "knownProjects": [{"path": ws_dir, "name": "demo-repo", "isGit": false}],
                "customModels": [{
                    "id": "cm_secret_e2e",
                    "name": "E2E Secret Model",
                    "protocol": "openai",
                    "baseUrl": "https://api.example.com/v1",
                    "apiKey": "sk-super-secret-token-123456",
                    "modelId": "gpt-4o",
                    "enabled": true
                }]
            }
        }),
    )
    .await
    .expect("settings.update");

    local_rpc(
        &mut local_ws,
        "cfg_remote",
        "remote.updateConfig",
        json!({
            "enabled": true,
            "relayUrl": relay_ws_url,
            "hostName": "GoRustE2EPC"
        }),
    )
    .await
    .expect("remote.updateConfig");

    // 等待桌面端与 relay 建立 host_ctrl 连接
    let conn_deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let st = local_rpc(&mut local_ws, "st_wait", "remote.status", json!({}))
            .await
            .unwrap();
        if st["relayState"] == "connected" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < conn_deadline,
            "desktop did not connect to relay in time: {st}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 4. 发起扫码配对并真实解码桌面端生成的 QR PNG
    let pair_info = local_rpc(
        &mut local_ws,
        "pair_start",
        "remote.startPairing",
        json!({"ttlSeconds": 180}),
    )
    .await
    .expect("remote.startPairing");
    let qr_data_url = pair_info["qrDataUrl"].as_str().unwrap();
    let decoded_uri = decode_qr_base64(qr_data_url).expect("decode desktop QR PNG");
    let parsed_uri = parse_pairing_uri(&decoded_uri).expect("parse decoded pairing URI");
    assert_eq!(parsed_uri.host_name, "GoRustE2EPC");

    // 初始化移动端 Vault（Windows 下经 DPAPI 加密）
    let vault_dir = tmp.path().join("mobile-vault");
    let mut vault = HostVault::load_or_create_dir(&vault_dir).unwrap();
    let dev_priv = vault.noise_static_priv();

    // 5. Rust Mobile Initiator 执行真实 Noise_XXpsk0 握手并核对 6 位 SAS
    let pair_dial_url = format!(
        "{}?v=1&role=client&hostId={}&mode=pair",
        parsed_uri.relay_url, parsed_uri.host_id
    );
    let (mut pair_ws, _) = connect_async(&pair_dial_url).await.unwrap();
    let mut pair_noise = NoiseEngine::new_pair(
        &dev_priv,
        &parsed_uri,
        PeerClientMeta {
            device_name: "Rust 测试手机".into(),
            platform: "android".into(),
            push_token: String::new(),
        },
    )
    .unwrap();

    let m1 = pair_noise.take_initial_handshake().unwrap();
    pair_ws.send(Message::Binary(m1.into())).await.unwrap();
    let m2 = read_ws_binary(&mut pair_ws).await;
    let step = pair_noise.advance_handshake(&m2).unwrap();
    assert!(step.finished);
    let m3 = step.outbound_packet.expect("expected XXpsk0 Msg3");
    let mobile_sas = step.sas.expect("expected 6-digit SAS");
    pair_ws.send(Message::Binary(m3.into())).await.unwrap();

    let await_frame = read_noise_json(&mut pair_ws, &mut pair_noise).await;
    assert_eq!(await_frame["type"], "pair_status");
    assert_eq!(await_frame["status"], "awaiting_approval");
    assert_eq!(await_frame["sas"].as_str().unwrap(), mobile_sas);

    let desktop_st = local_rpc(&mut local_ws, "st_pair", "remote.status", json!({}))
        .await
        .unwrap();
    assert_eq!(
        desktop_st["activePairing"]["stage"].as_str().unwrap(),
        "awaiting_approval"
    );
    assert_eq!(
        desktop_st["activePairing"]["sas"].as_str().unwrap(),
        mobile_sas
    );

    // 桌面端确认批准
    local_rpc(
        &mut local_ws,
        "pair_ok",
        "remote.approvePairing",
        json!({"pairId": parsed_uri.pair_id, "deviceName": "主人的安卓机"}),
    )
    .await
    .expect("remote.approvePairing");

    let approved_frame = read_noise_json(&mut pair_ws, &mut pair_noise).await;
    assert_eq!(approved_frame["type"], "pair_approved");
    let device_id = approved_frame["deviceId"].as_str().unwrap().to_owned();
    assert_eq!(device_id, vault.device_id());
    let _ = pair_ws.close(None).await;

    vault
        .upsert_host(PairedHostRecord {
            host_id: parsed_uri.host_id.clone(),
            host_name: parsed_uri.host_name.clone(),
            relay_url: parsed_uri.relay_url.clone(),
            host_noise_pub_b64: parsed_uri.host_noise_pub_b64.clone(),
            device_id: device_id.clone(),
            device_name: "主人的安卓机".into(),
            paired_at: String::new(),
            last_connected_at: String::new(),
        })
        .unwrap();

    // 6. 使用 1-RTT Noise_IK 重连，验证 auth_ok、APIKey 脱敏与远端安全边界
    let host_record = vault.find_host(&parsed_uri.host_id).unwrap();
    let host_pub = parsed_uri.host_noise_pub_bytes().unwrap();
    let connect_url = format!(
        "{}?v=1&role=client&hostId={}&mode=connect",
        host_record.relay_url, host_record.host_id
    );
    let (mut conn_ws, _) = connect_async(&connect_url).await.unwrap();
    let mut conn_noise = NoiseEngine::new_connect(
        &dev_priv,
        &host_record.host_id,
        &host_pub,
        PeerClientMeta {
            device_name: host_record.device_name.clone(),
            platform: "android".into(),
            push_token: String::new(),
        },
    )
    .unwrap();

    let ik_m1 = conn_noise.take_initial_handshake().unwrap();
    conn_ws.send(Message::Binary(ik_m1.into())).await.unwrap();
    let ik_m2 = read_ws_binary(&mut conn_ws).await;
    let ik_step = conn_noise.advance_handshake(&ik_m2).unwrap();
    assert!(ik_step.finished);

    let auth_ok = read_noise_json(&mut conn_ws, &mut conn_noise).await;
    assert_eq!(auth_ok["type"], "auth_ok");

    // Ping/Pong
    send_noise_json(&mut conn_ws, &mut conn_noise, &json!({"type": "ping", "ts": 4242})).await;
    let pong = read_noise_json(&mut conn_ws, &mut conn_noise).await;
    assert_eq!(pong["type"], "pong");
    assert_eq!(pong["ts"], 4242);

    // Subscribe omitEvents=true -> 验证脱敏
    send_noise_json(
        &mut conn_ws,
        &mut conn_noise,
        &json!({"type": "subscribe", "sinceSeq": 0, "omitEvents": true}),
    )
    .await;
    let snap_frame = read_noise_json(&mut conn_ws, &mut conn_noise).await;
    assert_eq!(snap_frame["type"], "snapshot");
    let snap = &snap_frame["snapshot"];
    assert_eq!(snap["eventsOmitted"], true);
    let snap_text = snap.to_string();
    assert!(
        !snap_text.contains("sk-super-secret-token-123456"),
        "remote snapshot leaked plaintext custom model APIKey!"
    );
    assert_eq!(snap["settings"]["customModels"][0]["hasApiKey"], true);
    assert_eq!(snap["settings"]["customModels"][0]["apiKeyHint"], "sk-***3456");

    // asset.getAvatar 与 host.browseDir 成功 + 禁止读取 <dataDir>/remote
    let got_avatar = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "av1",
        "asset.getAvatar",
        json!({"avatar": avatar_spec}),
    )
    .await
    .expect("remote asset.getAvatar");
    assert_eq!(got_avatar["dataBase64"].as_str().unwrap(), png_b64);

    let browse_ok = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "br1",
        "host.browseDir",
        json!({"path": ws_parent}),
    )
    .await
    .expect("remote host.browseDir");
    assert!(browse_ok.to_string().contains("demo-repo"));

    let browse_secret_err = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "br_sec",
        "desktop.readFilePreview",
        json!({"path": data_dir.join("remote").join("identity.json")}),
    )
    .await
    .unwrap_err();
    assert_eq!(browse_secret_err["code"], "FORBIDDEN");

    // 6.5 M3 核心业务 RPC（端到端 Noise_IK 加密通道实测）
    let cap_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_cap_create",
        "captain.create",
        json!({
            "alias": "M3测试船长",
            "defaultWorkspacePath": ws_dir
        }),
    )
    .await
    .expect("remote captain.create");
    let cap_id = cap_res["captain"]["jamId"]
        .as_str()
        .expect("captain.jamId missing")
        .to_owned();
    assert!(!cap_id.is_empty());
    assert_eq!(cap_res["jam"]["id"].as_str(), Some(cap_id.as_str()));

    let ev_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_chat_events",
        "chat.events",
        json!({"jamId": cap_id, "limit": 20}),
    )
    .await
    .expect("remote chat.events");
    assert!(ev_res["events"].is_array(), "chat.events should return events array");

    let task_created = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_task_create",
        "task.create",
        json!({
            "captainId": cap_id,
            "title": "M3联调任务",
            "priority": "high"
        }),
    )
    .await
    .expect("remote task.create");
    let task_id = task_created["task"]["id"]
        .as_str()
        .expect("task.id missing")
        .to_owned();

    let task_updated = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_task_update",
        "task.update",
        json!({"taskId": task_id, "status": "in_progress"}),
    )
    .await
    .expect("remote task.update");
    assert_eq!(task_updated["task"]["status"].as_str(), Some("in_progress"));

    let task_commented = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_task_comment",
        "task.comment",
        json!({
            "taskId": task_id,
            "body": "Rust验证通过",
            "authorType": "user",
            "authorName": "主人的安卓机"
        }),
    )
    .await
    .expect("remote task.comment");
    assert!(task_commented.to_string().contains("Rust验证通过"));

    remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_drive_write",
        "drive.write",
        json!({
            "captainId": cap_id,
            "path": "notes/e2e.md",
            "content": "# Hello M3"
        }),
    )
    .await
    .expect("remote drive.write");

    let drive_listed = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_drive_list",
        "drive.list",
        json!({"captainId": cap_id}),
    )
    .await
    .expect("remote drive.list");
    assert!(drive_listed.to_string().contains("notes/e2e.md"));

    let drive_read = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_drive_read",
        "drive.read",
        json!({"captainId": cap_id, "path": "notes/e2e.md"}),
    )
    .await
    .expect("remote drive.read");
    assert_eq!(drive_read["content"].as_str(), Some("# Hello M3"));

    let skills_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_skills_list",
        "skills.list",
        json!({"captainId": cap_id}),
    )
    .await
    .expect("remote skills.list");
    assert!(skills_res["skills"].is_array(), "skills.list should return array");

    let files_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_ws_files",
        "workspace.listFiles",
        json!({"path": ws_dir}),
    )
    .await
    .expect("remote workspace.listFiles");
    assert!(files_res.to_string().contains("README.md"));

    let git_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_git_info",
        "git.info",
        json!({"path": ws_dir}),
    )
    .await
    .expect("remote git.info");
    assert_eq!(git_res["isGit"].as_bool(), Some(false));

    let settings_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_settings_update",
        "settings.update",
        json!({
            "settings": {
                "customModels": [{
                    "id": "cm_secret_e2e",
                    "name": "E2E Renamed",
                    "protocol": "openai",
                    "baseUrl": "https://api.example.com/v1",
                    "apiKey": "",
                    "modelId": "gpt-4o",
                    "enabled": true
                }]
            }
        }),
    )
    .await
    .expect("remote settings.update");
    assert_eq!(settings_res["customModels"][0]["name"].as_str(), Some("E2E Renamed"));
    assert_eq!(settings_res["customModels"][0]["hasApiKey"].as_bool(), Some(true));
    assert_eq!(settings_res["customModels"][0]["apiKeyHint"].as_str(), Some("sk-***3456"));
    assert!(
        !settings_res.to_string().contains("sk-super-secret-token-123456"),
        "remote settings.update leaked plaintext APIKey!"
    );

    let devices_res = remote_rpc(
        &mut conn_ws,
        &mut conn_noise,
        "m3_list_devices",
        "remote.listDevices",
        json!({}),
    )
    .await
    .expect("remote remote.listDevices");
    assert!(devices_res["devices"].to_string().contains(&device_id));
    assert!(devices_res["onlineDeviceIds"].to_string().contains(&device_id));

    // 7. 吊销设备后，现存连接立刻断开且再次连接返回 4403
    local_rpc(
        &mut local_ws,
        "rev1",
        "remote.revokeDevice",
        json!({"deviceId": device_id}),
    )
    .await
    .expect("remote.revokeDevice");

    let closed_after_revoke = tokio::time::timeout(Duration::from_secs(5), conn_ws.next())
        .await
        .expect("timed out waiting for active connection closure after revoke");
    match closed_after_revoke {
        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {}
        Some(Ok(other)) => panic!("expected connection close after revoke, got {other:?}"),
    }

    let (mut revoked_ws, _) = connect_async(&connect_url).await.unwrap();
    let mut retry_noise = NoiseEngine::new_connect(
        &dev_priv,
        &host_record.host_id,
        &host_pub,
        PeerClientMeta {
            device_name: "主人的安卓机".into(),
            platform: "android".into(),
            push_token: String::new(),
        },
    )
    .unwrap();
    let retry_m1 = retry_noise.take_initial_handshake().unwrap();
    revoked_ws.send(Message::Binary(retry_m1.into())).await.unwrap();

    let retry_msg = tokio::time::timeout(Duration::from_secs(5), revoked_ws.next())
        .await
        .expect("timed out waiting for 4403 close frame");
    match retry_msg {
        Some(Ok(Message::Close(Some(cf)))) => {
            assert_eq!(
                u16::from(cf.code),
                4403,
                "expected 4403 close code on revoked reconnect, got {cf:?}"
            );
        }
        other => panic!("expected 4403 CloseFrame after device revocation, got {other:?}"),
    }
}
