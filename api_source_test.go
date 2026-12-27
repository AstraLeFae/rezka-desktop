package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSourcesAreToldApart(t *testing.T) {
	store, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a, err := newAPI(store)
	if err != nil {
		t.Fatal(err)
	}
	ask := func(method, body string) (int, string) {
		w := httptest.NewRecorder()
		a.ServeHTTP(w, httptest.NewRequest("POST", "/api/"+method, strings.NewReader(body)))
		return w.Code, w.Body.String()
	}
	if code, body := ask("browse", `{"source":"animego","genre":"../x"}`); code != 500 || !strings.Contains(body, "раздела") {
		t.Error(code, body)
	}
	if code, body := ask("episodes", `{"url":"https://animego.me/anime/nothing"}`); code != 500 || !strings.Contains(body, "адрес тайтла") {
		t.Error(code, body)
	}
	if _, body := ask("settings", `{"settings":{"source":"animego","direct":true}}`); !strings.Contains(body, `"source":"animego"`) || store.Settings().Source != "animego" {
		t.Error(body)
	}
	plain := a.media.WrapPlain("https://v/a.m3u8")
	if !strings.HasSuffix(plain, "&plain=1") || a.media.WrapPlain("") != "" {
		t.Error(plain)
	}
}
