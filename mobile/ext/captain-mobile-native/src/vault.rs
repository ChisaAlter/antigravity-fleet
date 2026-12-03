use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use rand::RngCore;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::noise::generate_x25519_keypair;

pub const VAULT_STORAGE_KEY: &str = "agy_captain.mobile.vault.v1";
const VAULT_AAD: &[u8] = b"agy-captain-mobile-vault-v1";

/// 从设备静态 X25519 公钥生成与 Go 端完全一致的 deviceId（`"d_" + RawURLEncoding(sha256[:16])`）。
pub fn device_id_from_noise_pub(pub_key: &[u8]) -> String {
    let sum = Sha256::digest(pub_key);
    format!("d_{}", URL_SAFE_NO_PAD.encode(&sum[..16]))
}

/// 已配对桌面主机的持久化记录（不含私密会话密钥）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedHostRecord {
    pub host_id: String,
    pub host_name: String,
    pub relay_url: String,
    pub host_noise_pub_b64: String,
    pub device_id: String,
    pub device_name: String,
    pub paired_at: String,
    pub last_connected_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedVaultEnvelope {
    version: u32,
    protector: String,
    device_id: String,
    noise_static_pub_b64: String,
    wrapped_master_key_b64: String,
    key_nonce_b64: String,
    sealed_noise_priv_b64: String,
    #[serde(default)]
    hosts: Vec<PairedHostRecord>,
}

/// 平台密钥保护抽象：Windows 使用 DPAPI；Apple 平台使用 Keychain；Android 使用 AndroidKeyStore。
pub trait KeyProtector: Send + Sync {
    fn id(&self) -> &'static str;
    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String>;
}

const LEGACY_SEALED_ID: &str = "platform-sealed-v1";
#[cfg(any(target_os = "ios", target_os = "macos"))]
const APPLE_KEYCHAIN_SERVICE: &str = "com.agycaptain.mobile.vault";
#[cfg(any(target_os = "ios", target_os = "macos"))]
const APPLE_KEYCHAIN_ACCOUNT: &str = "master-kek-v1";
#[cfg(any(target_os = "ios", target_os = "macos"))]
const APPLE_KEYCHAIN_AAD: &[u8] = b"agy-captain-apple-keychain-wrap-v1";
#[cfg(target_os = "android")]
const ANDROID_KEYSTORE_ALIAS: &str = "com.agycaptain.mobile.vault.kek.v1";

#[cfg(target_os = "windows")]
pub struct DpapiProtector;

#[cfg(target_os = "windows")]
const DPAPI_ENTROPY: &[u8] = b"agy-captain-mobile-dpapi-v1";

#[cfg(target_os = "windows")]
impl KeyProtector for DpapiProtector {
    fn id(&self) -> &'static str {
        "windows-dpapi"
    }

    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        use windows_sys::Win32::Foundation::{HLOCAL, LocalFree};
        use windows_sys::Win32::Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
        };

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: DPAPI_ENTROPY.len() as u32,
            pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };

        // SAFETY: 输入切片在本次同步 FFI 调用期间有效；输出 pbData 通过 LocalFree 释放。
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                std::ptr::null(),
                &entropy_blob,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI CryptProtectData 失败: {}",
                std::io::Error::last_os_error()
            ));
        }

        let res = unsafe {
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let copied = slice.to_vec();
            LocalFree(out_blob.pbData as HLOCAL);
            copied
        };
        Ok(res)
    }

    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        use windows_sys::Win32::Foundation::{HLOCAL, LocalFree};
        use windows_sys::Win32::Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
        };

        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: wrapped.len() as u32,
            pbData: wrapped.as_ptr() as *mut u8,
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: DPAPI_ENTROPY.len() as u32,
            pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };

        // SAFETY: 输入切片在调用期间有效；输出 pbData 由 LocalFree 释放并立刻返回拷贝。
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                std::ptr::null_mut(),
                &entropy_blob,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI CryptUnprotectData 失败: {}",
                std::io::Error::last_os_error()
            ));
        }

        let res = unsafe {
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let copied = slice.to_vec();
            LocalFree(out_blob.pbData as HLOCAL);
            copied
        };
        Ok(res)
    }
}

/// Apple 平台保护器：将 32 字节封装 KEK 写入系统 Keychain，并用 ChaCha20-Poly1305 封装 Vault 主密钥。
#[cfg(any(target_os = "ios", target_os = "macos"))]
pub struct AppleKeychainProtector;

#[cfg(any(target_os = "ios", target_os = "macos"))]
impl AppleKeychainProtector {
    fn load_kek(create_if_missing: bool) -> Result<Zeroizing<[u8; 32]>, String> {
        use security_framework::passwords::{get_generic_password, set_generic_password};

        match get_generic_password(APPLE_KEYCHAIN_SERVICE, APPLE_KEYCHAIN_ACCOUNT) {
            Ok(existing) => {
                if existing.len() != 32 {
                    return Err("Apple Keychain 中的主 KEK 长度异常".into());
                }
                let mut key = [0u8; 32];
                key.copy_from_slice(&existing);
                Ok(Zeroizing::new(key))
            }
            Err(err) => {
                if !create_if_missing {
                    return Err(format!("读取 Apple Keychain KEK 失败: {err}"));
                }
                let mut key = [0u8; 32];
                OsRng.fill_bytes(&mut key);
                set_generic_password(APPLE_KEYCHAIN_SERVICE, APPLE_KEYCHAIN_ACCOUNT, &key)
                    .map_err(|e| format!("写入 Apple Keychain KEK 失败: {e}"))?;
                Ok(Zeroizing::new(key))
            }
        }
    }
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
impl KeyProtector for AppleKeychainProtector {
    fn id(&self) -> &'static str {
        "apple-keychain-v1"
    }

    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let kek = Self::load_kek(true)?;
        let cipher = ChaCha20Poly1305::new((&*kek).into());
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: APPLE_KEYCHAIN_AAD,
                },
            )
            .map_err(|e| format!("Apple Keychain 封装主密钥失败: {e}"))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        if wrapped.len() < 12 {
            return Err("Apple Keychain 密文长度不足".into());
        }
        let kek = Self::load_kek(false)?;
        let cipher = ChaCha20Poly1305::new((&*kek).into());
        cipher
            .decrypt(
                Nonce::from_slice(&wrapped[..12]),
                Payload {
                    msg: &wrapped[12..],
                    aad: APPLE_KEYCHAIN_AAD,
                },
            )
            .map_err(|e| format!("Apple Keychain 解封主密钥失败: {e}"))
    }
}

/// Android 平台保护器：通过 JNI 调用 AndroidKeyStore 硬件隔离 AES-256-GCM 密钥封装主密钥。
#[cfg(target_os = "android")]
pub struct AndroidKeystoreProtector;

#[cfg(target_os = "android")]
impl AndroidKeystoreProtector {
    fn with_android_keystore<T, F>(create_if_missing: bool, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut jni::JNIEnv<'_>, &jni::objects::JObject<'_>) -> jni::errors::Result<T>,
    {
        use jni::objects::{JObject, JValue};

        let vm_ptr = ndk_context::android_context().vm();
        if vm_ptr.is_null() {
            return Err("Android JavaVM 上下文尚未就绪".into());
        }
        // SAFETY: ndk_context 由 Android 运行时/NSH 初始化，指向进程级 JavaVM。
        let vm = unsafe { jni::JavaVM::from_raw(vm_ptr.cast()) }
            .map_err(|e| format!("附加 Android JavaVM 失败: {e}"))?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("获取 JNIEnv 失败: {e}"))?;

        let result: jni::errors::Result<T> = (|| {
            let ks_type = env.new_string("AndroidKeyStore")?;
            let ks = env
                .call_static_method(
                    "java/security/KeyStore",
                    "getInstance",
                    "(Ljava/lang/String;)Ljava/security/KeyStore;",
                    &[JValue::Object(&ks_type)],
                )?
                .l()?;
            env.call_method(
                &ks,
                "load",
                "(Ljava/security/KeyStore$LoadStoreParameter;)V",
                &[JValue::Object(&JObject::null())],
            )?;

            let alias = env.new_string(ANDROID_KEYSTORE_ALIAS)?;
            let exists = env
                .call_method(
                    &ks,
                    "containsAlias",
                    "(Ljava/lang/String;)Z",
                    &[JValue::Object(&alias)],
                )?
                .z()?;

            if !exists {
                if !create_if_missing {
                    return Err(jni::errors::Error::JavaException);
                }
                let alg = env.new_string("AES")?;
                let kg = env
                    .call_static_method(
                        "javax/crypto/KeyGenerator",
                        "getInstance",
                        "(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;",
                        &[JValue::Object(&alg), JValue::Object(&ks_type)],
                    )?
                    .l()?;

                // PURPOSE_ENCRYPT (1) | PURPOSE_DECRYPT (2) = 3
                let builder = env.new_object(
                    "android/security/keystore/KeyGenParameterSpec$Builder",
                    "(Ljava/lang/String;I)V",
                    &[JValue::Object(&alias), JValue::Int(3)],
                )?;

                let str_cls = env.find_class("java/lang/String")?;
                let gcm = env.new_string("GCM")?;
                let modes = env.new_object_array(1, &str_cls, &gcm)?;
                let builder = env
                    .call_method(
                        &builder,
                        "setBlockModes",
                        "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
                        &[JValue::Object(&modes)],
                    )?
                    .l()?;

                let pad = env.new_string("NoPadding")?;
                let paddings = env.new_object_array(1, &str_cls, &pad)?;
                let builder = env
                    .call_method(
                        &builder,
                        "setEncryptionPaddings",
                        "([Ljava/lang/String;)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
                        &[JValue::Object(&paddings)],
                    )?
                    .l()?;

                let builder = env
                    .call_method(
                        &builder,
                        "setKeySize",
                        "(I)Landroid/security/keystore/KeyGenParameterSpec$Builder;",
                        &[JValue::Int(256)],
                    )?
                    .l()?;

                let spec = env
                    .call_method(
                        &builder,
                        "build",
                        "()Landroid/security/keystore/KeyGenParameterSpec;",
                        &[],
                    )?
                    .l()?;

                env.call_method(
                    &kg,
                    "init",
                    "(Ljava/security/spec/AlgorithmParameterSpec;)V",
                    &[JValue::Object(&spec)],
                )?;
                let _ = env.call_method(&kg, "generateKey", "()Ljavax/crypto/SecretKey;", &[])?;
            }

            let key = env
                .call_method(
                    &ks,
                    "getKey",
                    "(Ljava/lang/String;[C)Ljava/security/Key;",
                    &[JValue::Object(&alias), JValue::Object(&JObject::null())],
                )?
                .l()?;
            if key.is_null() {
                return Err(jni::errors::Error::NullPtr("AndroidKeyStore key"));
            }

            f(&mut env, &key)
        })();

        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        result.map_err(|e| format!("Android Keystore 操作失败: {e}"))
    }
}

#[cfg(target_os = "android")]
impl KeyProtector for AndroidKeystoreProtector {
    fn id(&self) -> &'static str {
        "android-keystore-v1"
    }

    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        use jni::objects::{JByteArray, JValue};

        Self::with_android_keystore(true, |env, key| {
            let xform = env.new_string("AES/GCM/NoPadding")?;
            let cipher = env
                .call_static_method(
                    "javax/crypto/Cipher",
                    "getInstance",
                    "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                    &[JValue::Object(&xform)],
                )?
                .l()?;
            // ENCRYPT_MODE = 1
            env.call_method(
                &cipher,
                "init",
                "(ILjava/security/Key;)V",
                &[JValue::Int(1), JValue::Object(key)],
            )?;
            let plain_arr = env.byte_array_from_slice(plain)?;
            let ct_obj = env
                .call_method(&cipher, "doFinal", "([B)[B", &[JValue::Object(&plain_arr)])?
                .l()?;
            let iv_obj = env.call_method(&cipher, "getIV", "()[B", &[])?.l()?;

            let iv_arr = unsafe { JByteArray::from_raw(iv_obj.into_raw()) };
            let ct_arr = unsafe { JByteArray::from_raw(ct_obj.into_raw()) };
            let iv = env.convert_byte_array(&iv_arr)?;
            let ct = env.convert_byte_array(&ct_arr)?;
            if iv.len() != 12 {
                return Err(jni::errors::Error::WrongJValueType("12-byte IV", "bytes"));
            }
            let mut out = Vec::with_capacity(iv.len() + ct.len());
            out.extend_from_slice(&iv);
            out.extend_from_slice(&ct);
            Ok(out)
        })
    }

    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        use jni::objects::{JByteArray, JValue};

        if wrapped.len() < 12 {
            return Err("Android Keystore 密文长度不足".into());
        }
        let iv = &wrapped[..12];
        let ct = &wrapped[12..];

        Self::with_android_keystore(false, |env, key| {
            let xform = env.new_string("AES/GCM/NoPadding")?;
            let cipher = env
                .call_static_method(
                    "javax/crypto/Cipher",
                    "getInstance",
                    "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
                    &[JValue::Object(&xform)],
                )?
                .l()?;
            let iv_arr = env.byte_array_from_slice(iv)?;
            let spec = env.new_object(
                "javax/crypto/spec/GCMParameterSpec",
                "(I[B)V",
                &[JValue::Int(128), JValue::Object(&iv_arr)],
            )?;
            // DECRYPT_MODE = 2
            env.call_method(
                &cipher,
                "init",
                "(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V",
                &[JValue::Int(2), JValue::Object(key), JValue::Object(&spec)],
            )?;
            let ct_arr = env.byte_array_from_slice(ct)?;
            let plain_obj = env
                .call_method(&cipher, "doFinal", "([B)[B", &[JValue::Object(&ct_arr)])?
                .l()?;
            let plain_arr = unsafe { JByteArray::from_raw(plain_obj.into_raw()) };
            env.convert_byte_array(&plain_arr)
        })
    }
}

/// 兼容旧版 M2 信封（`platform-sealed-v1`）迁移及无系统密钥库平台兜底的域密封保护器。
pub struct LegacySealedProtector;

impl KeyProtector for LegacySealedProtector {
    fn id(&self) -> &'static str {
        LEGACY_SEALED_ID
    }

    fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let wrapping_key = derive_platform_wrapping_key();
        let cipher = ChaCha20Poly1305::new((&*wrapping_key).into());
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: b"agy-captain-platform-wrap-v1",
                },
            )
            .map_err(|e| format!("封装主密钥失败: {e}"))?;
        let mut out = Vec::with_capacity(12 + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
        if wrapped.len() < 12 {
            return Err("受保护的主密钥载荷损坏".into());
        }
        let wrapping_key = derive_platform_wrapping_key();
        let cipher = ChaCha20Poly1305::new((&*wrapping_key).into());
        cipher
            .decrypt(
                Nonce::from_slice(&wrapped[..12]),
                Payload {
                    msg: &wrapped[12..],
                    aad: b"agy-captain-platform-wrap-v1",
                },
            )
            .map_err(|e| format!("解封主密钥失败: {e}"))
    }
}

fn derive_platform_wrapping_key() -> Zeroizing<[u8; 32]> {
    let mut h = Sha256::new();
    h.update(b"agy-captain-mobile-platform-wrap-v1:");
    h.update(std::env::consts::OS.as_bytes());
    let digest = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Zeroizing::new(out)
}

pub fn default_key_protector() -> Box<dyn KeyProtector> {
    #[cfg(target_os = "windows")]
    {
        Box::new(DpapiProtector)
    }
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    {
        Box::new(AppleKeychainProtector)
    }
    #[cfg(target_os = "android")]
    {
        Box::new(AndroidKeystoreProtector)
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "ios",
        target_os = "macos",
        target_os = "android"
    )))]
    {
        Box::new(LegacySealedProtector)
    }
}

/// 持久化后端抽象：App 运行时使用 NSH `Storage`，Rust 单测与 E2E 使用目录文件。
pub trait VaultBackend: Send + Sync {
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, json: &str) -> Result<(), String>;
}

pub struct FileVaultBackend {
    path: PathBuf,
}

impl FileVaultBackend {
    pub fn new(dir: &Path) -> Self {
        Self {
            path: dir.join("vault.json"),
        }
    }
}

impl VaultBackend for FileVaultBackend {
    fn read(&self) -> Result<Option<String>, String> {
        match fs::read_to_string(&self.path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("读取 Vault 文件失败 ({}): {e}", self.path.display())),
        }
    }

    fn write(&self, json: &str) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建 Vault 目录失败 ({}): {e}", parent.display()))?;
        }
        let mut rnd = [0u8; 6];
        OsRng.fill_bytes(&mut rnd);
        let tmp = self.path.with_extension(format!("tmp.{:02x}{:02x}{:02x}", rnd[0], rnd[1], rnd[2]));
        fs::write(&tmp, json.as_bytes()).map_err(|e| format!("写入临时 Vault 失败: {e}"))?;
        if let Err(e) = fs::rename(&tmp, &self.path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("原子替换 Vault 失败: {e}"));
        }
        Ok(())
    }
}

pub struct NshStorageBackend;

impl VaultBackend for NshStorageBackend {
    fn read(&self) -> Result<Option<String>, String> {
        Ok(nsh_core::storage::Storage::get_item(VAULT_STORAGE_KEY))
    }

    fn write(&self, json: &str) -> Result<(), String> {
        nsh_core::storage::Storage::set_item(VAULT_STORAGE_KEY, json)
            .map_err(|e| format!("写入 NSH Storage 失败: {e}"))
    }
}

#[derive(Clone)]
pub struct VaultSnapshot {
    pub device_id: String,
    pub noise_static_pub: [u8; 32],
    pub noise_static_priv: Zeroizing<[u8; 32]>,
    pub hosts: Vec<PairedHostRecord>,
}

/// 移动端安全保险库：托管唯一设备 X25519 静态密钥与多主机绑定关系。
pub struct HostVault {
    backend: Box<dyn VaultBackend>,
    protector: Box<dyn KeyProtector>,
    envelope: SealedVaultEnvelope,
    master_key: Zeroizing<[u8; 32]>,
    noise_static_pub: [u8; 32],
    noise_static_priv: Zeroizing<[u8; 32]>,
}

impl HostVault {
    pub fn open_dir(dir: &Path) -> Result<Self, String> {
        Self::open_with(Box::new(FileVaultBackend::new(dir)), default_key_protector())
    }

    pub fn open_nsh_storage() -> Result<Self, String> {
        Self::open_with(Box::new(NshStorageBackend), default_key_protector())
    }

    pub fn open_with(
        backend: Box<dyn VaultBackend>,
        protector: Box<dyn KeyProtector>,
    ) -> Result<Self, String> {
        if let Some(raw) = backend.read()? {
            if !raw.trim().is_empty() {
                return Self::unlock(backend, protector, &raw);
            }
        }
        Err("Vault 尚未初始化".into())
    }

    /// 打开现有 Vault，仅在完全不存在时创建全新设备身份并密封保存。
    pub fn load_or_create_with(
        backend: Box<dyn VaultBackend>,
        protector: Box<dyn KeyProtector>,
    ) -> Result<Self, String> {
        match backend.read()? {
            Some(raw) if !raw.trim().is_empty() => Self::unlock(backend, protector, &raw),
            _ => Self::create_new(backend, protector),
        }
    }

    pub fn load_or_create_dir(dir: &Path) -> Result<Self, String> {
        Self::load_or_create_with(Box::new(FileVaultBackend::new(dir)), default_key_protector())
    }

    pub fn load_or_create_nsh_storage() -> Result<Self, String> {
        Self::load_or_create_with(Box::new(NshStorageBackend), default_key_protector())
    }

    fn create_new(
        backend: Box<dyn VaultBackend>,
        protector: Box<dyn KeyProtector>,
    ) -> Result<Self, String> {
        let (pub_k, priv_k) = generate_x25519_keypair()?;
        let priv_z = Zeroizing::new(priv_k);
        let device_id = device_id_from_noise_pub(&pub_k);

        let mut mk = [0u8; 32];
        OsRng.fill_bytes(&mut mk);
        let master_key = Zeroizing::new(mk);

        let wrapped_mk = protector.protect(&*master_key)?;
        let cipher = ChaCha20Poly1305::new((&*master_key).into());
        let mut key_nonce = [0u8; 12];
        OsRng.fill_bytes(&mut key_nonce);
        let sealed_priv = cipher
            .encrypt(
                Nonce::from_slice(&key_nonce),
                Payload {
                    msg: priv_z.as_ref(),
                    aad: VAULT_AAD,
                },
            )
            .map_err(|e| format!("加密设备静态私钥失败: {e}"))?;

        let envelope = SealedVaultEnvelope {
            version: 1,
            protector: protector.id().to_owned(),
            device_id,
            noise_static_pub_b64: URL_SAFE_NO_PAD.encode(pub_k),
            wrapped_master_key_b64: URL_SAFE_NO_PAD.encode(wrapped_mk),
            key_nonce_b64: URL_SAFE_NO_PAD.encode(key_nonce),
            sealed_noise_priv_b64: URL_SAFE_NO_PAD.encode(sealed_priv),
            hosts: Vec::new(),
        };

        let mut vault = Self {
            backend,
            protector,
            envelope,
            master_key,
            noise_static_pub: pub_k,
            noise_static_priv: priv_z,
        };
        vault.persist()?;
        Ok(vault)
    }

    fn unlock(
        backend: Box<dyn VaultBackend>,
        protector: Box<dyn KeyProtector>,
        raw: &str,
    ) -> Result<Self, String> {
        let envelope: SealedVaultEnvelope =
            serde_json::from_str(raw).map_err(|e| format!("解析 Vault JSON 失败: {e}"))?;
        if envelope.version != 1 {
            return Err(format!("不支持的 Vault 版本: {}", envelope.version));
        }
        let wrapped_mk = URL_SAFE_NO_PAD
            .decode(envelope.wrapped_master_key_b64.as_bytes())
            .map_err(|e| format!("解码主密钥密文失败: {e}"))?;
        let mut migrated_from_legacy = false;
        let mk_raw = if envelope.protector == protector.id() {
            protector.unprotect(&wrapped_mk)?
        } else if envelope.protector == LEGACY_SEALED_ID {
            migrated_from_legacy = true;
            LegacySealedProtector.unprotect(&wrapped_mk)?
        } else {
            return Err(format!(
                "Vault 密钥保护器不匹配: 磁盘为 `{}`, 当前期望 `{}`",
                envelope.protector,
                protector.id()
            ));
        };
        let mk_plain = Zeroizing::new(mk_raw);
        if mk_plain.len() != 32 {
            return Err("解封后的主密钥长度错误".into());
        }
        let mut mk_arr = [0u8; 32];
        mk_arr.copy_from_slice(&mk_plain);
        let master_key = Zeroizing::new(mk_arr);

        let nonce_bytes = URL_SAFE_NO_PAD
            .decode(envelope.key_nonce_b64.as_bytes())
            .map_err(|e| format!("解码私钥 nonce 失败: {e}"))?;
        if nonce_bytes.len() != 12 {
            return Err("Vault nonce 长度错误".into());
        }
        let sealed_priv = URL_SAFE_NO_PAD
            .decode(envelope.sealed_noise_priv_b64.as_bytes())
            .map_err(|e| format!("解码私钥密文失败: {e}"))?;

        let cipher = ChaCha20Poly1305::new((&*master_key).into());
        let plain_priv = Zeroizing::new(
            cipher
                .decrypt(
                    Nonce::from_slice(&nonce_bytes),
                    Payload {
                        msg: &sealed_priv,
                        aad: VAULT_AAD,
                    },
                )
                .map_err(|e| format!("解密设备私钥失败: {e}"))?,
        );
        if plain_priv.len() != 32 {
            return Err("解密后的私钥长度错误".into());
        }
        let mut priv_arr = [0u8; 32];
        priv_arr.copy_from_slice(&plain_priv);

        let pub_bytes = URL_SAFE_NO_PAD
            .decode(envelope.noise_static_pub_b64.as_bytes())
            .map_err(|e| format!("解码设备公钥失败: {e}"))?;
        if pub_bytes.len() != 32 {
            return Err("设备公钥长度错误".into());
        }
        let mut pub_arr = [0u8; 32];
        pub_arr.copy_from_slice(&pub_bytes);

        let mut vault = Self {
            backend,
            protector,
            envelope,
            master_key,
            noise_static_pub: pub_arr,
            noise_static_priv: Zeroizing::new(priv_arr),
        };
        if migrated_from_legacy {
            let rewrapped = vault.protector.protect(&*vault.master_key)?;
            vault.envelope.protector = vault.protector.id().to_owned();
            vault.envelope.wrapped_master_key_b64 = URL_SAFE_NO_PAD.encode(rewrapped);
            vault.persist()?;
        }
        Ok(vault)
    }

    pub fn protector_id(&self) -> &str {
        &self.envelope.protector
    }

    pub fn device_id(&self) -> &str {
        &self.envelope.device_id
    }

    pub fn noise_static_pub(&self) -> [u8; 32] {
        self.noise_static_pub
    }

    pub fn noise_static_pub_b64(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.noise_static_pub)
    }

    pub fn noise_static_priv(&self) -> [u8; 32] {
        *self.noise_static_priv
    }

    pub fn hosts(&self) -> Vec<PairedHostRecord> {
        self.envelope.hosts.clone()
    }

    pub fn find_host(&self, host_id: &str) -> Option<PairedHostRecord> {
        let trimmed = host_id.trim();
        self.envelope
            .hosts
            .iter()
            .find(|h| h.host_id == trimmed)
            .cloned()
    }

    pub fn upsert_host(&mut self, record: PairedHostRecord) -> Result<Vec<PairedHostRecord>, String> {
        let mut next = record;
        if next.device_id.trim().is_empty() {
            next.device_id = self.envelope.device_id.clone();
        }
        let now_str = current_unix_iso();
        if next.paired_at.trim().is_empty() {
            next.paired_at = now_str.clone();
        }
        if next.last_connected_at.trim().is_empty() {
            next.last_connected_at = now_str;
        }
        if let Some(existing) = self
            .envelope
            .hosts
            .iter_mut()
            .find(|h| h.host_id == next.host_id)
        {
            *existing = next;
        } else {
            self.envelope.hosts.insert(0, next);
        }
        self.persist()?;
        Ok(self.hosts())
    }

    pub fn touch_host(&mut self, host_id: &str) -> Result<bool, String> {
        let trimmed = host_id.trim();
        let Some(existing) = self
            .envelope
            .hosts
            .iter_mut()
            .find(|h| h.host_id == trimmed)
        else {
            return Ok(false);
        };
        existing.last_connected_at = current_unix_iso();
        self.persist()?;
        Ok(true)
    }

    pub fn remove_host(&mut self, host_id: &str) -> Result<Vec<PairedHostRecord>, String> {
        let trimmed = host_id.trim();
        let prev = self.envelope.hosts.len();
        self.envelope.hosts.retain(|h| h.host_id != trimmed);
        if self.envelope.hosts.len() != prev {
            self.persist()?;
        }
        Ok(self.hosts())
    }

    fn persist(&mut self) -> Result<(), String> {
        let _ = (&self.protector, &self.master_key);
        let serialized = serde_json::to_string_pretty(&self.envelope)
            .map_err(|e| format!("序列化 Vault 失败: {e}"))?;
        self.backend.write(&serialized)
    }
}

fn current_unix_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    secs.to_string()
}

/// App 运行期进程内缓存的解密后设备密钥，防止私钥穿越到 JS 运行时。
static PROCESS_IDENTITY: OnceLock<Mutex<Option<(String, Zeroizing<[u8; 32]>)>>> = OnceLock::new();

pub fn cache_process_identity(device_id: String, priv_key: [u8; 32]) {
    let lock = PROCESS_IDENTITY.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        *guard = Some((device_id, Zeroizing::new(priv_key)));
    }
}

pub fn get_cached_priv_key() -> Option<[u8; 32]> {
    let lock = PROCESS_IDENTITY.get_or_init(|| Mutex::new(None));
    lock.lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|(_, k)| **k))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_vault_dpapi_seals_private_key() {
        let dir = tempfile::tempdir().unwrap();
        let vault = HostVault::load_or_create_dir(dir.path()).unwrap();
        let priv_bytes = vault.noise_static_priv();
        let priv_b64 = URL_SAFE_NO_PAD.encode(priv_bytes);
        let pub_b64 = vault.noise_static_pub_b64();
        let expected_dev_id = device_id_from_noise_pub(&vault.noise_static_pub());
        assert_eq!(vault.device_id(), expected_dev_id);

        let disk_raw = fs::read_to_string(dir.path().join("vault.json")).unwrap();
        assert!(!disk_raw.contains(&priv_b64), "磁盘密文中不得出现明文私钥 Base64");
        assert!(disk_raw.contains(&pub_b64));
        #[cfg(target_os = "windows")]
        assert!(disk_raw.contains("windows-dpapi"));

        // 写入并持久化主机记录
        let mut vault = HostVault::load_or_create_dir(dir.path()).unwrap();
        assert_eq!(vault.noise_static_priv(), priv_bytes);
        vault
            .upsert_host(PairedHostRecord {
                host_id: "h_demo_pc".into(),
                host_name: "主力工作站".into(),
                relay_url: "wss://relay.whitehole.bot/ws".into(),
                host_noise_pub_b64: pub_b64.clone(),
                device_id: expected_dev_id.clone(),
                device_name: "测试手机".into(),
                paired_at: "1700000000".into(),
                last_connected_at: "1700000001".into(),
            })
            .unwrap();

        let reloaded = HostVault::load_or_create_dir(dir.path()).unwrap();
        assert_eq!(reloaded.noise_static_priv(), priv_bytes);
        assert_eq!(reloaded.hosts().len(), 1);
        assert_eq!(reloaded.hosts()[0].host_name, "主力工作站");
    }

    struct MockHardwareProtector {
        id: &'static str,
        kek: [u8; 32],
    }

    impl KeyProtector for MockHardwareProtector {
        fn id(&self) -> &'static str {
            self.id
        }

        fn protect(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
            let cipher = ChaCha20Poly1305::new((&self.kek).into());
            let mut nonce = [0u8; 12];
            OsRng.fill_bytes(&mut nonce);
            let ct = cipher
                .encrypt(
                    Nonce::from_slice(&nonce),
                    Payload {
                        msg: plain,
                        aad: self.id.as_bytes(),
                    },
                )
                .map_err(|e| format!("mock hardware protect failed: {e}"))?;
            let mut out = Vec::with_capacity(12 + ct.len());
            out.extend_from_slice(&nonce);
            out.extend_from_slice(&ct);
            Ok(out)
        }

        fn unprotect(&self, wrapped: &[u8]) -> Result<Vec<u8>, String> {
            if wrapped.len() < 12 {
                return Err("mock hardware ciphertext truncated".into());
            }
            let cipher = ChaCha20Poly1305::new((&self.kek).into());
            cipher
                .decrypt(
                    Nonce::from_slice(&wrapped[..12]),
                    Payload {
                        msg: &wrapped[12..],
                        aad: self.id.as_bytes(),
                    },
                )
                .map_err(|e| format!("mock hardware unprotect failed: {e}"))
        }
    }

    #[test]
    fn test_custom_hardware_protector_roundtrip_and_tamper_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let make_protector = || {
            Box::new(MockHardwareProtector {
                id: "mock-hw-enclave-v1",
                kek: [0xA5u8; 32],
            })
        };

        let mut vault = HostVault::load_or_create_with(
            Box::new(FileVaultBackend::new(dir.path())),
            make_protector(),
        )
        .unwrap();
        assert_eq!(vault.protector_id(), "mock-hw-enclave-v1");
        let orig_priv = vault.noise_static_priv();
        let orig_dev = vault.device_id().to_owned();
        vault
            .upsert_host(PairedHostRecord {
                host_id: "h_hw".into(),
                host_name: "硬件锁主机".into(),
                relay_url: "wss://relay.whitehole.bot/ws".into(),
                host_noise_pub_b64: vault.noise_static_pub_b64(),
                device_id: orig_dev.clone(),
                device_name: "iPhone 16 Pro".into(),
                paired_at: "1700000100".into(),
                last_connected_at: "1700000100".into(),
            })
            .unwrap();

        let reopened = HostVault::open_with(
            Box::new(FileVaultBackend::new(dir.path())),
            make_protector(),
        )
        .unwrap();
        assert_eq!(reopened.protector_id(), "mock-hw-enclave-v1");
        assert_eq!(reopened.noise_static_priv(), orig_priv);
        assert_eq!(reopened.hosts().len(), 1);

        // 篡改密文 1 bit 后，必须明确拒绝且不得抹除原主机记录文件
        let vault_path = dir.path().join("vault.json");
        let original_json = fs::read_to_string(&vault_path).unwrap();
        let mut parsed: SealedVaultEnvelope = serde_json::from_str(&original_json).unwrap();
        let mut raw_wrapped = URL_SAFE_NO_PAD
            .decode(parsed.wrapped_master_key_b64.as_bytes())
            .unwrap();
        raw_wrapped[14] ^= 0x01;
        parsed.wrapped_master_key_b64 = URL_SAFE_NO_PAD.encode(raw_wrapped);
        fs::write(&vault_path, serde_json::to_string_pretty(&parsed).unwrap()).unwrap();

        let err = HostVault::open_with(
            Box::new(FileVaultBackend::new(dir.path())),
            make_protector(),
        )
        .err()
        .expect("tampered vault must fail to unlock");
        assert!(err.contains("无效") || err.contains("解封") || err.contains("failed"));

        // 不匹配保护器也必须报错
        fs::write(&vault_path, &original_json).unwrap();
        let mismatch_err = HostVault::open_with(
            Box::new(FileVaultBackend::new(dir.path())),
            Box::new(MockHardwareProtector {
                id: "other-hw-v2",
                kek: [0xA5u8; 32],
            }),
        )
        .err()
        .expect("mismatched protector id must be rejected");
        assert!(mismatch_err.contains("不匹配"));
    }

    #[test]
    fn test_legacy_vault_auto_migrates_to_hardware_protector() {
        let dir = tempfile::tempdir().unwrap();
        let mut legacy = HostVault::load_or_create_with(
            Box::new(FileVaultBackend::new(dir.path())),
            Box::new(LegacySealedProtector),
        )
        .unwrap();
        assert_eq!(legacy.protector_id(), "platform-sealed-v1");
        let orig_priv = legacy.noise_static_priv();
        let orig_dev = legacy.device_id().to_owned();
        legacy
            .upsert_host(PairedHostRecord {
                host_id: "h_legacy".into(),
                host_name: "老主机".into(),
                relay_url: "wss://relay.whitehole.bot/ws".into(),
                host_noise_pub_b64: legacy.noise_static_pub_b64(),
                device_id: orig_dev.clone(),
                device_name: "老安卓".into(),
                paired_at: "1700000000".into(),
                last_connected_at: "1700000001".into(),
            })
            .unwrap();

        let make_hw = || {
            Box::new(MockHardwareProtector {
                id: "android-keystore-v1",
                kek: [0x5Au8; 32],
            })
        };

        let upgraded = HostVault::open_with(
            Box::new(FileVaultBackend::new(dir.path())),
            make_hw(),
        )
        .unwrap();
        assert_eq!(upgraded.protector_id(), "android-keystore-v1");
        assert_eq!(upgraded.device_id(), orig_dev);
        assert_eq!(upgraded.noise_static_priv(), orig_priv);
        assert_eq!(upgraded.hosts().len(), 1);
        assert_eq!(upgraded.hosts()[0].host_id, "h_legacy");

        // 确认磁盘信封确实已升级，且再次用同一硬件保护器打开无需 LegacySealedProtector
        let disk_raw = fs::read_to_string(dir.path().join("vault.json")).unwrap();
        assert!(disk_raw.contains("android-keystore-v1"));
        assert!(!disk_raw.contains("platform-sealed-v1"));

        let reopened = HostVault::open_with(
            Box::new(FileVaultBackend::new(dir.path())),
            make_hw(),
        )
        .unwrap();
        assert_eq!(reopened.noise_static_priv(), orig_priv);
        assert_eq!(reopened.hosts().len(), 1);
    }
}
