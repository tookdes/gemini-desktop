// SPDX-License-Identifier: MIT
package tools

import "testing"

func TestDesktopLaunchCatalogCollision(t *testing.T) {
	entry := func(name string) any { return map[string]any{"tools": []map[string]any{{"name": name}}} }
	if hasExternalOpenApp(nil) || hasExternalOpenApp([]any{entry("other")}) {
		t.Fatal("unrelated tool blocked launch")
	}
	if !hasExternalOpenApp([]any{entry("other"), entry(" Open_APP ")}) || !hasExternalOpenApp([]any{nil}) {
		t.Fatal("ambiguous catalog")
	}
}
