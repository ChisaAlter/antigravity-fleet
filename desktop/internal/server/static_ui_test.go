package server

import (
	"fmt"
	"io"
	"net/http"
	"strings"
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
