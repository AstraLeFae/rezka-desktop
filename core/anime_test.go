package core

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const animeCard = `<div class="ani-list__item"><a class="d-block image__picture" href="/anime/kit-7"><img src="/kit.jpg" alt="Бумажный  кит"></a>
<a href="/anime/type/tv">Сериал</a><a href="/anime/season/2025">2025</a><a href="/anime/genre/drama">Драма</a></div>`

func animeSite(t *testing.T) *Anime {
	mux := http.NewServeMux()
	send := func(path, body string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, body) })
	}
	send("/anime/genre/drama", `<a class="image__picture" href="/anime/random"></a>`+animeCard)
	send("/search/anime", animeCard)
	page := func(kind string) string {
		return `<h1>Кит</h1><script type="application/ld+json">{"name":"Бумажный кит","alternateName":"Kit","image":"https://x/kit","datePublished":"2025-04-01","genre":["Драма"],"director":[{"name":"А. Б."}],"aggregateRating":{"ratingValue":8.5}}</script>
<div class="entity-field"><div>Тип</div><div>` + kind + `</div><div>Длительность</div><div> 24 мин. </div></div>
<div class="seasons-item"><a class="seasons__link" href="/anime/kit-6">Кит 1</a><div class="seasons__info">Сериал / 2024</div></div>`
	}
	send("/anime/kit-7", page("Сериал"))
	send("/anime/film-8", page("Фильм"))
	send("/anime/other-9", page("Сериал"))
	frame := func(id string) string {
		out, _ := json.Marshal(map[string]any{"data": map[string]string{"content": `<button data-player="//kodikplayer.com/x"></button><button data-player="//animego.me/cdn-iframe/` + id + `/2/1?dubbing=A"></button>`}})
		return string(out)
	}
	send("/player/7", frame("70"))
	send("/player/8", strings.Replace(frame("80"), "/2/1?dubbing=A", "/Dream Cast/1/1", 1)) // older titles
	send("/player/9", frame("90"))
	mux.HandleFunc("/cvh/playlist", func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("id") {
		case "70":
			io.WriteString(w, `{"items":[{"voiceStudio":"A","season":1,"episode":1,"vkId":"old"},{"voiceStudio":"A","season":2,"episode":2,"vkId":"a2"},{"voiceStudio":"A","season":2,"episode":1,"vkId":1234567890123},{"voiceStudio":"B","voiceType":"Субтитры","season":2,"episode":1,"vkId":"b1"}]}`)
		case "80":
			io.WriteString(w, `{"items":[{"voiceStudio":"A","season":0,"episode":0,"vkId":"a2"}]}`)
		default:
			io.WriteString(w, `{"items":[]}`)
		}
	})
	send("/cvh/video/a2", `{"sources":{"mpegHighUrl":"https://v/720.mp4","mpegTinyUrl":"https://v/144.mp4","hlsUrl":""}}`)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	send("/cvh/video/1234567890123", `{"sources":{"mpegFullHdUrl":"https://v/1080.mp4","hlsUrl":"`+server.URL+`/m/index.m3u8"}}`)
	send("/m/index.m3u8", "#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=256x144\r\nlow\r\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,FRAME-RATE=24\r\nhigh?x=1\r\n#EXT-X-STREAM-INF:RESOLUTION=852x480\r\n/mid\r\n")
	a := NewAnime(nil)
	a.Base, a.player = server.URL, server.URL+"/cvh"
	return a
}

func TestAnimeListsAndDetails(t *testing.T) {
	a := animeSite(t)
	for _, call := range []func() (string, error){func() (string, error) { return a.Browse("genre/drama", 40) }, func() (string, error) { return a.Search("кит", 40) }} {
		got, err := call()
		if want := `[{"title":"Бумажный кит","url":"` + a.Base + `/anime/kit-7","cover":"` + a.Base + `/kit.jpg","subtitle":"2025, Драма","info":"Сериал"}]`; err != nil || got != want {
			t.Errorf("%v\n%s", err, got)
		}
	}
	for _, bad := range []string{"", "../login", "genre/x?y", "//evil"} {
		if _, err := a.Browse(bad, 5); err == nil {
			t.Errorf("section %q accepted", bad)
		}
	}
	got, err := a.Details(a.Base+"/anime/kit-7", false)
	for _, part := range []string{`"original_title":"Kit"`, `"year":"2025"`, `"duration":"24 мин."`, `"rating":8.5`, `"name":"A"`, `"name":"B (субтитры)"`, `"directors":["А. Б."]`} {
		if err != nil || !strings.Contains(got, part) {
			t.Errorf("no %s in %s, %v", part, got, err)
		}
	}
	if got, _ := a.Related(a.Base + "/anime/kit-7"); !strings.Contains(got, a.Base+"/anime/kit-6") {
		t.Error(got)
	}
	if got, err := a.Details(a.Base+"/anime/other-9", false); err != nil || !strings.Contains(got, `"voices":[]`) || strings.Contains(got, `"note":""`) {
		t.Error(got, err)
	}
	if !a.Owns("https://animego.me/anime/kit-7") || a.Owns("https://hdrezka.ag/animation/7.html") || a.Owns("https://animego.me.evil.com/anime/x-1") {
		t.Error("wrong owner")
	}
}

func TestAnimeVoiceOrder(t *testing.T) {
	s := &show{voices: []string{"X (субтитры)", "Y", "B", "A"}}
	s.sort([]string{"A", "B", "Z"})
	if got := strings.Join(s.voices, ","); got != "A,B,Y,X (субтитры)" {
		t.Error(got)
	}
}

func TestAnimeEpisodesAndStream(t *testing.T) {
	a := animeSite(t)
	kit := a.Base + "/anime/kit-7"
	if got, err := a.Episodes(kit, 0); err != nil || got != `[{"number":2,"episodes":[1,2]}]` {
		t.Error(got, err)
	}
	if got, err := a.Episodes(a.Base+"/anime/film-8", 0); err != nil || got != `[]` {
		t.Error(got, err)
	}
	got, err := a.Stream(kit, 0, 2, 1)
	host := strings.TrimSuffix(a.player, "/cvh")
	if want := `{"qualities":[{"name":"1080p","hls":"` + host + `/m/high?x=1","mp4":"https://v/1080.mp4"},{"name":"480p","hls":"` + host + `/mid","mp4":""}],"subtitles":[]}`; err != nil || got != want {
		t.Errorf("%v\n%s", err, got)
	}
	if got, err := a.Stream(a.Base+"/anime/film-8", 0, 0, 0); err != nil || got != `{"qualities":[{"name":"720p","hls":"","mp4":"https://v/720.mp4"}],"subtitles":[]}` {
		t.Error(got, err)
	}
	if _, err := a.Stream(kit, 1, 2, 2); err == nil {
		t.Error("missing episode found")
	}
	if _, err := a.Stream(kit, 9, 2, 1); err == nil {
		t.Error("missing voice found")
	}
}

func TestAnimeBoom(t *testing.T) {
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	host := strings.TrimPrefix(server.URL, "http:")
	player := func(id, buttons string) {
		mux.HandleFunc("/player/"+id, func(w http.ResponseWriter, r *http.Request) {
			json.NewEncoder(w).Encode(map[string]any{"data": map[string]string{"content": buttons}})
		})
		mux.HandleFunc("/anime/x-"+id, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "<h1>X</h1>") })
	}
	button := func(link, name string) string {
		return `<button data-player="` + link + `" data-translation-title="` + name + `"></button>`
	}
	player("1", button(host+"/embed/show?episode=1&amp;translation=5", "B")+button("//kodikplayer.com/x", "K"))
	player("2", button(host+"/embed/film?translation=5", "B")+button("//animego.me/cdn-iframe/55?dubbing=A", "A"))
	mux.HandleFunc("/cvh/playlist", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"items":[{"voiceStudio":"A","season":null,"episode":null,"vkId":"f"}]}`)
	})
	mux.HandleFunc("/embed/", func(w http.ResponseWriter, r *http.Request) {
		picker := ""
		if r.URL.Path == "/embed/show" {
			picker = `,"episodePicker":{"endpoint":"/list"}`
		}
		io.WriteString(w, `<div id="video" data-parameters='{"sourceEndpoint":"/source?e=`+r.URL.Query().Get("episode")+`"`+picker+`}'></div>`)
	})
	mux.HandleFunc("POST /list", func(w http.ResponseWriter, r *http.Request) {
		if body, _ := io.ReadAll(r.Body); string(body) == `{"page":2}` {
			io.WriteString(w, `{"page":2,"pages":2,"items":[{"episode":31}]}`)
			return
		}
		io.WriteString(w, `{"page":1,"pages":2,"items":[{"episode":1},{"episode":2}]}`)
	})
	mux.HandleFunc("POST /source", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"dash":null,"hls":{"src":"`+server.URL+`/v`+r.URL.Query().Get("e")+`/master.m3u8"}}`)
	})
	for _, dir := range []string{"/v/", "/v2/"} {
		mux.HandleFunc(dir+"master.m3u8", func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"g\",URI=\"sound.m3u8\"\n#EXT-X-STREAM-INF:RESOLUTION=1280x536,AUDIO=\"g\"\nm2.m3u8\n")
		})
	}
	a := NewAnime(nil)
	a.Base, a.player, a.boom = server.URL, server.URL+"/cvh", server.URL
	want := func(dir string) string {
		return `{"qualities":[{"name":"720p","hls":"` + server.URL + dir + `m2.m3u8","mp4":"","audio":"` + server.URL + dir + `sound.m3u8"}],"subtitles":[]}`
	}
	show, film := a.Base+"/anime/x-1", a.Base+"/anime/x-2"
	if got, err := a.Episodes(show, 0); err != nil || got != `[{"number":1,"episodes":[1,2,31]}]` {
		t.Error(got, err)
	}
	if got, err := a.Stream(show, 0, 1, 2); err != nil || got != want("/v2/") {
		t.Error(got, err)
	}
	if s, err := a.show(film); err != nil || strings.Join(s.voices, ",") != "B,A" {
		t.Error(s, err)
	}
	for voice := range 2 {
		if got, err := a.Episodes(film, voice); err != nil || got != `[]` {
			t.Error(voice, got, err)
		}
	}
	if got, err := a.Stream(film, 0, 0, 0); err != nil || got != want("/v/") {
		t.Error(got, err)
	}
}
