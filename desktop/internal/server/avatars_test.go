package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/store"
)

func buildTestJPEGBytes() []byte {
	return []byte{
		0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10,
		'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00,
		0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
		0xFF, 0xD9,
	}
}

func buildTestWebPBytes() []byte {
	// Minimal valid RIFF/WEBP VP8L header (20 bytes) recognized by http.DetectContentType & magic check.
	payload := []byte("RIFF\x0c\x00\x00\x00WEBPVP8L\x00\x00\x00\x00")
	return payload
}

func buildTestGIFBytes() []byte {
	return []byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
}

func TestSaveAvatarMagicValidationAndSizeLimits(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Reject SVG, HTML, scripts, GIF, non-base64 data URLs, and spoofed MIME headers.
	svgBytes := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)
	htmlBytes := []byte(`<!doctype html><html><body><script>alert(1)</script></body></html>`)
	jsBytes := []byte(`(() => { fetch('/evil'); })();`)

	rejectedPayloads := []struct {
		name     string
		data     string
		mimeType string
	}{
		{"empty", "", ""},
		{"raw_svg_b64", base64.StdEncoding.EncodeToString(svgBytes), ""},
		{"svg_data_url", "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(svgBytes), ""},
		{"svg_plain_data_url", "data:image/svg+xml,<svg></svg>", ""},
		{"svg_spoofed_as_png_data_url", "data:image/png;base64," + base64.StdEncoding.EncodeToString(svgBytes), "image/png"},
		{"html_spoofed_as_jpeg", "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(htmlBytes), "image/jpeg"},
		{"js_spoofed_as_webp", base64.StdEncoding.EncodeToString(jsBytes), "image/webp"},
		{"gif_rejected_for_avatar", base64.StdEncoding.EncodeToString(buildTestGIFBytes()), "image/gif"},
		{"gif_spoofed_as_png", base64.StdEncoding.EncodeToString(buildTestGIFBytes()), "image/png"},
		{"invalid_base64", "!!!not-base64!!!", "image/png"},
	}

	for _, tc := range rejectedPayloads {
		res, _ := callRPC(t, conn, "bad-"+tc.name, "desktop.saveAvatar", map[string]any{
			"data":     tc.data,
			"mimeType": tc.mimeType,
		})
		if res.Error == nil {
			t.Fatalf("case %s expected rejection, got success: %+v", tc.name, res.Result)
		}
	}

	// 2. Reject payload > 256 KiB (262145 bytes) and accept exactly 256 KiB (262144 bytes).
	oversized := make([]byte, maxAvatarAssetBytes+1)
	copy(oversized, minimalValidPNG)
	oversizedRes, _ := callRPC(t, conn, "oversized", "desktop.saveAvatar", map[string]any{
		"data": base64.StdEncoding.EncodeToString(oversized),
	})
	if oversizedRes.Error == nil || oversizedRes.Error.Code != "PAYLOAD_TOO_LARGE" {
		t.Fatalf("expected PAYLOAD_TOO_LARGE for 256KiB+1, got %+v", oversizedRes)
	}

	exactLimit := make([]byte, maxAvatarAssetBytes)
	copy(exactLimit, minimalValidPNG)
	exactRes, _ := callRPC(t, conn, "exact-256k", "desktop.saveAvatar", map[string]any{
		"data": base64.StdEncoding.EncodeToString(exactLimit),
	})
	if exactRes.Error != nil {
		t.Fatalf("expected exact 256KiB PNG to succeed, got %+v", exactRes.Error)
	}

	// 3. Valid PNG, JPEG, and WebP uploads produce SHA-256 16-hex asset specs and files on disk.
	validCases := []struct {
		name    string
		payload string
		wantExt string
	}{
		{"png_data_url", "data:image/png;base64," + base64.StdEncoding.EncodeToString(minimalValidPNG), ".png"},
		{"jpeg_raw_b64", base64.StdEncoding.EncodeToString(buildTestJPEGBytes()), ".jpg"},
		{"webp_data_url", "data:image/webp;base64," + base64.StdEncoding.EncodeToString(buildTestWebPBytes()), ".webp"},
	}

	for _, tc := range validCases {
		res, _ := callRPC(t, conn, "ok-"+tc.name, "desktop.saveAvatar", map[string]any{
			"data": tc.payload,
		})
		if res.Error != nil {
			t.Fatalf("case %s failed: %+v", tc.name, res.Error)
		}
		m := res.Result.(map[string]any)
		avatarSpec := m["avatar"].(string)
		filename := m["filename"].(string)
		urlPath := m["url"].(string)
		if !strings.HasSuffix(filename, tc.wantExt) || !isValidAvatarFilename(filename) {
			t.Fatalf("case %s invalid filename %q (want suffix %s)", tc.name, filename, tc.wantExt)
		}
		if avatarSpec != store.AvatarAssetPrefix+filename || urlPath != avatarRoutePrefix+filename {
			t.Fatalf("case %s unexpected result fields: %+v", tc.name, m)
		}
		if _, err := os.Stat(filepath.Join(st.AvatarsDir(), filename)); err != nil {
			t.Fatalf("case %s file not persisted: %v", tc.name, err)
		}
	}

	// Ensure no leftover .tmp.* files remain in avatars directory.
	entries, err := os.ReadDir(st.AvatarsDir())
	if err != nil {
		t.Fatalf("ReadDir avatars: %v", err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp.") {
			t.Fatalf("unexpected leftover temp file: %s", e.Name())
		}
	}
}

func TestAvatarHTTPHeadersTraversalAndSymlinkRejection(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	uiFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body>SPA</body></html>")},
	}
	srv, err := New(Options{
		Store:         st,
		UIFS:          uiFS,
		ClientFactory: &mockClientFactory{},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	savedPNG, rpcErr := srv.saveAvatarAsset("data:image/png;base64,"+base64.StdEncoding.EncodeToString(minimalValidPNG), "")
	if rpcErr != nil {
		t.Fatalf("saveAvatarAsset png: %+v", rpcErr)
	}
	savedWebP, rpcErr := srv.saveAvatarAsset(base64.StdEncoding.EncodeToString(buildTestWebPBytes()), "image/webp")
	if rpcErr != nil {
		t.Fatalf("saveAvatarAsset webp: %+v", rpcErr)
	}

	baseURL := fmt.Sprintf("http://%s:%d", srv.Host(), srv.Port())

	// 1. Valid GET and HEAD return exact Content-Type, immutable Cache-Control, and nosniff.
	for _, tc := range []struct {
		url      string
		wantMime string
		wantBody []byte
	}{
		{baseURL + savedPNG.URL, "image/png", minimalValidPNG},
		{baseURL + savedWebP.URL, "image/webp", buildTestWebPBytes()},
	} {
		resp, err := http.Get(tc.url)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.url, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d", tc.url, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Type"); got != tc.wantMime {
			t.Fatalf("GET %s Content-Type=%q want %q", tc.url, got, tc.wantMime)
		}
		if got := resp.Header.Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
			t.Fatalf("GET %s Cache-Control=%q", tc.url, got)
		}
		if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("GET %s X-Content-Type-Options=%q", tc.url, got)
		}
		if !bytes.Equal(body, tc.wantBody) {
			t.Fatalf("GET %s body mismatch (got %d bytes, want %d bytes)", tc.url, len(body), len(tc.wantBody))
		}

		headReq, _ := http.NewRequest(http.MethodHead, tc.url, nil)
		headResp, err := http.DefaultClient.Do(headReq)
		if err != nil {
			t.Fatalf("HEAD %s: %v", tc.url, err)
		}
		headBody, _ := io.ReadAll(headResp.Body)
		_ = headResp.Body.Close()
		if headResp.StatusCode != http.StatusOK || len(headBody) != 0 {
			t.Fatalf("HEAD %s status=%d bodyLen=%d", tc.url, headResp.StatusCode, len(headBody))
		}
		if headResp.Header.Get("X-Content-Type-Options") != "nosniff" || headResp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
			t.Fatalf("HEAD %s missing security/cache headers: %+v", tc.url, headResp.Header)
		}
	}

	// 2. Reject non-GET/HEAD methods (e.g. POST/DELETE).
	postResp, err := http.Post(baseURL+savedPNG.URL, "image/png", bytes.NewReader(minimalValidPNG))
	if err != nil {
		t.Fatalf("POST avatar: %v", err)
	}
	_ = postResp.Body.Close()
	if postResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 Method Not Allowed for POST, got %d", postResp.StatusCode)
	}

	// 3. Missing valid-format filename returns 404.
	missingResp, err := http.Get(baseURL + "/api/avatars/0123456789abcdef.png")
	if err != nil {
		t.Fatalf("GET missing avatar: %v", err)
	}
	_ = missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing avatar, got %d", missingResp.StatusCode)
	}

	// 4. Reject path traversal, bad extensions, uppercase, short hashes, and never fall back to index.html.
	badPaths := []string{
		"/api/avatars",
		"/api/avatars/",
		"/api/avatars/../state.json",
		"/api/avatars/..%2fstate.json",
		"/api/avatars/..%5cstate.json",
		"/api/avatars/sub/0123456789abcdef.png",
		"/api/avatars/0123456789abcdef.svg",
		"/api/avatars/0123456789abcdef.html",
		"/api/avatars/0123456789abcdef.gif",
		"/api/avatars/0123456789abcdef.jpeg",
		"/api/avatars/0123456789ABCDEF.png",
		"/api/avatars/short.png",
	}
	for _, p := range badPaths {
		resp, err := http.Get(baseURL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK || strings.Contains(string(body), "SPA") {
			t.Fatalf("path %q must be rejected (never serve 200 or SPA fallback), got status=%d body=%q", p, resp.StatusCode, string(body))
		}
	}

	// 5. Reject symlinked avatar file inside avatars directory.
	outsideFile := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("SECRET_DATA"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	symlinkName := "fedcba9876543210.png"
	symlinkPath := filepath.Join(st.AvatarsDir(), symlinkName)
	if symErr := os.Symlink(outsideFile, symlinkPath); symErr != nil {
		t.Logf("os.Symlink unavailable in current environment (%v); verifying directory symlink guard via fake dir", symErr)
	} else {
		symResp, err := http.Get(baseURL + avatarRoutePrefix + symlinkName)
		if err != nil {
			t.Fatalf("GET symlink avatar: %v", err)
		}
		symBody, _ := io.ReadAll(symResp.Body)
		_ = symResp.Body.Close()
		if symResp.StatusCode != http.StatusForbidden || strings.Contains(string(symBody), "SECRET_DATA") {
			t.Fatalf("symlinked avatar must be rejected with 403, got status=%d body=%q", symResp.StatusCode, string(symBody))
		}
		_ = os.Remove(symlinkPath)
	}

	// Also ensure a directory named like an avatar file is rejected with 403.
	dirTrapName := "aaaa1111bbbb2222.png"
	if err := os.MkdirAll(filepath.Join(st.AvatarsDir(), dirTrapName), 0o755); err != nil {
		t.Fatalf("mkdir trap: %v", err)
	}
	dirResp, err := http.Get(baseURL + avatarRoutePrefix + dirTrapName)
	if err != nil {
		t.Fatalf("GET dir trap: %v", err)
	}
	_ = dirResp.Body.Close()
	if dirResp.StatusCode != http.StatusForbidden {
		t.Fatalf("directory with avatar filename must be rejected with 403, got %d", dirResp.StatusCode)
	}

	// On Windows, NTFS directory junctions (mklink /J) work without admin privileges
	// and trigger os.ModeSymlink / EvalSymlinks escape guards. Verify both read & write rejection.
	if runtime.GOOS == "windows" {
		junctionDataDir := t.TempDir()
		jStore, err := store.New(junctionDataDir)
		if err != nil {
			t.Fatalf("store.New junction: %v", err)
		}
		jSrv, err := New(Options{Store: jStore, ClientFactory: &mockClientFactory{}})
		if err != nil {
			t.Fatalf("New junction server: %v", err)
		}
		if err := jSrv.Start(); err != nil {
			t.Fatalf("Start junction server: %v", err)
		}
		defer func() { _ = jSrv.Shutdown() }()

		outsideDir := t.TempDir()
		outsideAvatarName := "1234567890abcdef.png"
		if err := os.WriteFile(filepath.Join(outsideDir, outsideAvatarName), minimalValidPNG, 0o600); err != nil {
			t.Fatalf("write outside avatar: %v", err)
		}
		cmd := exec.Command("cmd", "/c", "mklink", "/J", jStore.AvatarsDir(), outsideDir)
		if out, mkErr := cmd.CombinedOutput(); mkErr != nil {
			t.Logf("mklink /J unavailable (%v: %s)", mkErr, string(out))
		} else {
			defer func() { _ = os.Remove(jStore.AvatarsDir()) }()
			jBaseURL := fmt.Sprintf("http://%s:%d", jSrv.Host(), jSrv.Port())
			jGetResp, err := http.Get(jBaseURL + avatarRoutePrefix + outsideAvatarName)
			if err != nil {
				t.Fatalf("GET through junction avatars dir: %v", err)
			}
			_ = jGetResp.Body.Close()
			if jGetResp.StatusCode != http.StatusForbidden {
				t.Fatalf("junctioned avatars dir must be rejected with 403 on GET, got %d", jGetResp.StatusCode)
			}

			if _, rpcErr := jSrv.saveAvatarAsset(base64.StdEncoding.EncodeToString(minimalValidPNG), "image/png"); rpcErr == nil {
				t.Fatalf("expected saveAvatarAsset to reject writing through junctioned avatars dir")
			}
		}
	}
}

func TestAvatarOrphanCleanupCaptainExtendedRPCsAndPickFile(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	var pickedArgs struct {
		defaultPath string
		title       string
		extensions  []string
	}
	pickFileResult := ""
	pickFileCanceled := false

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &mockClientFactory{},
		PickFile: func(defaultPath, title string, extensions []string) (string, bool, error) {
			pickedArgs.defaultPath = defaultPath
			pickedArgs.title = title
			pickedArgs.extensions = append([]string(nil), extensions...)
			if pickFileCanceled {
				return "", true, nil
			}
			return pickFileResult, false, nil
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Upload two distinct avatars A (PNG) and B (JPEG).
	resA, _ := callRPC(t, conn, "save-a", "desktop.saveAvatar", map[string]any{
		"data": base64.StdEncoding.EncodeToString(minimalValidPNG),
	})
	if resA.Error != nil {
		t.Fatalf("saveAvatar A: %+v", resA.Error)
	}
	avatarA := resA.Result.(map[string]any)["avatar"].(string)
	fileA := resA.Result.(map[string]any)["filename"].(string)

	resB, _ := callRPC(t, conn, "save-b", "desktop.saveAvatar", map[string]any{
		"data": base64.StdEncoding.EncodeToString(buildTestJPEGBytes()),
	})
	if resB.Error != nil {
		t.Fatalf("saveAvatar B: %+v", resB.Error)
	}
	avatarB := resB.Result.(map[string]any)["avatar"].(string)
	fileB := resB.Result.(map[string]any)["filename"].(string)

	// 2. Create two captains sharing avatar A, with extended CaptainMeta fields.
	c1Res, _ := callRPC(t, conn, "create-c1", "captain.create", map[string]any{
		"alias":       "一号舰长",
		"avatar":      avatarA,
		"accentColor": "#1A73E8",
		"pinned":      true,
		"sortOrder":   5,
		"groupTag":    "前端组",
		"archived":    false,
	})
	if c1Res.Error != nil {
		t.Fatalf("captain.create c1: %+v", c1Res.Error)
	}
	c1ID := c1Res.Result.(map[string]any)["captain"].(map[string]any)["jamId"].(string)

	c2Res, _ := callRPC(t, conn, "create-c2", "captain.create", map[string]any{
		"alias":  "二号舰长",
		"avatar": avatarA,
	})
	if c2Res.Error != nil {
		t.Fatalf("captain.create c2: %+v", c2Res.Error)
	}
	c2ID := c2Res.Result.(map[string]any)["captain"].(map[string]any)["jamId"].(string)

	// 3. Updating c1 from avatar A -> avatar B must keep fileA because c2 still references A.
	upd1, _ := callRPC(t, conn, "upd-c1-b", "captain.update", map[string]any{
		"captainId":   c1ID,
		"avatar":      avatarB,
		"accentColor": "",
		"groupTag":    nil,
		"pinned":      false,
		"sortOrder":   0,
		"archived":    true,
	})
	if upd1.Error != nil {
		t.Fatalf("captain.update c1: %+v", upd1.Error)
	}
	c1Meta, _ := st.GetCaptain(c1ID)
	if c1Meta.Avatar != avatarB || c1Meta.AccentColor != "" || c1Meta.GroupTag != "" || c1Meta.Pinned || c1Meta.SortOrder != 0 || !c1Meta.Archived {
		t.Fatalf("expected c1 extended fields updated/cleared, got %+v", c1Meta)
	}
	if _, err := os.Stat(filepath.Join(st.AvatarsDir(), fileA)); err != nil {
		t.Fatalf("shared avatar A must NOT be deleted while c2 still references it: %v", err)
	}

	// Updating c2 from avatar A -> preset "compass" leaves A unreferenced -> fileA MUST be cleaned up!
	upd2, _ := callRPC(t, conn, "upd-c2-preset", "captain.update", map[string]any{
		"captainId": c2ID,
		"avatar":    "compass",
	})
	if upd2.Error != nil {
		t.Fatalf("captain.update c2: %+v", upd2.Error)
	}
	if _, err := os.Stat(filepath.Join(st.AvatarsDir(), fileA)); !os.IsNotExist(err) {
		t.Fatalf("expected orphan avatar A removed, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(st.AvatarsDir(), fileB)); err != nil {
		t.Fatalf("active avatar B must still exist: %v", err)
	}

	// 4. captain.reorder reorders captains and broadcasts StatePatch.
	reordRes, reordPushed := callRPC(t, conn, "reorder", "captain.reorder", map[string]any{
		"captainIds": []string{c2ID, c1ID},
	})
	if reordRes.Error != nil {
		t.Fatalf("captain.reorder: %+v", reordRes.Error)
	}
	reordCaps := reordRes.Result.(map[string]any)["captains"].([]any)
	if len(reordCaps) != 2 ||
		reordCaps[0].(map[string]any)["jamId"] != c2ID ||
		int(reordCaps[0].(map[string]any)["sortOrder"].(float64)) != 1 ||
		reordCaps[1].(map[string]any)["jamId"] != c1ID ||
		int(reordCaps[1].(map[string]any)["sortOrder"].(float64)) != 2 {
		t.Fatalf("unexpected reorder result: %+v", reordCaps)
	}
	sawReorderPatch := false
	for _, f := range reordPushed {
		if f.Type == "state_patch" && f.Patch != nil && len(f.Patch.Captains) == 2 {
			sawReorderPatch = true
		}
	}
	if !sawReorderPatch {
		t.Fatalf("expected StatePatch.Captains from captain.reorder")
	}

	// 5. settings.update persists & partially updates SidebarPrefs.
	spRes, _ := callRPC(t, conn, "sp-1", "settings.update", map[string]any{
		"settings": map[string]any{
			"sidebarPrefs": map[string]any{
				"mode":                "rail",
				"density":             "compact",
				"sortBy":              "name",
				"groupBy":             "status",
				"widthPx":             240,
				"collapsedCaptainIds": []string{c1ID},
				"archivedOpen":        true,
			},
		},
	})
	if spRes.Error != nil {
		t.Fatalf("settings.update sidebarPrefs: %+v", spRes.Error)
	}
	spPartial, _ := callRPC(t, conn, "sp-2", "settings.update", map[string]any{
		"settings": map[string]any{
			"sidebarPrefs": map[string]any{
				"mode": "grid",
			},
		},
	})
	if spPartial.Error != nil {
		t.Fatalf("settings.update partial sidebarPrefs: %+v", spPartial.Error)
	}
	curSP := st.GetSettings().SidebarPrefs
	if curSP == nil || curSP.Mode != store.SidebarModeGrid || curSP.Density != store.SidebarDensityCompact || curSP.WidthPx != 240 || !curSP.ArchivedOpen {
		t.Fatalf("partial sidebarPrefs update unexpectedly lost fields: %+v", curSP)
	}
	badSP, _ := callRPC(t, conn, "sp-bad", "settings.update", map[string]any{
		"settings": map[string]any{
			"sidebarPrefs": map[string]any{
				"mode": "invalid-mode",
			},
		},
	})
	if badSP.Error == nil || badSP.Error.Code != "INVALID_PARAMS" {
		t.Fatalf("expected INVALID_PARAMS for invalid sidebarPrefs.mode, got %+v", badSP)
	}

	// 6. Deleting c1 removes the last reference to avatar B -> fileB MUST be cleaned up!
	delRes, _ := callRPC(t, conn, "del-c1", "captain.delete", map[string]any{
		"captainId": c1ID,
	})
	if delRes.Error != nil {
		t.Fatalf("captain.delete c1: %+v", delRes.Error)
	}
	if _, err := os.Stat(filepath.Join(st.AvatarsDir(), fileB)); !os.IsNotExist(err) {
		t.Fatalf("expected orphan avatar B removed after deleting c1, stat err=%v", err)
	}

	// 7. desktop.pickFile RPC forwarding, cancelation, and restricted system dir check.
	safeDir := t.TempDir()
	pickFileResult = filepath.Join(safeDir, "avatar.png")
	pfOK, _ := callRPC(t, conn, "pf-ok", "desktop.pickFile", map[string]any{
		"defaultPath": safeDir,
		"title":       "选择头像",
		"extensions":  []string{"png", "webp"},
	})
	if pfOK.Error != nil {
		t.Fatalf("desktop.pickFile ok: %+v", pfOK.Error)
	}
	pfMap := pfOK.Result.(map[string]any)
	if pfMap["canceled"] != false || pfMap["path"] != pickFileResult {
		t.Fatalf("unexpected desktop.pickFile result: %+v", pfMap)
	}
	if pickedArgs.title != "选择头像" || len(pickedArgs.extensions) != 2 || pickedArgs.extensions[0] != "png" {
		t.Fatalf("unexpected PickFile callback args: %+v", pickedArgs)
	}

	pickFileCanceled = true
	pfCancel, _ := callRPC(t, conn, "pf-cancel", "desktop.pickFile", map[string]any{})
	if pfCancel.Error != nil || pfCancel.Result.(map[string]any)["canceled"] != true {
		t.Fatalf("expected canceled=true, got %+v", pfCancel)
	}

	pickFileCanceled = false
	pickFileResult = `C:\Windows\System32\evil.png`
	if sysRes, _ := callRPC(t, conn, "pf-sys32", "desktop.pickFile", map[string]any{}); sysRes.Error == nil || sysRes.Error.Code != "FORBIDDEN" {
		// On non-Windows hosts IsRestrictedSystemDir may differ; verify via /etc if needed.
		if errBytes, _ := json.Marshal(sysRes); !strings.Contains(string(errBytes), "FORBIDDEN") {
			t.Fatalf("expected FORBIDDEN for System32 pickFile result, got %s", string(errBytes))
		}
	}
}
