package main

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Progress of one episode; season 0 stands for a film. Times are in milliseconds.
type Progress struct {
	Season    int   `json:"season"`
	Episode   int   `json:"episode"`
	Position  int64 `json:"position"`
	Duration  int64 `json:"duration"`
	UpdatedAt int64 `json:"updated_at"`
}

type Entry struct {
	URL       string     `json:"url"`
	Title     string     `json:"title"`
	Cover     string     `json:"cover"`
	Voice     string     `json:"voice"`
	Season    int        `json:"season"`
	Episode   int        `json:"episode"`
	UpdatedAt int64      `json:"updated_at"`
	Episodes  []Progress `json:"episodes"`
}

type Settings struct {
	Mirror     string  `json:"mirror"`
	LastMirror string  `json:"last_mirror"`
	Quality    string  `json:"quality"`
	Enhance    string  `json:"enhance"` // picture enhancement: "" or a mode of ui/enhance.js
	Smooth     string  `json:"smooth"`  // extra frames: "", "60" or "max"
	Direct     bool    `json:"direct"`  // go past a block by the site's name, see core.Direct
	Source     string  `json:"source"`  // shown on the home page: "" is HDRezka, or "animego"
	AutoNext   bool    `json:"auto_next"`
	Motion     bool    `json:"motion"`
	Volume     float64 `json:"volume"`
	// CLISynced is the newest rezka-cli record already imported, so removed titles don't come back.
	CLISynced int64 `json:"cli_synced"`
}

// Store keeps history and settings as JSON files in dir.
type Store struct {
	mu       sync.Mutex
	dir      string
	settings Settings
	history  []Entry // newest first
}

func openStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Store{dir: dir, settings: Settings{Quality: "auto", Direct: true, AutoNext: true, Motion: true, Volume: 1}, history: []Entry{}}
	if err := readJSON(filepath.Join(dir, "settings.json"), &s.settings); err != nil {
		return nil, err
	}
	if err := readJSON(filepath.Join(dir, "history.json"), &s.history); err != nil {
		return nil, err
	}
	return s, nil
}

// readJSON leaves v alone if the file is missing. A damaged file is set aside, not overwritten.
func readJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if json.Unmarshal(data, v) != nil {
		return os.Rename(path, path+".broken")
	}
	return nil
}

func writeJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".tmp", data, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

// titleID: mirrors differ only in host, so a title is identified by its path.
func titleID(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Path != "" {
		return u.Path
	}
	return raw
}

// Passes are kept apart from the settings, which the interface sees.
func (s *Store) Passes() map[string]string {
	all := map[string]string{}
	if err := readJSON(filepath.Join(s.dir, "passes.json"), &all); err != nil {
		return nil
	}
	return all
}

func (s *Store) SavePasses(all map[string]string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeJSON(filepath.Join(s.dir, "passes.json"), all)
}

func (s *Store) Settings() Settings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

func (s *Store) UpdateSettings(change func(*Settings)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	change(&s.settings)
	return writeJSON(filepath.Join(s.dir, "settings.json"), s.settings)
}

func (s *Store) History() []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Entry{}, s.history...)
}

func (s *Store) find(id string) int {
	for i := range s.history {
		if titleID(s.history[i].URL) == id {
			return i
		}
	}
	return -1
}

// put merges e into the stored title; for every episode the newest record wins.
func (s *Store) put(e Entry) {
	if i := s.find(titleID(e.URL)); i >= 0 {
		old := s.history[i]
		merged := map[[2]int]Progress{}
		for _, list := range [][]Progress{old.Episodes, e.Episodes} {
			for _, p := range list {
				key := [2]int{p.Season, p.Episode}
				if have, ok := merged[key]; !ok || p.UpdatedAt >= have.UpdatedAt {
					if p.Duration == 0 {
						p.Duration = have.Duration
					}
					merged[key] = p
				}
			}
		}
		if old.UpdatedAt > e.UpdatedAt {
			e = old
		}
		if e.Cover == "" {
			e.Cover = old.Cover
		}
		e.Episodes = make([]Progress, 0, len(merged))
		for _, p := range merged {
			e.Episodes = append(e.Episodes, p)
		}
		s.history = append(s.history[:i:i], s.history[i+1:]...)
	}
	sort.Slice(e.Episodes, func(a, b int) bool {
		x, y := e.Episodes[a], e.Episodes[b]
		return x.Season < y.Season || x.Season == y.Season && x.Episode < y.Episode
	})
	s.history = append(s.history, e)
	sort.SliceStable(s.history, func(a, b int) bool { return s.history[a].UpdatedAt > s.history[b].UpdatedAt })
}

func (s *Store) saveHistory() error {
	return writeJSON(filepath.Join(s.dir, "history.json"), s.history)
}

func (s *Store) Put(entries ...Entry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range entries {
		s.put(e)
	}
	return s.saveHistory()
}

func (s *Store) SetCover(raw, cover string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.find(titleID(raw))
	if i < 0 {
		return nil
	}
	s.history[i].Cover = cover
	return s.saveHistory()
}

func (s *Store) Remove(raw string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.find(titleID(raw)); i >= 0 {
		s.history = append(s.history[:i:i], s.history[i+1:]...)
	}
	return s.saveHistory()
}

func (s *Store) Clear() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.history = []Entry{}
	return s.saveHistory()
}

type cliHistory struct {
	Titles map[string]struct {
		Name         string `json:"title_name"`
		URL          string `json:"url"`
		Translations map[string]struct {
			Name     string `json:"name"`
			Episodes map[string]struct {
				Season   int       `json:"season"`
				Episode  int       `json:"episode"`
				TimePos  float64   `json:"time_pos"`
				LastSeen time.Time `json:"last_seen"`
			} `json:"episodes"`
		} `json:"translations"`
	} `json:"titles"`
}

// ImportCLI brings in what was watched in rezka-cli since the last import. The CLI's file is only read.
func (s *Store) ImportCLI(path string) (int, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var cli cliHistory
	if err := json.Unmarshal(data, &cli); err != nil {
		return 0, err
	}
	since, newest := s.Settings().CLISynced, int64(0)
	var entries []Entry
	for _, title := range cli.Titles {
		e := Entry{URL: title.URL, Title: title.Name}
		best := map[[2]int]Progress{}
		for _, voice := range title.Translations {
			for _, ep := range voice.Episodes {
				at := ep.LastSeen.UnixMilli()
				if at <= since {
					continue
				}
				key := [2]int{ep.Season, ep.Episode}
				if at > best[key].UpdatedAt {
					best[key] = Progress{Season: ep.Season, Episode: ep.Episode, Position: int64(ep.TimePos * 1000), UpdatedAt: at}
				}
				if at > e.UpdatedAt {
					e.UpdatedAt, e.Voice, e.Season, e.Episode = at, voice.Name, ep.Season, ep.Episode
				}
			}
		}
		if len(best) == 0 || e.URL == "" {
			continue
		}
		for _, p := range best {
			e.Episodes = append(e.Episodes, p)
		}
		newest = max(newest, e.UpdatedAt)
		entries = append(entries, e)
	}
	if len(entries) == 0 {
		return 0, nil
	}
	if err := s.Put(entries...); err != nil {
		return 0, err
	}
	return len(entries), s.UpdateSettings(func(v *Settings) { v.CLISynced = newest })
}
