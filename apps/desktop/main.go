//go:build darwin

package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/config"
	"spark/apps/desktop/internal/gui"
	"spark/apps/desktop/internal/native"
	"spark/apps/desktop/internal/store"
	"spark/apps/desktop/internal/syncer"
)

//go:embed frontend/dist
var frontend embed.FS

//go:embed packaging/tray.png
var trayIcon []byte

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	service := cfg.CredentialService()
	sessions, err := auth.OpenSessions(auth.NewKeychainStore(service), cfg.APIBaseURL)
	if err != nil {
		return err
	}
	db, err := store.OpenWithOrigin(cfg.DataDir, cfg.APIBaseURL)
	if err != nil {
		return err
	}
	defer db.Close()
	client, err := api.NewClient(cfg.APIBaseURL, cfg.AllowLoopbackHTTP)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	var workers sync.WaitGroup

	engine := syncer.New(db, sessions, client)
	host := &gui.Host{
		Store: db, API: client, Engine: engine, Sessions: sessions,
		Clipboard: native.NewClipboardTracker(), CopyText: native.CopyTextToClipboard,
		OpenURL: native.OpenSystemBrowser, SetDockVisible: native.SetDockVisible,
	}
	defer func() { host.Captures.Shutdown(cancel); workers.Wait() }()
	static, err := fs.Sub(frontend, "frontend/dist")
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.Handle("/local/", host.Handler())
	mux.Handle("/", http.FileServerFS(static))
	var app *application.App
	var panel, book *application.WebviewWindow
	var openBook func(string)
	var flushMu sync.Mutex
	var flushSeq uint64
	flushWaiters := map[string]chan bool{}
	var waitingBook, allowedClose *application.WebviewWindow
	quitAfterFlush := false
	quitFlushDone := false
	completeFlush := func(token string, saved bool) {
		flushMu.Lock()
		ch, ok := flushWaiters[token]
		if ok {
			delete(flushWaiters, token)
		}
		flushMu.Unlock()
		if ok {
			ch <- saved
		}
	}
	requestBookClose := func(w *application.WebviewWindow, quit bool) {
		if waitingBook == w {
			quitAfterFlush = quitAfterFlush || quit
			return
		}
		waitingBook, quitAfterFlush = w, quit
		flushMu.Lock()
		flushSeq++
		token := strconv.FormatUint(flushSeq, 10)
		ch := make(chan bool, 1)
		flushWaiters[token] = ch
		flushMu.Unlock()
		signal(w, "spark-flush-drafts", map[string]string{"token": token})
		go func() {
			// Allow SQLite's five-second busy timeout to finish before asking the user.
			timer := time.NewTimer(6 * time.Second)
			defer timer.Stop()
			var saved bool
			select {
			case saved = <-ch:
			case <-timer.C:
				flushMu.Lock()
				delete(flushWaiters, token)
				flushMu.Unlock()
			}
			application.InvokeAsync(func() {
				if waitingBook != w {
					return
				}
				finish := func() {
					waitingBook = nil
					if quitAfterFlush {
						quitFlushDone = book == w
						app.Quit()
					} else if book == w {
						allowedClose = w
						w.Close()
					}
				}
				if saved || book != w {
					finish()
					return
				}
				dialog := app.Dialog.Warning().AttachToWindow(w).
					SetTitle("尚未确认草稿已保存").
					SetMessage("可以返回手帐重试或复制文字。强制关闭可能丢失最后输入的内容。")
				dialog.AddButton("返回手帐").SetAsDefault().SetAsCancel().OnClick(func() {
					application.InvokeAsync(func() { waitingBook = nil })
				})
				dialog.AddButton("放弃未暂存的输入并关闭").OnClick(func() { application.InvokeAsync(finish) })
				dialog.Show()
			})
		}()
	}
	policy := application.ActivationPolicyRegular
	if host.DockHidden() {
		policy = application.ActivationPolicyAccessory
	}
	reopen := func() {
		application.InvokeAsync(func() {
			if ctx.Err() == nil {
				openBook("")
			}
		})
	}
	app = application.New(application.Options{Name: "Spark", Description: "随手记与手帐", LogLevel: slog.LevelWarn,
		ShouldQuit: func() bool {
			if book == nil || quitFlushDone {
				return true
			}
			requestBookClose(book, true)
			return false
		},
		OnShutdown:     func() { host.Captures.Shutdown(cancel) },
		Assets:         application.AssetOptions{Handler: mux, DisableLogging: true},
		Mac:            application.MacOptions{ActivationPolicy: policy},
		SingleInstance: &application.SingleInstanceOptions{UniqueID: service, OnSecondInstanceLaunch: func(application.SecondInstanceData) { reopen() }},
	})
	refreshTray := func() {
		session, _ := sessions.Load()
		counts, err := db.Counts(session.AccountID)
		editCounts, eerr := db.EditCounts(cfg.APIBaseURL, session.AccountID)
		if err == nil && eerr == nil {
			pending := counts[store.OutboxLocalSaved]+counts[store.OutboxSyncing]+editCounts[store.EditPending]+editCounts[store.EditSyncing] > 0
			attention := session.Public(time.Now()).Expired ||
				counts[store.OutboxNeedsReview]+counts[store.OutboxAuthPaused] > 0 ||
				editCounts[store.EditConflict]+editCounts[store.EditDeletedConflict]+editCounts[store.EditAuthPaused]+editCounts[store.EditScopeRequired]+editCounts[store.EditUnsupported]+editCounts[store.EditNeedsReview] > 0
			native.SetTrayIndicator(pending, attention)
		}
	}
	host.Change = func() {
		if ctx.Err() != nil {
			return
		}
		refreshTray()
		application.InvokeAsync(func() {
			if panel != nil {
				signal(panel, "spark-state", nil)
			}
			if book != nil {
				signal(book, "spark-state", nil)
			}
		})
	}
	client.OnUnauthorized = engine.HandleUnauthorized
	engine.SetOnChange(host.Change)
	first, _ := sessions.Load()
	panel = app.Window.NewWithOptions(application.WebviewWindowOptions{Name: "随手记", Title: "Spark · 随手记", URL: "/?mode=panel", Width: 460, Height: 260, Hidden: first.AccountID != "", Frameless: true, DisableResize: true, BackgroundType: application.BackgroundTypeTransparent,
		Mac: application.MacWindow{WindowClass: application.MacWindowClassPanel, PanelPreferences: application.MacPanelPreferences{NonActivating: true, FloatingPanel: true}, Backdrop: application.MacBackdropTransparent, WindowLevel: application.MacWindowLevelFloating, CollectionBehavior: application.MacWindowCollectionBehaviorCanJoinAllSpaces | application.MacWindowCollectionBehaviorFullScreenAuxiliary}})
	host.PanelVisible = func() bool { return application.InvokeSyncWithResult(panel.IsVisible) }
	hide := func() { panel.Hide(); native.RestoreFrontApp() }
	panelHeight := 260
	show := func() {
		if ctx.Err() != nil {
			return
		}
		engine.RequestCatalog()
		engine.RequestSync()
		if !panel.IsVisible() {
			native.RememberFrontApp()
		}
		native.PositionPanel(panel.NativeWindow(), panelHeight)
		panel.Show()
		panel.Focus()
		signal(panel, "spark-show", nil)
	}
	panel.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) { e.Cancel(); hide() })
	panel.OnWindowEvent(events.Common.WindowLostFocus, func(e *application.WindowEvent) {
		application.InvokeAsync(func() {
			if panel.IsVisible() && !panel.IsFocused() {
				panel.Hide()
			}
		})
	})
	openBook = func(id string) {
		panel.Hide()
		engine.RequestSync()
		engine.RequestCatalog()
		if book == nil {
			path := "/?mode=main&id=" + url.QueryEscape(id)
			// Only the screen manager normalises GetScreen's Retina pixel bounds to points.
			var screen *application.Screen
			if from, err := panel.GetScreen(); err == nil && from != nil {
				screen = app.Screen.GetByID(from.ID)
			}
			if screen == nil {
				screen = app.Screen.GetPrimary()
			}
			book = app.Window.NewWithOptions(bookWindowOptions(path, screen))
			current := book
			closingFullscreen := false
			current.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
				application.InvokeSync(func() {
					if book != current {
						return
					}
					if current.IsFullscreen() {
						e.Cancel()
						closingFullscreen = true
						current.UnFullscreen()
						return
					}
					if allowedClose != current && !quitFlushDone {
						e.Cancel()
						requestBookClose(current, false)
						return
					}
					book = nil
					allowedClose = nil
				})
			})
			current.OnWindowEvent(events.Mac.WindowDidExitFullScreen, func(*application.WindowEvent) {
				application.InvokeAsync(func() {
					if closingFullscreen && book == current {
						closingFullscreen = false
						current.Close()
					}
				})
			})
		} else if id != "" {
			signal(book, "spark-detail", id)
		}
		book.UnMinimise()
		book.Show()
		book.Focus()
	}
	// Wails otherwise reopens every hidden window, including the capture panel.
	app.Event.RegisterApplicationEventHook(events.Mac.ApplicationShouldHandleReopen, func(e *application.ApplicationEvent) {
		e.Cancel()
		reopen()
	})
	tray := app.SystemTray.New()
	tray.SetTemplateIcon(trayIcon)
	toggle := func() {
		application.InvokeAsync(func() {
			if panel.IsVisible() {
				hide()
			} else if book != nil && book.IsFocused() {
				signal(book, "spark-compose", nil)
			} else {
				show()
			}
		})
	}
	tray.OnClick(func() {
		application.InvokeAsync(func() {
			if panel.IsVisible() {
				hide()
				return
			}
			show()
			if err := tray.PositionWindow(panel, 6); err != nil {
				native.PositionPanel(panel.NativeWindow(), panelHeight)
			} else {
				native.ResizePanel(panel.NativeWindow(), panelHeight)
			}
		})
	})
	menu := app.NewMenu()
	menu.Add("随手记").OnClick(func(*application.Context) { application.InvokeAsync(show) })
	menu.Add("打开手帐").OnClick(func(*application.Context) { reopen() })
	menu.AddSeparator()
	menu.Add("退出 Spark").OnClick(func(*application.Context) { app.Quit() })
	tray.SetMenu(menu)
	tray.OnRightClick(tray.OpenMenu)
	var taking atomic.Bool
	screenshot := func() {
		application.InvokeAsync(func() {
			if ctx.Err() != nil || !taking.CompareAndSwap(false, true) {
				return
			}
			if !host.Captures.Begin() {
				taking.Store(false)
				return
			}
			was := panel.IsVisible()
			owner, _ := sessions.Load()
			if owner.AccountID == "" {
				host.Captures.Done()
				taking.Store(false)
				show()
				return
			}
			panel.Hide()
			go func() {
				defer host.Captures.Done()
				defer taking.Store(false)
				data, err := native.CaptureInteractiveScreenshot(ctx)
				if ctx.Err() != nil {
					return
				}
				application.InvokeAsync(func() {
					if ctx.Err() != nil {
						return
					}
					current, _ := sessions.Load()
					if current.AccountID != owner.AccountID {
						return
					}
					if was || len(data) > 0 || err != nil {
						show()
					}
					if err != nil {
						signal(panel, "spark-error", err.Error())
					} else if len(data) > 0 {
						signal(panel, "spark-image", map[string]any{"account": owner.AccountID, "data": data, "filename": "选区截图.png"})
					}
				})
			}()
		})
	}

	refreshShortcutHint := func() {
		capture := db.GetPref("capture_key", "Option+Space")
		shot := db.GetPref("screenshot_key", "Option+Shift+4")
		native.SetTrayShortcutWarning(!app.GlobalShortcut.IsRegistered(capture) || !app.GlobalShortcut.IsRegistered(shot))
	}
	var shortcutMu sync.Mutex
	host.Rebind = func(kind, value string) error {
		shortcutMu.Lock()
		defer shortcutMu.Unlock()
		fn := toggle
		original := "Option+Space"
		if kind == "screenshot" {
			fn = screenshot
			original = "Option+Shift+4"
		}
		old := db.GetPref(kind+"_key", original)
		if old == value {
			return nil
		}
		if err := app.GlobalShortcut.Register(value, fn); err != nil {
			return errors.New("快捷键已被占用，请选择其他组合")
		}
		if err := db.SetPref(kind+"_key", value); err != nil {
			_ = app.GlobalShortcut.Unregister(value)
			return err
		}
		refreshShortcutHint()
		if app.GlobalShortcut.IsRegistered(old) {
			return app.GlobalShortcut.Unregister(old)
		}
		return nil
	}
	host.Action = func(act, arg string) error {
		switch act {
		case "panel":
			application.InvokeAsync(show)
		case "hide":
			application.InvokeAsync(hide)
		case "main":
			application.InvokeAsync(func() { openBook(arg) })
		case "screenshot":
			screenshot()
		case "settings":
			return native.OpenSystemBrowser("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
		case "resize":
			n, e := strconv.Atoi(arg)
			if e != nil {
				return e
			}
			application.InvokeAsync(func() {
				panelHeight = min(560, max(n, 80))
				native.ResizePanel(panel.NativeWindow(), panelHeight)
			})
		case "flush-done", "flush-failed":
			completeFlush(arg, act == "flush-done")
		}
		return nil
	}
	drop := func(text string, paths []string, png []byte) bool {
		if !host.Captures.Begin() {
			return false
		}
		owner, err := sessions.Load()
		if err != nil {
			host.Captures.Done()
			application.InvokeAsync(show)
			return false
		}
		go func() {
			defer host.Captures.Done()
			in := store.EnqueueInput{AccountID: owner.AccountID, RawText: text}
			if len(png) > 0 {
				in.Attachments = []store.PendingAttachmentInput{{Filename: "拖入图片.png", Data: png}}
			}
			if len(paths) > api.MaxImagesPerCol {
				err = errors.New("单条收藏最多附带 9 张图片。")
			}
			for _, path := range paths {
				if err != nil {
					break
				}
				var raw []byte
				raw, err = readImage(path)
				if err == nil {
					in.Attachments = append(in.Attachments, store.PendingAttachmentInput{Filename: filepath.Base(path), Data: raw})
				}
			}
			if err == nil {
				_, err = host.Capture(in)
			}
			if ctx.Err() != nil {
				return
			}
			application.InvokeAsync(func() {
				if ctx.Err() != nil {
					return
				}
				if err != nil {
					show()
					signal(panel, "spark-error", "无法收下拖入的内容，请检查图片格式、大小和数量。")
					return
				}
				tray.SetLabel("✓")
				time.AfterFunc(450*time.Millisecond, func() {
					if ctx.Err() == nil {
						tray.SetLabel("")
					}
				})
			})
		}()
		return true
	}
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		workers.Add(2)
		go func() { defer workers.Done(); refreshTray(); engine.Run(ctx) }()
		go func() {
			defer workers.Done()
			count := native.ClipboardCount()
			host.Clipboard.Observe(count, time.Now())
			t := time.NewTicker(time.Second)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					next := native.ClipboardCount()
					if next != count {
						count = next
						host.Clipboard.Observe(next, time.Now())
					}
				}
			}
		}()
		native.RegisterTrayDropHandlers(func(t string) bool { return drop(t, nil, nil) }, func(p []string) bool { return drop("", p, nil) }, func(data []byte) bool { return drop("", nil, data) }, func() { application.InvokeAsync(show) })
		for _, binding := range []struct {
			key string
			fn  func()
		}{{db.GetPref("capture_key", "Option+Space"), toggle}, {db.GetPref("screenshot_key", "Option+Shift+4"), screenshot}} {
			if err := app.GlobalShortcut.Register(binding.key, binding.fn); err != nil {
				log.Print("无法注册桌面快捷键 ", binding.key)
			}
		}
		refreshShortcutHint()
		if first.AccountID != "" {
			reopen()
		}
	})
	return app.Run()
}

func bookWindowOptions(path string, screen *application.Screen) application.WebviewWindowOptions {
	opts := application.WebviewWindowOptions{
		Name: "灵光手帐", Title: "Spark · 手帐", URL: path, Screen: screen,
		Width: 1196, Height: 814, MinWidth: 720, MinHeight: 500,
		Mac: application.MacWindow{
			TitleBar:           application.MacTitleBarHiddenInset,
			CollectionBehavior: application.MacWindowCollectionBehaviorMoveToActiveSpace | application.MacWindowCollectionBehaviorFullScreenPrimary,
		},
	}
	if screen != nil && screen.WorkArea.Width > 0 && screen.WorkArea.Height > 0 {
		const inset = 16
		opts.Width = max(opts.MinWidth, min(opts.Width, screen.WorkArea.Width-2*inset))
		opts.Height = max(opts.MinHeight, min(opts.Height, screen.WorkArea.Height-2*inset))
	}
	return opts
}

func signal(w *application.WebviewWindow, name string, data any) {
	raw, err := json.Marshal(data)
	if err == nil {
		w.ExecJS(fmt.Sprintf("window.dispatchEvent(new CustomEvent(%q,{detail:%s}))", name, raw))
	}
}
func readImage(path string) ([]byte, error) {
	// Inspect special files without waiting for a FIFO writer during shutdown.
	f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil {
		return nil, e
	}
	if !info.Mode().IsRegular() || info.Size() > api.MaxImageBytes {
		return nil, errors.New("请选择 5 MiB 以内的图片文件")
	}
	return io.ReadAll(io.LimitReader(f, api.MaxImageBytes+1))
}
