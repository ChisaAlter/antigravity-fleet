module agy-captain-desktop

go 1.27.1

require (
	github.com/coder/websocket v1.8.15
	github.com/egoist/mygo v0.10.0
	github.com/flynn/noise v1.1.0
	github.com/skip2/go-qrcode v0.0.0-20200617195104-da1b6568686e
	golang.org/x/sys v0.50.0
)

require (
	github.com/ebitengine/purego v0.11.1 // indirect
	golang.org/x/crypto v0.0.0-20210322153248-0c34fe9e7dc2 // indirect
)

replace github.com/egoist/mygo => ./third_party/mygo
