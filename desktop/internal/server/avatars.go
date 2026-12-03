package server

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"agy-captain-desktop/internal/store"
)

const (
	// maxAvatarAssetBytes caps decoded custom avatar uploads at 256 KiB.
	maxAvatarAssetBytes = 256 * 1024
	avatarRoutePrefix   = "/api/avatars/"
)

var avatarFilenameRegexp = regexp.MustCompile(`^[a-f0-9]{16,64}\.(webp|png|jpg)$`)

// SaveAvatarResult is returned by the desktop.saveAvatar RPC.
type SaveAvatarResult struct {
	Avatar   string `json:"avatar"`
	Filename string `json:"filename"`
	URL      string `json:"url"`
}

func isValidAvatarFilename(name string) bool {
	return avatarFilenameRegexp.MatchString(name)
}

func avatarContentTypeForExt(ext string) string {
	switch strings.ToLower(strings.TrimPrefix(ext, ".")) {
	case "png":
		return "image/png"
	case "jpg":
		return "image/jpeg"
	case "webp":
		return "image/webp"
	default:
		return "application/octet-stream"
	}
}

func isAllowedAvatarDeclaredMime(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "", "image/png", "image/jpeg", "image/jpg", "image/webp":
		return true
	default:
		return false
	}
}

// detectSafeAvatarImage inspects magic header bytes to allow ONLY PNG, JPEG, and WebP.
// Scriptable formats such as SVG, HTML, or XML are strictly rejected.
func detectSafeAvatarImage(raw []byte) (ext string, mimeType string, ok bool) {
	if len(raw) == 0 || len(raw) > maxAvatarAssetBytes {
		return "", "", false
	}
	sniffed := strings.ToLower(strings.TrimSpace(http.DetectContentType(raw)))
	switch {
	case len(raw) >= 8 &&
		raw[0] == 0x89 && raw[1] == 0x50 && raw[2] == 0x4E && raw[3] == 0x47 &&
		raw[4] == 0x0D && raw[5] == 0x0A && raw[6] == 0x1A && raw[7] == 0x0A &&
		sniffed == "image/png":
		return "png", "image/png", true
	case len(raw) >= 3 &&
		raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF &&
		sniffed == "image/jpeg":
		return "jpg", "image/jpeg", true
	case len(raw) >= 12 &&
		raw[0] == 'R' && raw[1] == 'I' && raw[2] == 'F' && raw[3] == 'F' &&
		raw[8] == 'W' && raw[9] == 'E' && raw[10] == 'B' && raw[11] == 'P' &&
		sniffed == "image/webp":
		return "webp", "image/webp", true
	default:
		return "", "", false
	}
}

func decodeAvatarUploadPayload(rawData, declaredMime string) ([]byte, string, *RPCError) {
	if !isAllowedAvatarDeclaredMime(declaredMime) {
		return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "仅支持 PNG、JPEG 或 WebP 格式头像"}
	}

	trimmed := strings.TrimSpace(rawData)
	if trimmed == "" {
		return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "头像图片数据不能为空"}
	}

	b64 := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		commaIdx := strings.IndexByte(trimmed, ',')
		if commaIdx < 5 {
			return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "无效的 data URL 图片格式"}
		}
		meta := trimmed[5:commaIdx]
		parts := strings.Split(meta, ";")
		if len(parts) < 2 || !strings.EqualFold(strings.TrimSpace(parts[len(parts)-1]), "base64") {
			return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "头像 data URL 必须使用 base64 编码"}
		}
		if !isAllowedAvatarDeclaredMime(parts[0]) {
			return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "仅支持 PNG、JPEG 或 WebP 格式头像"}
		}
		b64 = trimmed[commaIdx+1:]
	}

	b64 = stripWhitespace(b64)
	if b64 == "" {
		return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "头像图片 base64 数据不能为空"}
	}
	if base64.StdEncoding.DecodedLen(len(b64)) > maxAvatarAssetBytes+4 {
		return nil, "", &RPCError{Code: "PAYLOAD_TOO_LARGE", Message: "头像图片大小不能超过 256 KiB"}
	}

	decoded, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(b64)
		if err != nil {
			return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("头像图片 base64 解码失败: %v", err)}
		}
	}
	if len(decoded) == 0 {
		return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "头像图片内容不能为空"}
	}
	if len(decoded) > maxAvatarAssetBytes {
		return nil, "", &RPCError{Code: "PAYLOAD_TOO_LARGE", Message: "头像图片大小不能超过 256 KiB"}
	}

	ext, _, ok := detectSafeAvatarImage(decoded)
	if !ok {
		return nil, "", &RPCError{Code: "INVALID_PARAMS", Message: "仅支持真实的 PNG、JPEG 或 WebP 图片文件（禁止 SVG/HTML/脚本）"}
	}
	return decoded, ext, nil
}

func stripWhitespace(s string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n':
			return -1
		default:
			return r
		}
	}, s)
}

func resolveSafeAvatarsDir(st *store.Store, createIfMissing bool) (string, string, error) {
	if st == nil {
		return "", "", errors.New("store is nil")
	}
	dataDir := st.DataDir()
	avatarsDir := st.AvatarsDir()

	if createIfMissing {
		if info, err := os.Lstat(avatarsDir); err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return "", "", errors.New("avatars directory must be a regular directory")
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", "", err
		} else if err := os.MkdirAll(avatarsDir, 0o755); err != nil {
			return "", "", err
		}
	} else {
		info, err := os.Lstat(avatarsDir)
		if err != nil {
			return "", "", err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", errors.New("avatars directory must be a regular directory")
		}
	}

	realDataDir, err := filepath.EvalSymlinks(dataDir)
	if err != nil {
		return "", "", err
	}
	realAvatarsDir, err := filepath.EvalSymlinks(avatarsDir)
	if err != nil {
		return "", "", err
	}
	if !isPathInside(realDataDir, realAvatarsDir) || strings.EqualFold(filepath.Clean(realDataDir), filepath.Clean(realAvatarsDir)) {
		return "", "", errors.New("avatars directory escapes dataDir")
	}
	return avatarsDir, realAvatarsDir, nil
}

func resolveSafeAvatarFile(st *store.Store, filename string) (string, os.FileInfo, error) {
	if !isValidAvatarFilename(filename) {
		return "", nil, errInvalidAvatarFilename
	}
	avatarsDir, realAvatarsDir, err := resolveSafeAvatarsDir(st, false)
	if err != nil {
		return "", nil, err
	}
	target := filepath.Join(avatarsDir, filename)
	if !isPathInside(avatarsDir, target) {
		return "", nil, errAvatarPathEscape
	}
	info, err := os.Lstat(target)
	if err != nil {
		return "", nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
		return "", nil, errAvatarSymlinkOrDir
	}
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return "", nil, err
	}
	if !isPathInside(realAvatarsDir, realTarget) || !strings.EqualFold(filepath.Dir(filepath.Clean(realTarget)), filepath.Clean(realAvatarsDir)) {
		return "", nil, errAvatarPathEscape
	}
	return target, info, nil
}

var (
	errInvalidAvatarFilename = errors.New("invalid avatar filename")
	errAvatarPathEscape      = errors.New("avatar path escapes avatars directory")
	errAvatarSymlinkOrDir    = errors.New("avatar target is symlink or directory")
)

func (s *Server) saveAvatarAsset(rawData, declaredMime string) (SaveAvatarResult, *RPCError) {
	decoded, ext, rpcErr := decodeAvatarUploadPayload(rawData, declaredMime)
	if rpcErr != nil {
		return SaveAvatarResult{}, rpcErr
	}

	sum := sha256.Sum256(decoded)
	hashPrefix := hex.EncodeToString(sum[:])[:16]
	filename := hashPrefix + "." + ext

	s.avatarMu.Lock()
	defer s.avatarMu.Unlock()

	avatarsDir, _, err := resolveSafeAvatarsDir(s.store, true)
	if err != nil {
		return SaveAvatarResult{}, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("初始化头像存储目录失败: %v", err)}
	}
	target := filepath.Join(avatarsDir, filename)
	if info, statErr := os.Lstat(target); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
			return SaveAvatarResult{}, &RPCError{Code: "FORBIDDEN", Message: "拒绝写入指向符号链接或目录的头像路径"}
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return SaveAvatarResult{}, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("检查头像目标文件失败: %v", statErr)}
	}

	if err := writeAvatarFileAtomic(target, decoded); err != nil {
		return SaveAvatarResult{}, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("保存头像文件失败: %v", err)}
	}

	return SaveAvatarResult{
		Avatar:   store.AvatarAssetPrefix + filename,
		Filename: filename,
		URL:      avatarRoutePrefix + filename,
	}, nil
}

func (s *Server) cleanupOrphanAvatarAsset(avatarSpec string) {
	filename, ok := store.ParseAvatarAssetFilename(avatarSpec)
	if !ok || !isValidAvatarFilename(filename) {
		return
	}

	s.avatarMu.Lock()
	defer s.avatarMu.Unlock()

	if s.store.IsAvatarAssetReferenced(filename) {
		return
	}
	target, _, err := resolveSafeAvatarFile(s.store, filename)
	if err != nil {
		return
	}
	_ = os.Remove(target)
}

// AvatarAssetData is returned by the asset.getAvatar RPC for encrypted remote clients.
type AvatarAssetData struct {
	Avatar     string `json:"avatar"`
	Filename   string `json:"filename"`
	MimeType   string `json:"mimeType"`
	DataBase64 string `json:"dataBase64"`
}

func (s *Server) getAvatarAssetData(rawAvatar string) (AvatarAssetData, *RPCError) {
	trimmed := strings.TrimSpace(rawAvatar)
	if trimmed == "" {
		return AvatarAssetData{}, &RPCError{Code: "INVALID_PARAMS", Message: "avatar 参数不能为空"}
	}
	filename := trimmed
	if strings.HasPrefix(trimmed, store.AvatarAssetPrefix) {
		parsed, ok := store.ParseAvatarAssetFilename(trimmed)
		if !ok {
			return AvatarAssetData{}, &RPCError{Code: "INVALID_PARAMS", Message: "非法的本地头像资产标识"}
		}
		filename = parsed
	}
	if !isValidAvatarFilename(filename) {
		return AvatarAssetData{}, &RPCError{Code: "INVALID_PARAMS", Message: "非法的本地头像文件名"}
	}
	target, info, err := resolveSafeAvatarFile(s.store, filename)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return AvatarAssetData{}, &RPCError{Code: "NOT_FOUND", Message: "头像资源不存在"}
		}
		return AvatarAssetData{}, &RPCError{Code: "FORBIDDEN", Message: fmt.Sprintf("拒绝访问头像资源: %v", err)}
	}
	if info.Size() > maxAvatarAssetBytes {
		return AvatarAssetData{}, &RPCError{Code: "PAYLOAD_TOO_LARGE", Message: "头像资源超出大小限制"}
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return AvatarAssetData{}, &RPCError{Code: "READ_ERROR", Message: fmt.Sprintf("读取头像资源失败: %v", err)}
	}
	if len(data) > maxAvatarAssetBytes {
		return AvatarAssetData{}, &RPCError{Code: "PAYLOAD_TOO_LARGE", Message: "头像资源超出大小限制"}
	}
	return AvatarAssetData{
		Avatar:     store.AvatarAssetPrefix + filename,
		Filename:   filename,
		MimeType:   avatarContentTypeForExt(filepath.Ext(filename)),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}

func (s *Server) handleAvatarAsset(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.URL.Path, avatarRoutePrefix) {
		http.NotFound(w, r)
		return
	}
	filename := strings.TrimPrefix(r.URL.Path, avatarRoutePrefix)
	if !isValidAvatarFilename(filename) {
		http.Error(w, "Invalid avatar filename", http.StatusBadRequest)
		return
	}

	target, info, err := resolveSafeAvatarFile(s.store, filename)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.NotFound(w, r)
			return
		}
		if errors.Is(err, errAvatarSymlinkOrDir) || errors.Is(err, errAvatarPathEscape) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if info.Size() > maxAvatarAssetBytes {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	f, err := os.Open(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.NotFound(w, r)
			return
		}
		http.Error(w, "Failed to read avatar", http.StatusInternalServerError)
		return
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, maxAvatarAssetBytes+1))
	if err != nil {
		http.Error(w, "Failed to read avatar", http.StatusInternalServerError)
		return
	}
	if len(data) > maxAvatarAssetBytes {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Content-Type", avatarContentTypeForExt(filepath.Ext(filename)))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func writeAvatarFileAtomic(destPath string, data []byte) error {
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.tmp.%s", destPath, hex.EncodeToString(rnd[:]))
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	backoffs := []time.Duration{0, 10 * time.Millisecond, 25 * time.Millisecond, 50 * time.Millisecond}
	var renameErr error
	for _, d := range backoffs {
		if d > 0 {
			time.Sleep(d)
		}
		renameErr = os.Rename(tmpPath, destPath)
		if renameErr == nil {
			return nil
		}
	}
	_ = os.Remove(tmpPath)
	return renameErr
}
