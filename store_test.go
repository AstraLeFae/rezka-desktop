package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var testTime = time.Unix(1, 0)

const cliSample = `{"titles":{"https://a.tv/series/1-x.html":{"title_name":"X","url":"https://a.tv/series/1-x.html","translations":{
"Дубляж":{"name":"Дубляж","episodes":{"S1E1":{"season":1,"episode":1,"time_pos":10.5,"last_seen":"2026-12-01T10:00:00Z"},
"S1E2":{"season":1,"episode":2,"time_pos":20,"last_seen":"2026-12-02T10:00:00Z"}}}}}}}`

func TestImportCLI(t *testing.T) {
	dir := t.TempDir()
	cli := filepath.Join(dir, "cli.json")
	os.WriteFile(cli, []byte(cliSample), 0o600)
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := s.ImportCLI(cli); n != 1 || err != nil {
		t.Fatal(n, err)
	}
	h := s.History()
	if len(h) != 1 || h[0].Episode != 2 || h[0].Voice != "Дубляж" || len(h[0].Episodes) != 2 || h[0].Episodes[0].Position != 10500 {
		t.Fatalf("%+v", h)
	}
	// A removed title must not return at the next start.
	s.Remove(h[0].URL)
	if s, err = openStore(dir); err != nil {
		t.Fatal(err)
	}
	if n, _ := s.ImportCLI(cli); n != 0 || len(s.History()) != 0 {
		t.Fatal("removed title came back")
	}
}

func TestPutMergesAcrossMirrors(t *testing.T) {
	s, _ := openStore(t.TempDir())
	s.Put(Entry{URL: "https://a.tv/s/1.html", Cover: "c", UpdatedAt: 1, Season: 1, Episode: 1, Episodes: []Progress{{Season: 1, Episode: 1, Position: 5, Duration: 9, UpdatedAt: 1}}})
	s.Put(Entry{URL: "https://b.tv/s/1.html", UpdatedAt: 2, Season: 1, Episode: 2, Episodes: []Progress{{Season: 1, Episode: 2, Position: 7, Duration: 9, UpdatedAt: 2}}})
	h := s.History()
	if len(h) != 1 || len(h[0].Episodes) != 2 || h[0].Cover != "c" || h[0].Episode != 2 {
		t.Fatalf("%+v", h)
	}
}

func TestDamagedHistoryIsKept(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "history.json"), []byte("{oops"), 0o600)
	if _, err := openStore(dir); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "history.json.broken")); string(data) != "{oops" {
		t.Fatal("damaged file lost")
	}
}

func TestMediaProxy(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Referer") != "https://site.tv/" {
			t.Errorf("referer %q", r.Header.Get("Referer"))
		}
		if strings.HasSuffix(r.URL.Path, ".m3u8") {
			io.WriteString(w, "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.bin\"\nseg-1.ts\n")
			return
		}
		http.ServeContent(w, r, "a.mp4", testTime, strings.NewReader("0123456789"))
	}))
	defer up.Close()
	m, err := startMedia(func() string { return "https://site.tv" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	get := func(link, ranges string) (int, string) {
		req, _ := http.NewRequest("GET", link, nil)
		if ranges != "" {
			req.Header.Set("Range", ranges)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if code, body := get(m.Wrap(up.URL+"/v/a.mp4"), "bytes=2-4"); code != 206 || body != "234" {
		t.Fatal(code, body)
	}
	_, list := get(m.Wrap(up.URL+"/v/i.m3u8"), "")
	if !strings.Contains(list, m.Wrap(up.URL+"/v/seg-1.ts")) || !strings.Contains(list, `URI="`+m.Wrap(up.URL+"/v/k.bin")+`"`) {
		t.Fatal(list)
	}
	if code, _ := get(strings.Split(m.Prefix, "/")[0]+"//"+strings.Split(m.Prefix, "/")[2]+"/wrong?u=x", ""); code != 404 {
		t.Fatal("token is not checked")
	}
	if code, _ := get(m.Prefix+"?u=file:///c:/x", ""); code != 400 {
		t.Fatal("scheme is not checked")
	}
}

func TestNormalizeMirror(t *testing.T) {
	for in, want := range map[string]string{"": "", " rezka.ag/ ": "https://rezka.ag", "https://a.tv/x": "https://a.tv", "http://a.tv": "!", "abc": "!"} {
		got, err := normalizeMirror(in)
		if err != nil {
			got = "!"
		}
		if got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestPasses(t *testing.T) {
	dir := t.TempDir()
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Passes(); len(got) != 0 {
		t.Errorf("new store: %v", got)
	}
	if err := s.SavePasses(map[string]string{"x.com": "a=b"}); err != nil {
		t.Fatal(err)
	}
	if got := s.Passes(); got["x.com"] != "a=b" {
		t.Errorf("read back: %v", got)
	}
}
