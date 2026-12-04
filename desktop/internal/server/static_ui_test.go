package server

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"agy-captain-desktop/internal/store"
)

func TestStaticUIMimeTypesImmutableCacheAndSPAFallback(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	indexHTML := "<!doctype html><html><head><title>Captain</title></head><body>OK</body></html>"
	uiFS := fstest.MapFS{
		"index.html":                  {Data: []byte(indexHTML)},
		"help.htm":                    {Data: []byte("<html><body>Help</body></html>")},
		"assets/entry-app-111111.js":  {Data: []byte("console.log('app');")},
		"assets/worker-222222.mjs":    {Data: []byte("export default 1;")},
		"assets/style-333333.css":     {Data: []byte("body{color:#000}")},
		"assets/logo-444444.svg":      {Data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`)},
		"assets/katex-555555.woff2":   {Data: []byte("wOF2")},
		"assets/katex-666666.woff":    {Data: []byte("wOFF")},
		"assets/katex-777777.ttf":     {Data: []byte("\x00\x01\x00\x00")},
		"assets/badge-888888.png":     {Data: minimalValidPNG},
		"assets/hero-999999.webp":     {Data: buildTestWebPBytes()},
		"assets/manifest-aaaaaa.json": {Data: []byte(`{"ok":true}`)},
		"manifest.json":               {Data: []byte(`{"name":"captain"}`)},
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

	baseURL := fmt.Sprintf("http://%s:%d", srv.Host(), srv.Port())

	// 1. Verify exact Content-Type and Cache-Control across all required asset extensions & SPA routes.
	cases := []struct {
		path      string
		wantMime  string
		wantCache string
		wantSub   string
	}{
		{"/", "text/html; charset=utf-8", "no-store", "Captain"},
		{"/index.html", "text/html; charset=utf-8", "no-store", "Captain"},
		{"/help.htm", "text/html; charset=utf-8", "", "Help"},
		{"/captain/cap_123/settings", "text/html; charset=utf-8", "no-store", "Captain"},
		{"/assets/entry-app-111111.js", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable", "console.log"},
		{"/assets/worker-222222.mjs", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable", "export default"},
		{"/assets/style-333333.css", "text/css; charset=utf-8", "public, max-age=31536000, immutable", "color:#000"},
		{"/assets/logo-444444.svg", "image/svg+xml", "public, max-age=31536000, immutable", "<svg"},
		{"/assets/katex-555555.woff2", "font/woff2", "public, max-age=31536000, immutable", "wOF2"},
		{"/assets/katex-666666.woff", "font/woff", "public, max-age=31536000, immutable", "wOFF"},
		{"/assets/katex-777777.ttf", "font/ttf", "public, max-age=31536000, immutable", ""},
		{"/assets/badge-888888.png", "image/png", "public, max-age=31536000, immutable", ""},
		{"/assets/hero-999999.webp", "image/webp", "public, max-age=31536000, immutable", "WEBP"},
		{"/assets/manifest-aaaaaa.json", "application/json", "public, max-age=31536000, immutable", `"ok":true`},
		{"/manifest.json", "application/json", "", `"name":"captain"`},
	}

	for _, tc := range cases {
		resp, err := http.Get(baseURL + tc.path)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.path, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%q", tc.path, resp.StatusCode, string(body))
		}
		if gotMime := resp.Header.Get("Content-Type"); gotMime != tc.wantMime {
			t.Fatalf("GET %s Content-Type=%q, want %q", tc.path, gotMime, tc.wantMime)
		}
		if gotCache := resp.Header.Get("Cache-Control"); gotCache != tc.wantCache {
			t.Fatalf("GET %s Cache-Control=%q, want %q", tc.path, gotCache, tc.wantCache)
		}
		if tc.wantSub != "" && !strings.Contains(string(body), tc.wantSub) {
			t.Fatalf("GET %s body=%q does not contain %q", tc.path, string(body), tc.wantSub)
		}
	}

	// 2. HEAD on assets/ preserves Content-Type and immutable Cache-Control with empty body.
	headReq, _ := http.NewRequest(http.MethodHead, baseURL+"/assets/entry-app-111111.js", nil)
	headResp, err := http.DefaultClient.Do(headReq)
	if err != nil {
		t.Fatalf("HEAD asset: %v", err)
	}
	headBody, _ := io.ReadAll(headResp.Body)
	_ = headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK ||
		len(headBody) != 0 ||
		headResp.Header.Get("Content-Type") != "text/javascript; charset=utf-8" ||
		headResp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("unexpected HEAD response: status=%d headers=%+v bodyLen=%d", headResp.StatusCode, headResp.Header, len(headBody))
	}

	// 3. Missing static assets with file extensions MUST return 404 (never fall back to index.html).
	missingPaths := []string{
		"/assets/missing-chunk.js",
		"/assets/missing-style.css",
		"/assets/missing-font.woff2",
		"/missing-icon.png",
		"/missing-data.json",
	}
	for _, mp := range missingPaths {
		resp, err := http.Get(baseURL + mp)
		if err != nil {
			t.Fatalf("GET missing %s: %v", mp, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound || strings.Contains(string(body), "Captain") {
			t.Fatalf("missing static asset %s must return 404 without SPA fallback, got status=%d body=%q", mp, resp.StatusCode, string(body))
		}
	}
}

func TestStaticUIGzipETagAnd304(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	defer func() { _ = st.Close() }()

	bigJS := strings.Repeat("export const featureFlag = true; // compressible bundle chunk\n", 40)
	bigCSS := strings.Repeat(".captain-pane{display:flex;flex-direction:column;gap:8px;}\n", 30)
	tinyJS := "console.log(1);"
	bigPNG := append(append([]byte{}, minimalValidPNG...), bytes.Repeat([]byte{0x42}, 1500)...)
	indexHTML := "<!doctype html><html><head><title>Captain</title></head><body>" + strings.Repeat("<span>ready</span>", 80) + "</body></html>"

	uiFS := fstest.MapFS{
		"index.html":              {Data: []byte(indexHTML)},
		"assets/app-123456.js":    {Data: []byte(bigJS)},
		"assets/style-123456.css": {Data: []byte(bigCSS)},
		"assets/tiny-111111.js":   {Data: []byte(tinyJS)},
		"assets/logo-777777.png":  {Data: bigPNG},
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

	baseURL := fmt.Sprintf("http://%s:%d", srv.Host(), srv.Port())
	client := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}

	// 1. Non-gzip client receives raw uncompressed bytes + strong ETag + Vary.
	reqRaw, _ := http.NewRequest(http.MethodGet, baseURL+"/assets/app-123456.js", nil)
	respRaw, err := client.Do(reqRaw)
	if err != nil {
		t.Fatalf("GET raw: %v", err)
	}
	rawBody, _ := io.ReadAll(respRaw.Body)
	_ = respRaw.Body.Close()
	etag := respRaw.Header.Get("ETag")
	if respRaw.StatusCode != http.StatusOK || respRaw.Header.Get("Content-Encoding") != "" {
		t.Fatalf("unexpected raw response: status=%d encoding=%q", respRaw.StatusCode, respRaw.Header.Get("Content-Encoding"))
	}
	if etag == "" || strings.HasPrefix(etag, "W/") {
		t.Fatalf("expected strong ETag, got %q", etag)
	}
	if !strings.Contains(respRaw.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("expected Vary: Accept-Encoding, got %q", respRaw.Header.Get("Vary"))
	}
	if string(rawBody) != bigJS {
		t.Fatalf("raw body mismatch: len=%d want=%d", len(rawBody), len(bigJS))
	}

	// 2. Gzip client receives Content-Encoding: gzip and compressed payload expanding to raw bytes.
	reqGz, _ := http.NewRequest(http.MethodGet, baseURL+"/assets/app-123456.js", nil)
	reqGz.Header.Set("Accept-Encoding", "gzip, deflate")
	respGz, err := client.Do(reqGz)
	if err != nil {
		t.Fatalf("GET gzip: %v", err)
	}
	gzBody, _ := io.ReadAll(respGz.Body)
	_ = respGz.Body.Close()
	if respGz.StatusCode != http.StatusOK || respGz.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip response, status=%d encoding=%q", respGz.StatusCode, respGz.Header.Get("Content-Encoding"))
	}
	if respGz.Header.Get("ETag") != etag {
		t.Fatalf("ETag changed for gzip response: got=%q want=%q", respGz.Header.Get("ETag"), etag)
	}
	if len(gzBody) >= len(bigJS) {
		t.Fatalf("expected compressed payload < raw (%d >= %d)", len(gzBody), len(bigJS))
	}
	gr, err := gzip.NewReader(bytes.NewReader(gzBody))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	unpacked, err := io.ReadAll(gr)
	_ = gr.Close()
	if err != nil || string(unpacked) != bigJS {
		t.Fatalf("gunzip mismatch: err=%v len=%d", err, len(unpacked))
	}

	// 2b. Verify compressible CSS also serves BestSpeed gzip accurately.
	reqCSS, _ := http.NewRequest(http.MethodGet, baseURL+"/assets/style-123456.css", nil)
	reqCSS.Header.Set("Accept-Encoding", "gzip")
	respCSS, err := client.Do(reqCSS)
	if err != nil {
		t.Fatalf("GET css gzip: %v", err)
	}
	cssGzBody, _ := io.ReadAll(respCSS.Body)
	_ = respCSS.Body.Close()
	if respCSS.StatusCode != http.StatusOK || respCSS.Header.Get("Content-Encoding") != "gzip" || len(cssGzBody) >= len(bigCSS) {
		t.Fatalf("expected compressed CSS response, status=%d encoding=%q len=%d/%d", respCSS.StatusCode, respCSS.Header.Get("Content-Encoding"), len(cssGzBody), len(bigCSS))
	}

	// 3. Explicit q=0 disables gzip.
	reqNoGz, _ := http.NewRequest(http.MethodGet, baseURL+"/assets/app-123456.js", nil)
	reqNoGz.Header.Set("Accept-Encoding", "gzip;q=0, identity")
	respNoGz, err := client.Do(reqNoGz)
	if err != nil {
		t.Fatalf("GET gzip;q=0: %v", err)
	}
	noGzBody, _ := io.ReadAll(respNoGz.Body)
	_ = respNoGz.Body.Close()
	if respNoGz.Header.Get("Content-Encoding") != "" || string(noGzBody) != bigJS {
		t.Fatalf("expected raw payload when gzip;q=0, got encoding=%q", respNoGz.Header.Get("Content-Encoding"))
	}

	// 4. If-None-Match (exact or weak) returns 304 Not Modified with empty body.
	for _, headerVal := range []string{etag, "W/" + etag, `"other", ` + etag} {
		req304, _ := http.NewRequest(http.MethodGet, baseURL+"/assets/app-123456.js", nil)
		req304.Header.Set("If-None-Match", headerVal)
		resp304, err := client.Do(req304)
		if err != nil {
			t.Fatalf("GET 304 (%s): %v", headerVal, err)
		}
		b304, _ := io.ReadAll(resp304.Body)
		_ = resp304.Body.Close()
		if resp304.StatusCode != http.StatusNotModified || len(b304) != 0 || resp304.Header.Get("ETag") != etag {
			t.Fatalf("expected 304 for %q, got status=%d bodyLen=%d etag=%q", headerVal, resp304.StatusCode, len(b304), resp304.Header.Get("ETag"))
		}
	}

	// 5. Small assets (<1024B) and binary assets (.png) skip pre-compression even with Accept-Encoding: gzip.
	for _, tc := range []struct {
		path string
		want []byte
	}{
		{"/assets/tiny-111111.js", []byte(tinyJS)},
		{"/assets/logo-777777.png", bigPNG},
	} {
		req, _ := http.NewRequest(http.MethodGet, baseURL+tc.path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.path, err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" || !bytes.Equal(got, tc.want) {
			t.Fatalf("expected uncompressed response for %s, status=%d encoding=%q", tc.path, resp.StatusCode, resp.Header.Get("Content-Encoding"))
		}
	}

	// 6. Concurrent access to SPA route & gzipped asset must remain race-free and consistent.
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, baseURL+"/captain/test-route", nil)
			if idx%2 == 0 {
				req.Header.Set("Accept-Encoding", "gzip")
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Errorf("concurrent GET: %v", err)
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Errorf("concurrent GET status=%d", resp.StatusCode)
			}
		}(g)
	}
	wg.Wait()
}
