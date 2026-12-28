Часть [go-webview2](https://github.com/wailsapp/go-webview2) 1.0.22 (MIT, см. `LICENSE`): только пакеты, нужные приложению.

Отличие от оригинала: `pkg/edge/audio.go` и вызов `withAudibleSound` в `pkg/edge/chromium.go`. Без этого в трансляции окна в Discord нет звука. При обновлении Wails папку нужно обновить вместе с ним.
