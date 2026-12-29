// SPDX-License-Identifier: MIT
package cua

import (
	"context"
	"image"
	"testing"
)

const testEditorPath = `C:\Program Files\Notepad3\Notepad3.exe`

func TestNotepad3ReplacementIsExact(t *testing.T) {
	for _, value := range []string{`"C:\Program Files\Notepad3\Notepad3.exe" /z`, `"c:\program files\notepad3\notepad3.EXE" /Z`} {
		if !isNotepad3Redirect(value, testEditorPath) {
			t.Fatal("standard mapping not detected")
		}
	}
	for _, value := range []string{`"C:\Users\demo\Notepad3.exe" /z`, `"C:\Program Files\Notepad3\Notepad3.exe" /z /u`, `"C:\Program Files\Notepad3\Notepad3.exe" /c`, `"C:\Program Files\Notepad3\Notepad3.exe" /z file`, `C:\Program Files\Notepad3\Notepad3.exe /z`, `"%PROGRAMFILES%\Notepad3\Notepad3.exe" /z`, ""} {
		if isNotepad3Redirect(value, testEditorPath) {
			t.Fatal("unexpected mapping accepted")
		}
	}
}

func editorWindow() WindowInfo {
	return WindowInfo{ID: 543, PID: 876, ProcessStart: 456, AppName: "Notepad3", Class: "Notepad3", ExePath: testEditorPath, Rect: image.Rect(0, 0, 64, 64)}
}

func TestNotepad3OnlyNewInstanceMayBind(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	f.launch = WindowInfo{PID: 876, ProcessStart: 456, ExePath: testEditorPath}
	r := d.Execute(ctx, "open_app", map[string]any{"app_name": "Notepad"})
	if r["launched"] != "true" || r["foreground"] != "false" || r["app_name"] != "Notepad3" {
		t.Fatal(r)
	}
	for _, mutate := range []func(*WindowInfo){
		func(w *WindowInfo) { w.PID++ },
		func(w *WindowInfo) { w.ProcessStart++ },
		func(w *WindowInfo) { w.ExePath = `C:\Temp\Notepad3.exe` },
		func(w *WindowInfo) { w.Class = "Other" },
		func(w *WindowInfo) { w.Class = "#32770" },
	} {
		f.win = editorWindow()
		mutate(&f.win)
		for _, action := range []string{"read_screen", "press_key"} {
			r = d.Execute(ctx, action, map[string]any{"key": "a"})
			if r["error_code"] != ErrCodeSecurityBlocked || r["screenshot"] != nil || f.captures != 0 || f.inputs != 0 || d.target != f.launch {
				t.Fatal("followed wrong foreground app", r)
			}
		}
	}
	f.win = editorWindow()
	r = d.Execute(ctx, "read_screen", map[string]any{"expected_app": "notepad3.exe"})
	if r["screenshot"] == nil || r["app_name"] != "Notepad3" || f.captures != 1 || d.target != f.win {
		t.Fatal("failed to bind launched editor", r["error"])
	}
	f.activeErr = errGeminiForeground
	if r = d.Execute(ctx, "press_key", map[string]any{"key": "a"}); r["error_code"] != ErrCodeSecurityBlocked || f.inputs != 0 || f.launches != 1 {
		t.Fatal("input sent or app relaunched after a Gemini prompt", r)
	}
	f.activeErr = nil
	f.win.ProcessStart++
	if r = d.Execute(ctx, "press_key", map[string]any{"key": "a"}); r["error_code"] != ErrCodeStaleState || f.inputs != 0 {
		t.Fatal("reused PID inherited input", r)
	}
}

func TestReadExistingAppRequiresExpectedNameBeforeBinding(t *testing.T) {
	d, f := fakeDispatcher(t)
	ctx := context.Background()
	f.win = editorWindow()
	for _, expected := range []any{nil, 123, "", `C:\Apps\Notepad3.exe`, "Notepad*", "Notepad", "Other"} {
		r := d.Execute(ctx, "read_screen", map[string]any{"expected_app": expected})
		if r["error"] == nil || r["screenshot"] != nil || d.target.PID != 0 || f.captures != 0 {
			t.Fatal("invalid name bound or captured a window")
		}
	}
	f.win.Title = "Password"
	if r := d.Execute(ctx, "read_screen", map[string]any{"expected_app": "Notepad3"}); r["error_code"] != ErrCodeSecurityBlocked || f.captures != 0 {
		t.Fatal("guard bypassed protected target")
	}
	f.win.Title = ""
	if r := d.Execute(ctx, "read_screen", map[string]any{"expected_app": "Notepad3"}); r["screenshot"] == nil || f.launches != 0 || f.captures != 1 {
		t.Fatal("manual selection failed", r["error"])
	}
	f.win.ID++
	if r := d.Execute(ctx, "read_screen", map[string]any{"expected_app": "Notepad3"}); r["error_code"] != ErrCodeStaleState || f.captures != 1 {
		t.Fatal("name allowed another window")
	}
}
