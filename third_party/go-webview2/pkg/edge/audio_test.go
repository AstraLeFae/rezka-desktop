//go:build windows

package edge

import (
	"strings"
	"testing"
)

func TestWithAudibleSound(t *testing.T) {
	for in, want := range map[string]string{
		"": "--disable-features=AudioServiceOutOfProcess",
		"--disable-gpu --disable-features=msSmartScreenProtection": "--disable-gpu --disable-features=msSmartScreenProtection,AudioServiceOutOfProcess",
	} {
		if got := strings.Join(withAudibleSound(strings.Fields(in)), " "); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}
