package main

import (
	"embed"
	"io/fs"
)

//go:embed all:ui_embed
var uiEmbedFS embed.FS

//go:embed assets/icon.png
var appIconPNG []byte

// EmbeddedUI returns the sub-filesystem rooted at ui_embed for HTTP static UI serving.
func EmbeddedUI() (fs.FS, error) {
	return fs.Sub(uiEmbedFS, "ui_embed")
}

// AppIconPNG returns a copy of the embedded 256x256 PNG application icon.
func AppIconPNG() []byte {
	return append([]byte(nil), appIconPNG...)
}
