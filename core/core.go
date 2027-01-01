// Package core is the site client shared with the Android app (rezka-gui).
// Structured results travel as JSON.
package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/PuerkitoBio/goquery"
	hdrezka "github.com/n0madic/go-hdrezka"
)

const (
	userAgent      = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" // same as go-hdrezka
	probeTimeout   = 12 * time.Second                                                                                                  // per mirror: blocked mirrors usually just hang
	requestTimeout = 30 * time.Second
	nextMirror     = 2500 * time.Millisecond // a silent mirror does not hold up the next one
)

// Client is safe for concurrent use after Connect.
type Client struct {
	mu     sync.RWMutex
	site   *hdrezka.HDRezka
	videos map[string]*hdrezka.Video
	direct *Direct
	door   string   // entrance of direct for the site library
	passes sync.Map // host → cookies of the browser check it has already accepted
}

func NewClient() *Client {
	d := newDirect()
	return &Client{videos: map[string]*hdrezka.Video{}, direct: d, door: d.entrance()}
}

// Direct opens connections the way this client does.
func (c *Client) Direct() *Direct { return c.direct }

type item struct {
	Title    string `json:"title"`
	URL      string `json:"url"`
	Cover    string `json:"cover"`
	Subtitle string `json:"subtitle"`
	Info     string `json:"info"`
}

type voice struct {
	Index   int    `json:"index"`
	Name    string `json:"name"`
	Premium bool   `json:"premium"`
	Default bool   `json:"default"`
}

type details struct {
	URL           string   `json:"url"`
	Title         string   `json:"title"`
	OriginalTitle string   `json:"original_title"`
	Cover         string   `json:"cover"`
	Description   string   `json:"description"`
	Year          string   `json:"year"`
	Duration      string   `json:"duration"`
	Age           string   `json:"age"`
	Genres        []string `json:"genres"`
	Countries     []string `json:"countries"`
	IMDb          float64  `json:"imdb"`
	Kinopoisk     float64  `json:"kinopoisk"`
	Voices        []voice  `json:"voices"`
	Cast          []string `json:"cast"`
	Directors     []string `json:"directors"`
	Tagline       string   `json:"tagline"`
	Released      string   `json:"released"`
	Site          string   `json:"site"`   // set by the sources other than HDRezka
	Rating        float64  `json:"rating"` // on that site
	Note          string   `json:"note"`   // why there is nothing to play
}

type season struct {
	Number   int   `json:"number"`
	Episodes []int `json:"episodes"`
}

type quality struct {
	Name string `json:"name"`
	HLS  string `json:"hls"`
	MP4  string `json:"mp4"`
	// Audio is a playlist of its own when HLS has only the picture.
	Audio string `json:"audio,omitempty"`
}

type subtitle struct {
	Name string `json:"name"`
	Lang string `json:"lang"`
	URL  string `json:"url"`
}

type playback struct {
	Qualities []quality  `json:"qualities"` // best first
	Subtitles []subtitle `json:"subtitles"`
}

// guard turns a parser panic into an error: an unrecovered Go panic would kill the whole app.
func guard(err *error) {
	if r := recover(); r != nil {
		*err = fmt.Errorf("не удалось разобрать ответ сайта: %v", r)
	}
}

func encode(v any) (string, error) {
	data, err := json.Marshal(v)
	return string(data), err
}

// Connect probes newline-separated HTTPS mirrors and returns the active base URL. The first ones are
// preferred: each next one joins only when those before it have failed or stay silent.
func (c *Client) Connect(mirrors string) (base string, err error) {
	defer guard(&err)
	var list []string
	for _, raw := range strings.Fields(mirrors) {
		u, parseErr := url.Parse(raw)
		if parseErr != nil || u.Scheme != "https" || u.Host == "" {
			return "", fmt.Errorf("адрес зеркала должен начинаться с https://: %s", raw)
		}
		list = append(list, raw)
	}
	if len(list) == 0 {
		return "", errors.New("не задано ни одного зеркала")
	}
	site, err := firstOf(list, nextMirror, c.probe)
	if err != nil {
		return "", err
	}
	site.Client.Timeout = requestTimeout
	c.mu.Lock()
	defer c.mu.Unlock()
	c.site = site
	c.videos = map[string]*hdrezka.Video{}
	return site.URL.String(), nil
}

// Passes are the browser checks passed so far, by host, for RestorePasses in the next run: like a
// browser, the client should not have to go through the check at every start.
func (c *Client) Passes() map[string]string {
	all := map[string]string{}
	c.passes.Range(func(host, pass any) bool {
		all[host.(string)] = pass.(string)
		return true
	})
	return all
}

func (c *Client) RestorePasses(all map[string]string) {
	for host, pass := range all {
		c.passes.Store(host, pass)
	}
}

func (c *Client) probe(mirror string) (*hdrezka.HDRezka, error) {
	u, err := url.Parse(mirror)
	if err != nil {
		return nil, err
	}
	old, _ := c.passes.Load(u.Host)
	pass, _ := old.(string)
	site, err := c.open(mirror, pass)
	if err != nil && pass != "" && strings.Contains(err.Error(), "anti-bot") { // no longer accepted
		c.passes.Delete(u.Host)
		site, err = c.open(mirror, "")
	}
	if err != nil {
		return nil, err
	}
	var keep []string
	for _, cookie := range strings.Split(site.ExportCookies(), ";") {
		if name, _, _ := strings.Cut(cookie, "="); strings.Contains(name, "anubis") {
			keep = append(keep, cookie)
		}
	}
	if len(keep) > 0 {
		c.passes.Store(u.Host, strings.Join(keep, ";"))
	}
	return site, nil
}

func (c *Client) open(mirror, pass string) (site *hdrezka.HDRezka, err error) {
	defer guard(&err)
	site = hdrezka.New().WithAntiBotSolver(true).WithMirrors(mirror).WithCookies(pass)
	if c.door != "" && c.direct.on.Load() {
		site.WithProxy(c.door)
	}
	site.Client.Timeout = probeTimeout
	if err := site.Init(); err != nil {
		return nil, err
	}
	if t, ok := site.Client.Transport.(*http.Transport); ok { // the home page asks for six lists at once
		t = t.Clone()
		t.MaxIdleConnsPerHost = 8
		site.Client.Transport = t
	}
	return site, nil
}

// firstOf tries the addresses in order, each next one after a failure or a pause, and returns the first
// success; when there is none, the error of the first address.
func firstOf[T any](list []string, pause time.Duration, try func(string) (T, error)) (none T, err error) {
	type answer struct {
		i   int
		v   T
		err error
	}
	answers := make(chan answer, len(list))
	next, left := 0, 0
	start := func() {
		if next < len(list) {
			i := next
			next, left = next+1, left+1
			go func() {
				v, err := try(list[i])
				answers <- answer{i, v, err}
			}()
		}
	}
	start()
	wait := time.NewTicker(pause)
	defer wait.Stop()
	for {
		select {
		case <-wait.C:
			start()
		case a := <-answers:
			left--
			if a.err == nil {
				return a.v, nil
			}
			if a.i == 0 {
				err = a.err
			}
			wait.Reset(pause)
			start()
			if left == 0 {
				return none, err
			}
		}
	}
}

func (c *Client) active() (*hdrezka.HDRezka, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.site == nil {
		return nil, errors.New("нет соединения с сайтом")
	}
	return c.site, nil
}

func resolve(site *hdrezka.HDRezka, raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return site.URL.ResolveReference(u).String()
}

func toItems(site *hdrezka.HDRezka, covers []*hdrezka.CoverItem) []item {
	items := make([]item, 0, len(covers))
	for _, cover := range covers {
		if cover.URL == "" || cover.Title == "" {
			continue
		}
		items = append(items, item{
			Title:    strings.TrimSpace(cover.Title),
			URL:      resolve(site, cover.URL),
			Cover:    resolve(site, cover.Cover),
			Subtitle: strings.TrimSpace(cover.Description),
			Info:     strings.TrimSpace(cover.Info),
		})
	}
	return items
}

// Browse returns a JSON array of titles. genre may be empty; filter is last, popular or watching.
func (c *Client) Browse(genre, filter string, limit int) (result string, err error) {
	defer guard(&err)
	site, err := c.active()
	if err != nil {
		return "", err
	}
	covers, err := site.GetCovers(hdrezka.CoverOption{
		Type:   hdrezka.CoverAll,
		Genre:  hdrezka.Genre(genre),
		Filter: hdrezka.Filter(filter),
	}, limit)
	if err != nil {
		return "", err
	}
	return encode(toItems(site, covers))
}

// Search returns a JSON array of titles.
func (c *Client) Search(query string, limit int) (result string, err error) {
	defer guard(&err)
	site, err := c.active()
	if err != nil {
		return "", err
	}
	covers, err := site.Search(query, limit)
	if err != nil {
		return "", err
	}
	return encode(toItems(site, covers))
}

func (c *Client) video(titleURL string) (*hdrezka.HDRezka, *hdrezka.Video, error) {
	c.mu.RLock()
	site, cached := c.site, c.videos[titleURL]
	c.mu.RUnlock()
	if site == nil {
		return nil, nil, errors.New("нет соединения с сайтом")
	}
	if cached != nil {
		return site, cached, nil
	}
	// GetVideo takes the genre from the first path segment and expects an absolute URL.
	u, err := url.Parse(titleURL)
	if err != nil || u.Host == "" || strings.Trim(u.Path, "/") == "" {
		return nil, nil, errors.New("неверная ссылка на тайтл")
	}
	video, err := site.GetVideo(titleURL)
	if err != nil {
		return nil, nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.site == site {
		if len(c.videos) >= 32 {
			c.videos = map[string]*hdrezka.Video{}
		}
		c.videos[titleURL] = video
	}
	return site, video, nil
}

func voiceName(t *hdrezka.Translation) string {
	if name := strings.TrimSpace(t.Name); name != "" {
		return name
	}
	return "По умолчанию"
}

func names(people []hdrezka.Person) []string {
	out := []string{}
	for _, p := range people {
		if name := strings.TrimSpace(p.Name); name != "" && !slices.Contains(out, name) {
			out = append(out, name)
		}
	}
	return out
}

type related struct {
	Parts   []item `json:"parts"`   // other parts of the franchise
	Similar []item `json:"similar"` // "watch also" on the title page
}

// Related returns the titles the site links from a title page; go-hdrezka doesn't parse them.
func (c *Client) Related(titleURL string) (result string, err error) {
	defer guard(&err)
	site, err := c.active()
	if err != nil {
		return "", err
	}
	req, err := http.NewRequest(http.MethodGet, titleURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", userAgent)
	res, err := site.Client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("status code error: %d", res.StatusCode)
	}
	doc, err := goquery.NewDocumentFromReader(res.Body)
	if err != nil {
		return "", err
	}
	out := related{Parts: []item{}, Similar: []item{}}
	doc.Find(".b-post__partcontent_item").Each(func(_ int, s *goquery.Selection) {
		link := s.Find(".title a")
		if href := link.AttrOr("href", ""); href != "" {
			out.Parts = append(out.Parts, item{Title: strings.TrimSpace(link.Text()), URL: resolve(site, href), Subtitle: strings.TrimSpace(s.Find(".year").Text())})
		}
	})
	doc.Find(".b-sidelist .b-content__inline_item").Each(func(_ int, s *goquery.Selection) {
		link := s.Find(".b-content__inline_item-link > a")
		if href := link.AttrOr("href", ""); href != "" {
			out.Similar = append(out.Similar, item{
				Title: strings.TrimSpace(link.Text()), URL: resolve(site, href),
				Cover:    resolve(site, s.Find(".b-content__inline_item-cover img").AttrOr("src", "")),
				Subtitle: strings.TrimSpace(s.Find(".b-content__inline_item-link > div").Text()),
				Info:     strings.TrimSpace(s.Find("span.info").Text()),
			})
		}
	})
	return encode(out)
}

// Details returns the JSON description of a title together with its voice-overs.
func (c *Client) Details(titleURL string) (result string, err error) {
	defer guard(&err)
	site, video, err := c.video(titleURL)
	if err != nil {
		return "", err
	}
	voices := make([]voice, 0, len(video.Translation))
	for i, t := range video.Translation {
		voices = append(voices, voice{Index: i, Name: voiceName(t), Premium: t.IsPremium, Default: t.IsDefault})
	}
	return encode(details{
		URL:           titleURL,
		Title:         strings.TrimSpace(video.Title),
		OriginalTitle: strings.TrimSpace(video.TitleOriginal),
		Cover:         resolve(site, video.Cover),
		Description:   video.Description,
		Year:          video.Year,
		Duration:      strings.TrimSpace(video.Duration),
		Age:           strings.TrimSpace(video.Age),
		Genres:        append([]string{}, video.Categories...),
		Countries:     append([]string{}, video.Country...),
		IMDb:          video.RatingIMDB.Score,
		Kinopoisk:     video.RatingKinopoisk.Score,
		Voices:        voices,
		Cast:          names(video.Cast),
		Directors:     names(video.Director),
		Tagline:       strings.TrimSpace(video.Tagline),
		Released:      strings.TrimSpace(video.ReleaseDate),
	})
}

func (c *Client) translation(titleURL string, index int) (*hdrezka.HDRezka, *hdrezka.Video, *hdrezka.Translation, error) {
	site, video, err := c.video(titleURL)
	if err != nil {
		return nil, nil, nil, err
	}
	if index < 0 || index >= len(video.Translation) {
		return nil, nil, nil, errors.New("озвучка не найдена")
	}
	return site, video, video.Translation[index], nil
}

// Episodes returns a JSON array of seasons; it is empty for films.
func (c *Client) Episodes(titleURL string, voiceIndex int) (result string, err error) {
	defer guard(&err)
	_, video, t, err := c.translation(titleURL, voiceIndex)
	if err != nil {
		return "", err
	}
	seasons := []season{}
	if video.Type == hdrezka.Films {
		return encode(seasons)
	}
	episodes, err := t.GetEpisodes()
	if err != nil || len(episodes) == 0 {
		// Cartoons, anime and shows can be single videos: get_episodes rejects
		// them although get_movie works (same rule as the desktop client).
		if video.Type != hdrezka.Series {
			if stream, streamErr := t.GetStream(); streamErr == nil && stream.URL != "" {
				return encode(seasons)
			}
		}
		if err == nil {
			err = errors.New("для этой озвучки серии не найдены")
		}
		return "", err
	}
	for _, number := range episodes.ListSeasons() {
		seasons = append(seasons, season{Number: number, Episodes: episodes.ListEpisodes(number)})
	}
	return encode(seasons)
}

// Stream returns JSON with playable qualities and subtitles. Season 0 means a film.
func (c *Client) Stream(titleURL string, voiceIndex, seasonNumber, episodeNumber int) (result string, err error) {
	defer guard(&err)
	site, _, t, err := c.translation(titleURL, voiceIndex)
	if err != nil {
		return "", err
	}
	var stream *hdrezka.Stream
	if seasonNumber > 0 {
		stream, err = t.GetStream(seasonNumber, episodeNumber)
	} else {
		stream, err = t.GetStream()
	}
	if err != nil {
		return "", err
	}
	out := playback{Qualities: []quality{}, Subtitles: []subtitle{}}
	for _, name := range stream.Qualities() {
		format := stream.Formats[name]
		// Premium qualities play only a short teaser for ordinary accounts.
		if format.IsPremium || (format.HLS == "" && format.MP4 == "") {
			continue
		}
		out.Qualities = append(out.Qualities, quality{Name: name, HLS: format.HLS, MP4: format.MP4})
	}
	if len(out.Qualities) == 0 {
		return "", errors.New("сайт не вернул доступный поток")
	}
	for name, link := range stream.Subtitles {
		if link == "" {
			continue
		}
		lang, _ := hdrezka.SubtitleLanguageCode(name)
		out.Subtitles = append(out.Subtitles, subtitle{Name: name, Lang: lang, URL: resolve(site, link)})
	}
	slices.SortFunc(out.Subtitles, func(a, b subtitle) int { return strings.Compare(a.Name, b.Name) })
	return encode(out)
}
