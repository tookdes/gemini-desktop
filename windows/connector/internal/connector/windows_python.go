// SPDX-License-Identifier: MIT
package connector

import "gemini-connector/internal/tools"

// windowsPythonAvailable reports whether a real python interpreter runs.
// Delegates to tools.PythonAvailable so the probe shares HideWindow and
// timeout protections against Microsoft Store stubs.
func windowsPythonAvailable() bool {
	return tools.PythonAvailable()
}
