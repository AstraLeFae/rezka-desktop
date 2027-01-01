package main

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/AstraLeFae/rezka-desktop/core"
)

// hdrezka.me is hosted apart from the others, so a bad route to them does not touch it.
var defaultMirrors = []string{"https://hdrezka.me", "https://hdrezka-home.tv", "https://hdrezka.ag", "https://rezka.ag", "https://hdrzk.org"}

// API answers POST /api/<method> with JSON; failures carry a readable "error".
type API struct {
	store      *Store
	media      *Media
	client     *core.Client
	anime      *core.Anime
	connecting sync.Mutex
	mu         sync.RWMutex
	base       string
}

type request struct {
	URL     string    `json:"url"`
	Voice   int       `json:"voice"`
	Season  int       `json:"season"`
	Episode int       `json:"episode"`
	Genre   string    `json:"genre"`
	Filter  string    `json:"filter"`
	Query   string    `json:"query"`
	Limit   int       `json:"limit"`
	Source  string    `json:"source"` // "" is HDRezka; titles are told apart by their address
	Brief   bool      `json:"brief"`  // details without voices
	Entry   *Entry    `json:"entry"`
	Set     *Settings `json:"settings"`
}

func newAPI(store *Store) (*API, error) {
	a := &API{store: store, client: core.NewClient()}
	a.client.Direct().SetEnabled(store.Settings().Direct)
	a.client.RestorePasses(store.Passes())
	a.anime = core.NewAnime(a.client.Direct().DialContext)
	media, err := startMedia(a.Base, a.client.Direct().DialContext)
	a.media = media
	return a, err
}

// Base is the mirror in use, without a trailing slash; empty when disconnected.
func (a *API) Base() string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.base
}

func (a *API) setBase(v string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.base = v
}

func normalizeMirror(input string) (string, error) {
	text := strings.TrimSpace(input)
	if text == "" {
		return "", nil
	}
	if !strings.Contains(text, "://") {
		text = "https://" + text
	}
	u, err := url.Parse(text)
	if err != nil || u.Scheme != "https" || !strings.Contains(u.Hostname(), ".") {
		return "", errors.New("Адрес должен выглядеть так: https://example.com")
	}
	return "https://" + u.Host, nil
}

func (a *API) connect() error {
	if a.Base() != "" {
		return nil
	}
	a.connecting.Lock()
	defer a.connecting.Unlock()
	if a.Base() != "" {
		return nil
	}
	set := a.store.Settings()
	var list []string
	seen := map[string]bool{"": true}
	for _, m := range append([]string{set.Mirror, set.LastMirror}, defaultMirrors...) {
		if m = strings.TrimRight(m, "/"); !seen[m] {
			seen[m] = true
			list = append(list, m)
		}
	}
	base, err := a.client.Connect(strings.Join(list, "\n"))
	if err != nil {
		return err
	}
	base = strings.TrimRight(base, "/")
	a.setBase(base)
	if err := a.store.SavePasses(a.client.Passes()); err != nil {
		log.Print("passes: ", err) // the check will just be passed again next time
	}
	return a.store.UpdateSettings(func(s *Settings) { s.LastMirror = base })
}

// site runs a call against the current mirror and forgets the mirror if it stopped responding.
func (a *API) site(call func() (string, error)) (json.RawMessage, error) {
	if err := a.connect(); err != nil {
		return nil, err
	}
	used := a.Base()
	raw, err := call()
	if err != nil {
		if connectionProblem.MatchString(err.Error()) && a.Base() == used {
			a.setBase("")
		}
		return nil, err
	}
	return json.RawMessage(raw), nil
}

// here moves a saved link to the mirror in use.
func (a *API) here(raw string) string {
	u, err := url.Parse(raw)
	base, baseErr := url.Parse(a.Base())
	if err != nil || baseErr != nil || base.Host == "" {
		return raw
	}
	u.Scheme, u.Host = base.Scheme, base.Host
	return u.String()
}

func (a *API) stream(r request) (any, error) {
	wrap := a.media.Wrap
	var raw json.RawMessage
	var err error
	if a.anime.Owns(r.URL) {
		wrap = a.media.WrapPlain
		raw, err = plain(a.anime.Stream(r.URL, r.Voice, r.Season, r.Episode))
	} else {
		raw, err = a.site(func() (string, error) { return a.client.Stream(a.here(r.URL), r.Voice, r.Season, r.Episode) })
	}
	if err != nil {
		return nil, err
	}
	var p struct {
		Qualities []struct {
			Name  string `json:"name"`
			HLS   string `json:"hls"`
			MP4   string `json:"mp4"`
			Audio string `json:"audio,omitempty"`
		} `json:"qualities"`
		Subtitles []struct {
			Name string `json:"name"`
			Lang string `json:"lang"`
			URL  string `json:"url"`
		} `json:"subtitles"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	for i := range p.Qualities {
		p.Qualities[i].HLS, p.Qualities[i].MP4 = wrap(p.Qualities[i].HLS), wrap(p.Qualities[i].MP4)
		p.Qualities[i].Audio = wrap(p.Qualities[i].Audio)
	}
	for i := range p.Subtitles {
		p.Subtitles[i].URL = wrap(p.Subtitles[i].URL)
	}
	return p, nil
}

func plain(raw string, err error) (json.RawMessage, error) { return json.RawMessage(raw), err }

// details asks the source the title belongs to.
func (a *API) details(r request) (json.RawMessage, error) {
	if a.anime.Owns(r.URL) {
		return plain(a.anime.Details(r.URL, r.Brief))
	}
	return a.site(func() (string, error) { return a.client.Details(a.here(r.URL)) })
}

func (a *API) call(method string, r request) (any, error) {
	limit := min(max(r.Limit, 1), 180)
	if r.Source == "animego" {
		switch method {
		case "browse":
			return plain(a.anime.Browse(r.Genre, limit))
		case "search":
			return plain(a.anime.Search(r.Query, limit))
		}
	}
	if a.anime.Owns(r.URL) {
		switch method {
		case "related":
			return plain(a.anime.Related(r.URL))
		case "episodes":
			return plain(a.anime.Episodes(r.URL, r.Voice))
		}
	}
	ok := map[string]bool{"ok": true}
	switch method {
	case "boot":
		return map[string]any{"settings": a.store.Settings(), "history": a.store.History(), "media": a.media.Prefix, "version": version, "mirrors": defaultMirrors}, nil
	case "connect":
		err := a.connect()
		return map[string]string{"base": a.Base()}, err
	case "browse":
		return a.site(func() (string, error) { return a.client.Browse(r.Genre, r.Filter, limit) })
	case "search":
		return a.site(func() (string, error) { return a.client.Search(r.Query, limit) })
	case "details":
		return a.details(r)
	case "related":
		return a.site(func() (string, error) { return a.client.Related(a.here(r.URL)) })
	case "episodes":
		return a.site(func() (string, error) { return a.client.Episodes(a.here(r.URL), r.Voice) })
	case "stream":
		return a.stream(r)
	case "cover": // titles imported from rezka-cli have no cover yet
		r.Brief = true
		raw, err := a.details(r)
		if err != nil {
			return nil, err
		}
		var d struct {
			Cover string `json:"cover"`
		}
		if err := json.Unmarshal(raw, &d); err != nil {
			return nil, err
		}
		return d, a.store.SetCover(r.URL, d.Cover)
	case "history":
		return a.store.History(), nil
	case "history-save":
		if r.Entry == nil || r.Entry.URL == "" {
			return nil, errors.New("пустая запись истории")
		}
		if r.Entry.UpdatedAt == 0 {
			r.Entry.UpdatedAt = time.Now().UnixMilli()
			for i := range r.Entry.Episodes {
				r.Entry.Episodes[i].UpdatedAt = r.Entry.UpdatedAt
			}
		}
		return ok, a.store.Put(*r.Entry)
	case "history-remove":
		return ok, a.store.Remove(r.URL)
	case "history-clear":
		return ok, a.store.Clear()
	case "settings":
		if r.Set == nil {
			return nil, errors.New("пустые настройки")
		}
		mirror, err := normalizeMirror(r.Set.Mirror)
		if err != nil {
			return nil, err
		}
		if old := a.store.Settings(); mirror != old.Mirror || r.Set.Direct != old.Direct {
			a.client.Direct().SetEnabled(r.Set.Direct)
			a.setBase("") // probe again, the new address first
		}
		err = a.store.UpdateSettings(func(s *Settings) {
			s.Mirror, s.Quality, s.AutoNext, s.Motion = mirror, r.Set.Quality, r.Set.AutoNext, r.Set.Motion
			s.Enhance = r.Set.Enhance
			s.Smooth = r.Set.Smooth
			s.Direct = r.Set.Direct
			s.Source = r.Set.Source
			s.Volume = min(max(r.Set.Volume, 0), 1)
		})
		return a.store.Settings(), err
	}
	return nil, errors.New("неизвестный метод: " + method)
}

func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	method, isAPI := strings.CutPrefix(r.URL.Path, "/api/")
	if !isAPI || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	var in request
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	out, err := a.call(method, in)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		out = map[string]string{"error": userMessage(err)}
	}
	json.NewEncoder(w).Encode(out)
}

var (
	connectionProblem = regexp.MustCompile(`status code error|anti-bot|Client\.Timeout|deadline exceeded|no such host|dial tcp|connection reset|wsarecv|EOF|tls:`)
	statusCode        = regexp.MustCompile(`status code error: (\d+)`)
)

func userMessage(err error) string {
	text := err.Error()
	has := func(s string) bool { return strings.Contains(text, s) }
	if m := statusCode.FindStringSubmatch(text); m != nil {
		if m[1] == "429" {
			return "Сайт просит не так часто. Подождите минуту и повторите."
		}
		return "Сайт отклонил запрос (код " + m[1] + "). Попробуйте другое зеркало или VPN."
	}
	switch {
	case has("anti-bot"):
		return "Зеркало требует проверку браузера. Укажите другое в настройках."
	case has("no working mirrors"):
		return "Ни одно зеркало не отвечает. Проверьте интернет, VPN или адрес зеркала."
	case has("Client.Timeout"), has("deadline exceeded"):
		return "Сайт отвечает слишком долго."
	case has("no such host"), has("dial tcp"):
		return "Нет соединения с сайтом."
	}
	return text
}
