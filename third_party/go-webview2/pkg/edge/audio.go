//go:build windows

package edge

import "strings"

// Not in the original library. The browser normally plays sound from a process of its own, two levels below
// the app. Windows hands a program that records one app (a Discord stream, for example) the sound of that app
// and its direct children only, so viewers heard nothing. Without this feature the direct child plays it.
const audioProcess = "AudioServiceOutOfProcess"

// withAudibleSound adds the feature to an existing --disable-features, because the browser obeys only the last one.
func withAudibleSound(args []string) []string {
	const flag = "--disable-features="
	out := append([]string(nil), args...)
	for i := len(out) - 1; i >= 0; i-- {
		if strings.HasPrefix(out[i], flag) {
			out[i] += "," + audioProcess
			return out
		}
	}
	return append(out, flag+audioProcess)
}
