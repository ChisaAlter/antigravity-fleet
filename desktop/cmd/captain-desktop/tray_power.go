package main

import (
	"fmt"
	"log"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"

	"agy-captain-desktop/internal/remote"
	"agy-captain-desktop/internal/server"
)

// KeepAwakeGuard idempotently acquires and releases an OS sleep-prevention assertion.
type KeepAwakeGuard struct {
	mu        sync.Mutex
	active    bool
	release   func()
	acquireFn func() func()
}

// NewKeepAwakeGuard creates a KeepAwakeGuard backed by acquireFn.
func NewKeepAwakeGuard(acquireFn func() func()) *KeepAwakeGuard {
	return &KeepAwakeGuard{acquireFn: acquireFn}
}

// SetActive transitions the sleep-prevention assertion to want.
func (g *KeepAwakeGuard) SetActive(want bool) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if want == g.active {
		return
	}
	if want {
		if g.acquireFn != nil {
			g.release = g.acquireFn()
		}
		g.active = true
		return
	}
	if g.release != nil {
		g.release()
		g.release = nil
	}
	g.active = false
}

// Release unconditionally drops any active sleep-prevention assertion.
func (g *KeepAwakeGuard) Release() {
	g.SetActive(false)
}

// DesktopLifecycleController coordinates system tray驻留, close-to-tray interception,
// power suspend/resume hooks, and active-work keep-awake guards.
type DesktopLifecycleController struct {
	mu         sync.Mutex
	tray       *mygo.Tray
	statusItem *mygo.MenuItem
	offSuspend func()
	offResume  func()
	keepAwake  *KeepAwakeGuard
	quitting   atomic.Bool
}

// NewDesktopLifecycleController constructs a DesktopLifecycleController wired to mygo.Power.KeepAwake.
func NewDesktopLifecycleController() *DesktopLifecycleController {
	return &DesktopLifecycleController{
		keepAwake: NewKeepAwakeGuard(func() func() {
			return mygo.Power.KeepAwake("Whitehole 远程任务运行中", false)
		}),
	}
}

// BeginQuit marks the application as intentionally exiting so window close events are not intercepted.
func (c *DesktopLifecycleController) BeginQuit() {
	if c == nil {
		return
	}
	c.quitting.Store(true)
	c.keepAwake.Release()
}

// ShouldHideOnClose reports whether closing the main window should hide to tray instead of quitting.
func (c *DesktopLifecycleController) ShouldHideOnClose(closeToTray bool) bool {
	if c == nil {
		return false
	}
	return !c.quitting.Load() && closeToTray
}

// HandleActiveWorkChanged updates OS sleep prevention and refreshes tray status label.
func (c *DesktopLifecycleController) HandleActiveWorkChanged(srv *server.Server, active bool) {
	if c == nil || srv == nil {
		return
	}
	wantKeepAwake := !c.quitting.Load() && active && srv.ShouldKeepAwake()
	c.keepAwake.SetActive(wantKeepAwake)
	c.RefreshTrayStatus(srv.RemoteStatus())
}

// InitTray creates the native system tray icon and context menu inside App.WhenReady.
func (c *DesktopLifecycleController) InitTray(shell *NativeShell, srv *server.Server) {
	if c == nil || shell == nil || srv == nil {
		return
	}
	statusItem := &mygo.MenuItem{
		Label:    formatTrayStatusLabel(srv.RemoteStatus()),
		Disabled: true,
	}
	menu := mygo.NewMenu([]*mygo.MenuItem{
		{
			Label: "打开 Whitehole 主窗口",
			Click: func(*mygo.MenuItem, *mygo.Window) {
				shell.RevealExisting()
			},
		},
		statusItem,
		mygo.Separator(),
		{
			Label: "彻底退出",
			Click: func(*mygo.MenuItem, *mygo.Window) {
				c.BeginQuit()
				mygo.App.Quit()
			},
		},
	})
	tray, err := mygo.NewTray(mygo.TrayOptions{
		Icon:    shell.iconPNG,
		ToolTip: "Whitehole",
		Menu:    menu,
	})
	if err != nil {
		log.Printf("初始化系统托盘失败: %v", err)
		return
	}
	tray.OnClick(func() {
		shell.RevealExisting()
	})

	c.mu.Lock()
	c.tray = tray
	c.statusItem = statusItem
	c.mu.Unlock()
}

// InitPower subscribes to OS suspend and resume notifications for fast relay teardown/recovery.
func (c *DesktopLifecycleController) InitPower(srv *server.Server) {
	if c == nil || srv == nil {
		return
	}
	offSusp := mygo.Power.OnSuspend(func() {
		srv.NotifyHostSuspending()
	})
	offRes := mygo.Power.OnResume(func() {
		srv.NotifyHostResumed()
	})
	c.mu.Lock()
	c.offSuspend = offSusp
	c.offResume = offRes
	c.mu.Unlock()
}

// RefreshTrayStatus updates the disabled status line inside the tray menu.
func (c *DesktopLifecycleController) RefreshTrayStatus(status remote.RemoteStatus) {
	if c == nil {
		return
	}
	c.mu.Lock()
	item := c.statusItem
	c.mu.Unlock()
	if item != nil {
		item.SetLabel(formatTrayStatusLabel(status))
	}
}

// Cleanup releases power hooks, keep-awake assertions, and the native tray icon.
func (c *DesktopLifecycleController) Cleanup() {
	if c == nil {
		return
	}
	c.BeginQuit()
	c.mu.Lock()
	offSusp := c.offSuspend
	offRes := c.offResume
	tray := c.tray
	c.offSuspend = nil
	c.offResume = nil
	c.tray = nil
	c.statusItem = nil
	c.mu.Unlock()

	if offSusp != nil {
		offSusp()
	}
	if offRes != nil {
		offRes()
	}
	if tray != nil {
		tray.Destroy()
	}
}

func formatTrayStatusLabel(status remote.RemoteStatus) string {
	if !status.Enabled {
		return "手机远控：未启用"
	}
	switch status.RelayState {
	case remote.RelayStateConnected:
		return fmt.Sprintf("手机远控：已连接中继（%d 台在线）", status.ActiveConnections)
	case remote.RelayStateConnecting:
		return "手机远控：正在连接中继…"
	case remote.RelayStateSuspended:
		return "手机远控：系统休眠中"
	case remote.RelayStateError:
		return "手机远控：连接异常（重连中）"
	default:
		return "手机远控：未启用"
	}
}
