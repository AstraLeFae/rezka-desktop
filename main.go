// Rezka is a desktop player for HDRezka: the Go core of rezka-gui with a WebView2 interface.
package main

import (
	"context"
	"embed"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

var (
	version  = "0.6.0-test1"
	title    = "Rezka"
	folder   = "rezka-desktop"
	instance = "io.github.astralefae.rezka-desktop" // one window per id; a test build sets its own with -ldflags -X
)

//go:embed all:ui
var embedded embed.FS

func main() {
	serve := flag.String("serve", "", "open the interface in a browser instead of a window, e.g. 127.0.0.1:8765 (for development)")
	data := flag.String("data", "", "folder for history and settings")
	flag.Parse()

	config, err := os.UserConfigDir()
	if err != nil {
		log.Fatal(err)
	}
	if *data == "" {
		*data = filepath.Join(config, folder)
	}
	store, err := openStore(*data)
	if err != nil {
		log.Fatal(err)
	}
	if _, err := store.ImportCLI(filepath.Join(config, "rezka-cli", "history.json")); err != nil {
		log.Print("rezka-cli: ", err)
	}
	api, err := newAPI(store)
	if err != nil {
		log.Fatal(err)
	}
	ui, err := fs.Sub(embedded, "ui")
	if err != nil {
		log.Fatal(err)
	}

	if *serve != "" {
		mux := http.NewServeMux()
		mux.Handle("/api/", api)
		mux.Handle("/", http.FileServer(http.Dir("ui"))) // live files, no rebuild needed
		log.Print("http://", *serve)
		log.Fatal(http.ListenAndServe(*serve, mux))
	}

	var window context.Context
	err = wails.Run(&options.App{
		Title:            title,
		Width:            1360,
		Height:           860,
		MinWidth:         960,
		MinHeight:        620,
		Frameless:        true,
		BackgroundColour: options.NewRGB(15, 16, 20),
		AssetServer:      &assetserver.Options{Assets: ui, Handler: api},
		OnStartup:        func(ctx context.Context) { window = ctx },
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId: instance,
			OnSecondInstanceLaunch: func(options.SecondInstanceData) {
				runtime.WindowUnminimise(window)
				runtime.Show(window)
			},
		},
		Windows: &windows.Options{
			Theme:               windows.Dark,
			WebviewUserDataPath: filepath.Join(*data, "webview"),
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}
