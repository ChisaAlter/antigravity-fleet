module agy-captain-desktop

go 1.27.1

require (
	github.com/coder/websocket v1.8.15
	github.com/egoist/mygo v0.10.0
	golang.org/x/sys v0.50.0
)

require github.com/ebitengine/purego v0.11.1 // indirect

replace github.com/egoist/mygo => ./third_party/mygo
