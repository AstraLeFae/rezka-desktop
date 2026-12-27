package core

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/PuerkitoBio/goquery"
)

// Anime is the second source, AnimeGO. The site itself has no video, only players of other
// companies. Two are used here: CVH, which lists all voices at once, and AniBoom for what CVH lacks.
type Anime struct {
	Base   string // https://animego.me
	player string // address of the CVH service
	boom   string // https://aniboom.one
	http   *http.Client

	mu    sync.Mutex
	pages map[string]cached
	shows map[string]*show
}

type cached struct {
	body []byte
	till time.Time
}

// show is what the players have for one title.
type show struct {
	voices []string
	items  []clip
	booms  map[string]string // voice to its AniBoom page; episodes are asked for when it is chosen
	season int
	film   bool
	till   time.Time
}

type clip struct {
	Voice   string `json:"voiceStudio"`
	Type    string `json:"voiceType"`
	Season  int    `json:"season"`
	Episode int    `json:"episode"`
	Video   any    `json:"vkId"`
	page    string // on AniBoom
}

const (
	animeHost  = "animego.me"
	animeFresh = 10 * time.Minute
	// How AnimeGO's own pages introduce themselves to CVH.
	cvhPublisher = "747"
	cvhCatalog   = "mali"
)

var (
	animeSection = regexp.MustCompile(`^[a-z0-9]+(?:[/-][a-z0-9]+)*$`)
	animeNumber  = regexp.MustCompile(`-(\d+)$`)
	cvhFrame     = regexp.MustCompile(`/cdn-iframe/([^/?]+)(?:/(?:[^?]*/)?(\d+)/\d+)?(?:\?|$)`) // number[[/voice]/season/episode]
	hlsHeight    = regexp.MustCompile(`RESOLUTION=(\d+)x(\d+)`)
	hlsAudio     = regexp.MustCompile(`#EXT-X-MEDIA:.*TYPE=AUDIO.*URI="([^"]+)"`)
)

func NewAnime(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *Anime {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = dial
	return &Anime{
		Base: "https://" + animeHost, player: "https://plapi.cdnvideohub.com/api/v1/player/sv", boom: "https://aniboom.one",
		http: &http.Client{Transport: transport, Timeout: 20 * time.Second}, pages: map[string]cached{}, shows: map[string]*show{},
	}
}

// Owns tells whether a title's address belongs to this source.
func (a *Anime) Owns(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Hostname() == animeHost || strings.HasPrefix(raw, a.Base+"/"))
}

func (a *Anime) get(link string, keep bool) ([]byte, error) {
	a.mu.Lock()
	if page, ok := a.pages[link]; ok && keep && time.Now().Before(page.till) {
		a.mu.Unlock()
		return page.body, nil
	}
	a.mu.Unlock()
	req, err := http.NewRequest(http.MethodGet, link, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Referer", a.Base+"/")
	if strings.HasPrefix(link, a.player) {
		req.Header.Set("Origin", a.Base) // CVH answers only pages of the sites it serves
	}
	if strings.HasPrefix(link, a.Base+"/player/") {
		req.Header.Set("X-Requested-With", "XMLHttpRequest")
	}
	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status code error: %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err == nil && keep {
		a.mu.Lock()
		for k, page := range a.pages {
			if time.Now().After(page.till) {
				delete(a.pages, k)
			}
		}
		a.pages[link] = cached{body, time.Now().Add(animeFresh)}
		a.mu.Unlock()
	}
	return body, err
}

func (a *Anime) page(link string) (*goquery.Document, error) {
	body, err := a.get(link, true)
	if err != nil {
		return nil, err
	}
	return goquery.NewDocumentFromReader(strings.NewReader(string(body)))
}

func (a *Anime) resolve(raw string) string {
	base, _ := url.Parse(a.Base + "/")
	if u, err := base.Parse(raw); err == nil && raw != "" {
		return u.String()
	}
	return ""
}

func clean(s string) string { return strings.Join(strings.Fields(s), " ") }

func (a *Anime) cards(doc *goquery.Document) []item {
	out := []item{}
	doc.Find(".ani-list__item, .ani-grid__item").Each(func(_ int, s *goquery.Selection) {
		link := s.Find("a.image__picture").First()
		href, title := link.AttrOr("href", ""), link.Find("img").AttrOr("alt", "")
		if !animeNumber.MatchString(href) || title == "" {
			return
		}
		x := item{Title: clean(title), URL: a.resolve(href), Cover: a.resolve(link.Find("img").AttrOr("src", ""))}
		var about []string
		s.Find("a[href*='/anime/type/'], a[href*='/anime/season/'], a[href*='/anime/genre/']").Each(func(_ int, g *goquery.Selection) {
			if strings.Contains(g.AttrOr("href", ""), "/type/") {
				x.Info = clean(g.Text())
			} else if len(about) < 3 {
				about = append(about, clean(g.Text()))
			}
		})
		x.Subtitle = strings.Join(about, ", ")
		if x.Subtitle == "" { // search results have only the original name
			x.Subtitle = clean(s.Find(".fw-lighter.text-line-clamp").First().Text())
		}
		out = append(out, x)
	})
	return out
}

// Browse returns titles of a section, such as "status/ongoing" or "genre/drama".
func (a *Anime) Browse(section string, limit int) (result string, err error) {
	defer guard(&err)
	if !animeSection.MatchString(section) {
		return "", errors.New("нет такого раздела")
	}
	out, seen := []item{}, map[string]bool{}
	for n := 1; len(out) < limit; n++ {
		link := a.Base + "/anime/" + section
		if n > 1 {
			link += "/" + strconv.Itoa(n)
		}
		doc, err := a.page(link)
		if err != nil {
			if n > 1 { // past the last page
				break
			}
			return "", err
		}
		fresh := 0
		for _, x := range a.cards(doc) {
			if !seen[x.URL] {
				seen[x.URL] = true
				fresh++
				out = append(out, x)
			}
		}
		if fresh == 0 {
			break
		}
	}
	return encode(out[:min(limit, len(out))])
}

func (a *Anime) Search(query string, limit int) (result string, err error) {
	defer guard(&err)
	doc, err := a.page(a.Base + "/search/anime?q=" + url.QueryEscape(query))
	if err != nil {
		return "", err
	}
	out := a.cards(doc)
	return encode(out[:min(limit, len(out))])
}

// Details describes a title; brief leaves the voices out and saves two requests.
func (a *Anime) Details(titleURL string, brief bool) (result string, err error) {
	defer guard(&err)
	doc, err := a.page(titleURL)
	if err != nil {
		return "", err
	}
	var data struct {
		Name          string
		AlternateName any
		Image         string
		Description   string
		Genre         []string
		DatePublished string
		Director      []struct{ Name string }
		Rating        struct{ RatingValue float64 } `json:"aggregateRating"`
	}
	doc.Find(`script[type="application/ld+json"]`).EachWithBreak(func(_ int, s *goquery.Selection) bool {
		json.Unmarshal([]byte(s.Text()), &data)
		return data.Name == ""
	})
	if data.Name == "" {
		data.Name = clean(doc.Find("h1").First().Text())
	}
	if data.Name == "" {
		return "", errors.New("не удалось разобрать страницу AnimeGO")
	}
	d := details{URL: titleURL, Title: data.Name, Cover: data.Image, Description: strings.TrimSpace(data.Description), Genres: data.Genre,
		Countries: []string{}, Voices: []voice{}, Cast: []string{}, Directors: []string{}, Site: "AnimeGO", Rating: data.Rating.RatingValue}
	d.OriginalTitle, _ = data.AlternateName.(string)
	if d.Genres == nil {
		d.Genres = []string{}
	}
	if len(data.DatePublished) >= 4 {
		d.Year = data.DatePublished[:4]
	}
	for _, p := range data.Director {
		d.Directors = append(d.Directors, p.Name)
	}
	d.Age = clean(doc.Find(".entity-field__classification").First().Text())
	facts := fields(doc)
	d.Duration, d.Released = facts["Длительность"], facts["Выпуск"]
	if brief {
		return encode(d)
	}
	s, err := a.show(titleURL)
	if err != nil {
		return "", err
	}
	for i, name := range s.voices {
		d.Voices = append(d.Voices, voice{Index: i, Name: name, Default: i == 0})
	}
	if len(s.voices) == 0 {
		d.Note = "Для этого аниме на сайте есть только плееры, которые приложение пока не умеет открывать, или серии ещё не вышли."
	}
	return encode(d)
}

// fields reads the two-column table of a title page.
func fields(doc *goquery.Document) map[string]string {
	out := map[string]string{}
	cells := doc.Find(".entity-field").First().Children()
	for i := 0; i+1 < cells.Length(); i += 2 {
		out[clean(cells.Eq(i).Text())] = clean(cells.Eq(i + 1).Text())
	}
	return out
}

func (a *Anime) Related(titleURL string) (result string, err error) {
	defer guard(&err)
	doc, err := a.page(titleURL)
	if err != nil {
		return "", err
	}
	out := related{Parts: []item{}, Similar: []item{}}
	doc.Find(".seasons-item").Each(func(_ int, s *goquery.Selection) {
		link := s.Find("a.seasons__link").First()
		out.Parts = append(out.Parts, item{Title: clean(link.Text()), URL: a.resolve(link.AttrOr("href", "")),
			Cover: a.resolve(s.Find("img").AttrOr("src", "")), Subtitle: clean(s.Find(".seasons__info").Text())})
	})
	return encode(out)
}

// show asks the title's player for the CVH number and CVH for its episodes.
func (a *Anime) show(titleURL string) (*show, error) {
	u, err := url.Parse(titleURL)
	if err != nil {
		return nil, err
	}
	m := animeNumber.FindStringSubmatch(u.Path)
	if m == nil {
		return nil, errors.New("неизвестный адрес тайтла")
	}
	a.mu.Lock()
	s := a.shows[m[1]]
	a.mu.Unlock()
	if s != nil && time.Now().Before(s.till) {
		return s, nil
	}
	s = &show{till: time.Now().Add(animeFresh), booms: map[string]string{}}
	body, err := a.get(a.Base+"/player/"+m[1], false)
	if err != nil {
		return nil, err
	}
	var answer struct{ Data struct{ Content string } }
	if err := json.Unmarshal(body, &answer); err != nil {
		return nil, errors.New("не удалось разобрать плеер AnimeGO")
	}
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(answer.Data.Content))
	if err != nil {
		return nil, err
	}
	var frame []string
	var known []string // the voices AnimeGO itself offers, in its order
	doc.Find("[data-player]").Each(func(_ int, b *goquery.Selection) {
		link, name := a.resolve(b.AttrOr("data-player", "")), clean(b.AttrOr("data-translation-title", ""))
		if m := cvhFrame.FindStringSubmatch(link); m != nil {
			frame = m
		} else if !strings.HasPrefix(link, a.boom+"/embed/") {
			return
		} else {
			if name == "" {
				name = "Без названия"
			}
			s.booms[name] = link
		}
		known = append(known, name)
	})
	if frame != nil {
		body, err := a.get(a.player+"/playlist?pub="+cvhPublisher+"&aggr="+cvhCatalog+"&id="+url.QueryEscape(frame[1]), false)
		var list struct{ Items []clip }
		if err == nil && len(body) > 0 && json.Unmarshal(body, &list) != nil {
			err = errors.New("не удалось разобрать список серий")
		}
		if err != nil && len(s.booms) == 0 {
			return nil, err
		}
		s.season, _ = strconv.Atoi(frame[2])
		s.add(list.Items, s.season)
	}
	for _, name := range known {
		if s.booms[name] != "" && !slices.Contains(s.voices, name) {
			s.voices = append(s.voices, name)
		}
	}
	s.sort(known)
	if page, err := a.page(titleURL); err == nil {
		s.film = fields(page)["Тип"] == "Фильм"
	}
	a.mu.Lock()
	a.shows[m[1]] = s
	a.mu.Unlock()
	return s, nil
}

// add keeps the season the page is about: CVH may list the whole franchise.
func (s *show) add(items []clip, season int) {
	mine := slices.ContainsFunc(items, func(c clip) bool { return c.Season == season })
	for _, c := range items {
		if mine && c.Season != season {
			continue
		}
		if c.Voice = clean(c.Voice); c.Voice == "" {
			c.Voice = "Без названия"
		}
		if strings.Contains(strings.ToLower(c.Type), "суб") && !strings.Contains(strings.ToLower(c.Voice), "суб") {
			c.Voice += " (субтитры)"
		}
		if !slices.Contains(s.voices, c.Voice) {
			s.voices = append(s.voices, c.Voice)
		}
		s.items = append(s.items, c)
	}
}

// sort puts the voices AnimeGO shows first and subtitles last.
func (s *show) sort(known []string) {
	rank := func(name string) int {
		if i := slices.Index(known, name); i >= 0 {
			return i
		}
		if strings.HasSuffix(name, "(субтитры)") {
			return len(known) + 1
		}
		return len(known)
	}
	slices.SortStableFunc(s.voices, func(a, b string) int { return rank(a) - rank(b) })
}

func (a *Anime) voice(titleURL string, index int) (*show, []clip, error) {
	s, err := a.show(titleURL)
	if err != nil {
		return nil, nil, err
	}
	if index < 0 || index >= len(s.voices) {
		return nil, nil, errors.New("озвучка не найдена")
	}
	var out []clip
	a.mu.Lock()
	items := s.items
	a.mu.Unlock()
	for _, c := range items {
		if c.Voice == s.voices[index] {
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		out, err = a.boomEpisodes(s.booms[s.voices[index]], s.season)
		if err != nil {
			return nil, nil, err
		}
		for i := range out {
			out[i].Voice = s.voices[index]
		}
		a.mu.Lock()
		if !slices.ContainsFunc(s.items, func(c clip) bool { return c.Voice == s.voices[index] }) {
			s.items = append(slices.Clone(s.items), out...)
		}
		a.mu.Unlock()
	}
	return s, out, nil
}

type boomPage struct {
	SourceEndpoint string
	EpisodePicker  *struct{ Endpoint string }
}

// boomRead opens a page of the AniBoom player; its settings hold the signed addresses it asks next.
func (a *Anime) boomRead(page string) (p boomPage, err error) {
	body, err := a.get(page, false)
	if err != nil {
		return p, err
	}
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(string(body)))
	if err != nil {
		return p, err
	}
	if json.Unmarshal([]byte(doc.Find("[data-parameters]").AttrOr("data-parameters", "")), &p) != nil || p.SourceEndpoint == "" {
		return p, errors.New("не удалось разобрать плеер AniBoom")
	}
	return p, nil
}

func (a *Anime) boomAsk(page, endpoint, body string, out any) error {
	base, err := url.Parse(page)
	if err != nil {
		return err
	}
	link, err := base.Parse(endpoint)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, link.String(), strings.NewReader(body))
	if err != nil {
		return err
	}
	for k, v := range map[string]string{"User-Agent": userAgent, "Referer": page, "Origin": a.boom, "Content-Type": "application/json", "Accept": "application/json"} {
		req.Header.Set(k, v)
	}
	res, err := a.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("status code error: %d", res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(out)
}

// boomEpisodes lists a voice of AniBoom. A film has no list and becomes one clip without a number.
func (a *Anime) boomEpisodes(page string, seasonNumber int) ([]clip, error) {
	p, err := a.boomRead(page)
	if err != nil {
		return nil, err
	}
	if p.EpisodePicker == nil {
		return []clip{{page: page}}, nil
	}
	u, err := url.Parse(page)
	if err != nil {
		return nil, err
	}
	var out []clip
	for n, pages := 1, 1; n <= min(pages, 50); n++ { // 30 episodes at a time
		var list struct {
			Pages int
			Items []struct{ Episode int }
		}
		if err := a.boomAsk(page, p.EpisodePicker.Endpoint, fmt.Sprintf(`{"page":%d}`, n), &list); err != nil {
			if n == 1 {
				return nil, err
			}
			break // the episodes already found are still good
		}
		pages = list.Pages
		for _, x := range list.Items {
			q := u.Query()
			q.Set("episode", strconv.Itoa(x.Episode))
			u.RawQuery = q.Encode()
			out = append(out, clip{Season: seasonNumber, Episode: x.Episode, page: u.String()})
		}
	}
	if len(out) == 0 {
		return nil, errors.New("в этой озвучке пока нет серий")
	}
	return out, nil
}

func (a *Anime) boomStream(page string) (string, error) {
	p, err := a.boomRead(page)
	if err != nil {
		return "", err
	}
	var source struct{ HLS, FallbackHLS *struct{ Src string } }
	if err := a.boomAsk(page, p.SourceEndpoint, "{}", &source); err != nil {
		return "", err
	}
	if source.HLS == nil {
		source.HLS = source.FallbackHLS
	}
	if source.HLS == nil || source.HLS.Src == "" {
		return "", errors.New("видеосервер не вернул ссылку на эту серию")
	}
	list, err := a.get(source.HLS.Src, false)
	if err != nil {
		return "", err
	}
	audio := ""
	if m := hlsAudio.FindSubmatch(list); m != nil {
		if base, err := url.Parse(source.HLS.Src); err == nil {
			if u, err := base.Parse(string(m[1])); err == nil {
				audio = u.String()
			}
		}
	}
	found := map[int]*quality{}
	for height, link := range variants(string(list), source.HLS.Src) {
		found[height] = &quality{Name: strconv.Itoa(height) + "p", HLS: link, Audio: audio}
	}
	return playable(found)
}

func (a *Anime) Episodes(titleURL string, voiceIndex int) (result string, err error) {
	defer guard(&err)
	s, clips, err := a.voice(titleURL, voiceIndex)
	if err != nil {
		return "", err
	}
	out := []season{}
	if s.film && len(clips) == 1 || !slices.ContainsFunc(clips, func(c clip) bool { return c.Episode > 0 }) {
		return encode(out)
	}
	for _, c := range clips {
		n := max(c.Season, 1) // season 0 means a film
		i := slices.IndexFunc(out, func(x season) bool { return x.Number == n })
		if i < 0 {
			i = len(out)
			out = append(out, season{Number: n})
		}
		if !slices.Contains(out[i].Episodes, c.Episode) {
			out[i].Episodes = append(out[i].Episodes, c.Episode)
		}
	}
	for _, x := range out {
		slices.Sort(x.Episodes)
	}
	slices.SortFunc(out, func(a, b season) int { return a.Number - b.Number })
	return encode(out)
}

func (a *Anime) Stream(titleURL string, voiceIndex, seasonNumber, episodeNumber int) (result string, err error) {
	defer guard(&err)
	_, clips, err := a.voice(titleURL, voiceIndex)
	if err != nil {
		return "", err
	}
	i := slices.IndexFunc(clips, func(c clip) bool {
		return seasonNumber == 0 || max(c.Season, 1) == seasonNumber && c.Episode == episodeNumber
	})
	if i < 0 {
		return "", errors.New("этой серии в выбранной озвучке нет")
	}
	if clips[i].page != "" {
		return a.boomStream(clips[i].page)
	}
	id := fmt.Sprint(clips[i].Video)
	if f, ok := clips[i].Video.(float64); ok {
		id = strconv.FormatInt(int64(f), 10)
	}
	body, err := a.get(a.player+"/video/"+url.PathEscape(id), false)
	if err != nil {
		return "", err
	}
	var video struct{ Sources map[string]any }
	if err := json.Unmarshal(body, &video); err != nil {
		return "", errors.New("не удалось разобрать ответ видеосервера")
	}
	source := func(name string) string { s, _ := video.Sources[name].(string); return s }
	found := map[int]*quality{}
	at := func(height int) *quality {
		if found[height] == nil {
			found[height] = &quality{Name: strconv.Itoa(height) + "p"}
		}
		return found[height]
	}
	for name, height := range map[string]int{"mpeg4kUrl": 2160, "mpeg2kUrl": 1440, "mpegQhdUrl": 1440, "mpegFullHdUrl": 1080, "mpegHighUrl": 720, "mpegMediumUrl": 480, "mpegLowUrl": 360} {
		if link := source(name); link != "" {
			at(height).MP4 = link
		}
	}
	if master := source("hlsUrl"); master != "" {
		if list, err := a.get(master, false); err == nil {
			for height, link := range variants(string(list), master) {
				if height >= 360 {
					at(height).HLS = link
				}
			}
		} else if len(found) == 0 {
			return "", err
		}
	}
	return playable(found)
}

// playable puts the found qualities in order, best first.
func playable(found map[int]*quality) (string, error) {
	out := playback{Qualities: []quality{}, Subtitles: []subtitle{}}
	for _, q := range found {
		out.Qualities = append(out.Qualities, *q)
	}
	if len(out.Qualities) == 0 {
		return "", errors.New("видеосервер не вернул ссылку на эту серию")
	}
	slices.SortFunc(out.Qualities, func(a, b quality) int { return height(b.Name) - height(a.Name) })
	for i, q := range out.Qualities { // the names the rest of the app uses
		out.Qualities[i].Name = strings.NewReplacer("1440p", "2K", "2160p", "4K").Replace(q.Name)
	}
	return encode(out)
}

func height(name string) int {
	n, _ := strconv.Atoi(strings.TrimSuffix(name, "p"))
	return n
}

// standard names a picture as people know it: a 1920x804 film is 1080p too.
func standard(wide, high int) int {
	for _, h := range []int{360, 480, 720, 1080, 1440, 2160} {
		if full := h * 16 / 9; high <= h && wide >= full-16 && wide <= full+16 {
			return h
		}
	}
	return high
}

// variants maps picture heights to playlists of a master playlist.
func variants(list, address string) map[int]string {
	base, err := url.Parse(address)
	if err != nil {
		return nil
	}
	out, next := map[int]string{}, 0
	lines := bufio.NewScanner(strings.NewReader(list))
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		line := strings.TrimSpace(lines.Text())
		if m := hlsHeight.FindStringSubmatch(line); m != nil {
			wide, _ := strconv.Atoi(m[1])
			next, _ = strconv.Atoi(m[2])
			next = standard(wide, next)
		} else if line != "" && line[0] != '#' && next > 0 {
			if u, err := base.Parse(line); err == nil {
				out[next] = u.String()
			}
			next = 0
		}
	}
	return out
}
