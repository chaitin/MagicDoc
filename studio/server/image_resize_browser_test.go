package main

import (
	"os"
	"os/exec"
	"testing"
)

func TestImageResizeBrowser(t *testing.T) {
	if os.Getenv("STUDIO_BROWSER_TEST") != "1" {
		t.Skip("set STUDIO_BROWSER_TEST=1 for Chrome integration tests")
	}
	a, author, _, reader, uid := collaborationTestUsers(t)
	root := workspaceTestServer(t, a)
	const src = "/studio/resize-fixture.svg" // Supplied entirely by the browser test.
	for _, kind := range []string{"rich", "md"} {
		t.Run(kind, func(t *testing.T) {
			path, body := "/", M{"name": "缩放.md", "text": "![配图](" + src + " \"原题\")\n\n正文"}
			if kind == "rich" {
				path, body = "/rich/", M{"name": "缩放", "content": block("doc",
					M{"type": "imageBlock", "attrs": M{"src": src, "alt": "配图"}},
					block("paragraph", txt("左侧", nil), M{"type": "image", "attrs": M{"src": src, "alt": "行内图"}}, txt("右侧", nil)),
					block("paragraph", txt("正文", nil)),
				)}
			}
			id := str(author.api(path, body, 201)["id"])
			author.api("/personal/share/"+kind+":"+id, M{"action": "grant", "ids": []string{uid}, "role": "viewer"}, 200)
			cmd := exec.CommandContext(t.Context(), "node", "../../scripts/check-image-resize.cjs")
			cmd.Env = append(os.Environ(), "DOC_URL="+root+"/studio/docs/"+id, "KIND="+kind,
				"AUTHOR="+author.cookies["test"].Value, "READER="+reader.cookies["test"].Value)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v %s", err, out)
			}
		})
	}
}
