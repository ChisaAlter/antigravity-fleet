# Whitehole Mobile (`mobile/`)

Whitehole（`agy-captain`）移动端伴侣客户端，基于 `longbridge/nsh` Mixed 模式（TSX UI + Rust 原生安全与密码模块 `captain-mobile-native`）构建，通过无状态零信任盲中继（`relay/`）与电脑主机建立端到端加密（`Noise_XXpsk0` + `Noise_IK`）双向信道。

## 核心安全架构

1. **零信任盲中继传输**
   - 手机扫码获取一次性 `agycap://pair` 配对 URI 后，与电脑端直接完成 **Noise_XXpsk0** 三步握手并互相派生 **6 位 SAS 验证码**，必须由桌面端操作者比对并人工批准，有效抵御中继服务器 MITM 劫持。
   - 后续重连切换为 **1-RTT Noise_IK**（绑定电脑静态 X25519 公钥），所有业务快照、聊天消息、工具输出与终端 Diff 均在端侧使用 **60000B 明文分片 + 16 MiB 逻辑帧重组** 加密，中继服务器仅转发不可读密文二进制帧。
   - 会话断网或切入后台恢复时，通过 `sinceSeq` 增量重放与 `resync_required` 自动校准保证消息与待办不丢失。

2. **全平台硬件密钥保险库（`mobile/ext/captain-mobile-native/src/vault.rs`）**
   - 设备的静态 X25519 私钥永不以明文离开 Rust 内存，由随机 32 字节主密钥配合 ChaCha20-Poly1305 密封保存，主密钥本身由对应系统的硬件/系统安全模块封装：
     - **Windows**：`DpapiProtector`（Windows DPAPI `CryptProtectData`）
     - **iOS / macOS**：`AppleKeychainProtector`（系统 Keychain 服务 `com.agycaptain.mobile.vault`）
     - **Android**：`AndroidKeystoreProtector`（JNI 调用 `AndroidKeyStore` AES-256-GCM 硬件密钥 `com.agycaptain.mobile.vault.kek.v1`）
   - 若检测到 M2 旧版 `"platform-sealed-v1"` 本地密封信封，解锁成功后自动升级重封装为当前硬件保护器并保留所有已绑定主机记录。

3. **零明文推送唤醒（Push Wake）**
   - 当手机端离线且电脑端产生新的 `live` PendingAsk（`needs_you`）或故障状态（`error`）时，桌面端仅通过控制信道向中继提交无业务明文的唤醒元数据：
     `{ "hostId", "deviceId", "pushToken", "platform", "category" }`。
   - 在线设备或无 Token 设备自动跳过（5 秒防抖）；中继可通过 `RELAY_PUSH_WEBHOOK_URL` 转发至用户的 APNs / FCM 推送网关，唤醒手机后台/点击通知后自动发起 Noise_IK 增量拉取。

## 权限能力边界（`mobile/nsh.json`）

遵循最小权限原则：
- **已授予**：`windows`、`network.hosts`、`clipboard`、`picker`、`notifications`、`statusBar`、`application`、`openUrl` (`http`/`https`)、`host: ["rpc"]`（配合 `nsh-extra` 的 `camera` 与 `push` 特性）。
- **明确关闭**：`fs`（宿主文件系统访问）、`process`（命令执行）、`webview`、`speech`、`homeDir`、`audio`。

## 本地开发与验证

需本机已安装 `nsh` 与 Rust 工具链（`cargo`）：

```powershell
# 1. 运行 Rust 原生单元测试与 Go ↔ Rust 多进程全链路 E2E（启动真实 relay-server 与 captain-desktop）
cargo test --manifest-path mobile\ext\captain-mobile-native\Cargo.toml -- --nocapture

# 2. TypeScript + Rust 静态联合检查
nsh check mobile

# 3. 无头 UI 自动化 + Rust 全部测试
nsh test mobile

# 4. 生成 Release 字节码包（输出至 mobile/.nsh/out）
nsh build --release mobile
```

## 移动端原生打包

```bash
# iOS 模拟器包（macOS runner）
nsh package --target ios-simulator --out dist mobile

# iOS 真机 IPA（macOS runner，需提供开发者证书与描述文件）
nsh package --target ios --sign "<Apple Distribution>" --profile path/to/App.mobileprovision --out dist mobile

# Android APK / AAB（Linux/macOS runner，需已安装 Android SDK & NDK）
nsh package --target android --abi arm64-v8a --out dist mobile
```
