package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func collaborationFixture(t *testing.T) (*app, func(string) (browser, string)) {
	t.Helper()
	return collaborationFixtureFor(t, time.Minute)
}

// Larger load tests need time to open all the isolated Chrome contexts.
func collaborationFixtureFor(t *testing.T, ttl time.Duration) (*app, func(string) (browser, string)) {
	t.Helper()
	db := testDatabase(t)
	issuer := httptest.NewServer(http.HandlerFunc(mockSessions))
	t.Cleanup(issuer.Close)
	p := &provider{issuer: issuer.URL, origin: "https://docs.invalid", cookie: "test", client: "unit",
		http: issuer.Client(), sessions: checkQueue{token: serviceToken{value: "unit", until: now() + ttl.Milliseconds()}}}
	a := &app{db: db, auth: p, storage: testStorage(t, db)}
	member := func(name string) (browser, string) {
		uid, code := id(), token()
		_, err := db.Exec("INSERT INTO workspace_users VALUES($1,$2)", uid, name)
		check(err)
		_, err = db.Exec("INSERT INTO oidc_users VALUES($1,$2,$2)", p.issuer, uid)
		check(err)
		_, err = db.Exec("INSERT INTO oidc_sessions VALUES($1,$2,'unit',$3,'test',$3,'',$4,$4)", digest(p.origin+"|"+code), p.issuer, uid, time.Now().Add(ttl+time.Minute).Unix())
		check(err)
		return browser{t, a, map[string]*http.Cookie{"test": {Name: "test", Value: code}}}, uid
	}
	return a, member
}

func collaborationTestUsers(t *testing.T) (*app, browser, string, browser, string) {
	t.Helper()
	a, member := collaborationFixture(t)
	left, owner := member("协作甲")
	right, uid := member("协作乙")
	return a, left, owner, right, uid
}

func dialCollaboration(t *testing.T, url string, b browser, account, origin string, want int) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	h := http.Header{}
	h.Set("Origin", origin)
	h.Set("Cookie", b.cookies["test"].String())
	ws, res, err := websocket.Dial(ctx, url+"?account="+account, &websocket.DialOptions{HTTPHeader: h})
	if ws != nil {
		t.Cleanup(func() { ws.CloseNow() })
	}
	if res == nil || res.StatusCode != want || want == 101 && err != nil {
		t.Fatalf("upgrade wanted %d got %v (%v)", want, res, err)
	}
	return ws
}

func writeCollaboration(t *testing.T, ws *websocket.Conn, req M) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, ws, req); err != nil {
		t.Fatal(err)
	}
}

func readCollaboration(t *testing.T, ws *websocket.Conn) M {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	var msg M
	if err := wsjson.Read(ctx, ws, &msg); err != nil {
		t.Fatal(err)
	}
	return msg
}

func TestCollaborationSocket(t *testing.T) {
	for _, kind := range []string{"md", "rich"} {
		t.Run(kind, func(t *testing.T) {
			a, owner, leftID, editor, rightID := collaborationTestUsers(t)
			srv := httptest.NewServer(a)
			defer srv.Close()
			path, body := "/", M{"name": "文档.md", "text": ""}
			if kind == "rich" {
				path, body = "/rich/", M{"name": "文档", "content": block("doc", block("paragraph"))}
			}
			doc := str(owner.api(path, body, 201)["id"])
			connect := func(b browser, account, origin string, want int) *websocket.Conn {
				t.Helper()
				return dialCollaboration(t, srv.URL+"/collaboration/"+kind+"/"+doc, b, account, origin, want)
			}
			origin := a.auth.origin
			connect(owner, leftID, "https://other.invalid", 403)
			connect(owner, leftID, "", 403)
			connect(owner, rightID, origin, 401)
			connect(editor, rightID, origin, 403)
			share := func(role string) {
				owner.api("/personal/share/"+kind+":"+doc, M{"action": "grant", "ids": []string{rightID}, "role": role}, 200)
			}
			share("editor")
			left, right := connect(owner, leftID, origin, 101), connect(editor, rightID, origin, 101)
			hint := func(ws *websocket.Conn, kind string) {
				t.Helper()
				msg := readCollaboration(t, ws)
				if len(msg) != 1 || msg["type"] != kind {
					t.Fatalf("expected %s notification only, got %v", kind, msg)
				}
			}
			exchange := func(ws *websocket.Conn, req M, status int) M {
				t.Helper()
				writeCollaboration(t, ws, req)
				res := readCollaboration(t, ws)
				if res["status"] != float64(status) {
					t.Fatalf("expected %d, got %v", status, res)
				}
				return obj(res["body"])
			}
			lid, rid := id()+"-000", id()+"-000"
			poll := func(client string, version int) M {
				if kind == "rich" {
					return M{"version": version, "sync": true, "client": client, "caret": M{"head": 1}}
				}
				return M{"version": version, "updates": []M{}, "cursor": M{"clientID": client, "anchor": 0, "head": 0}}
			}
			exchange(left, poll(lid, 0), 200)
			hint(right, "presence")
			res := exchange(right, poll(rid, 0), 200)
			if len(arr(res["peers"])) != 1 || len(arr(res["people"])) != 2 {
				t.Fatal(res)
			}
			hint(left, "presence")
			// Expiry refresh alone must not trigger a ping-pong of notifications.
			exchange(right, poll(rid, 0), 200)
			exchange(left, poll(lid, 0), 200)
			edit := poll(lid, 0)
			rev := 1
			if kind == "md" {
				rev = 2
				edit["updates"] = []M{
					{"clientID": lid, "changes": []any{[]any{0, "🙂"}}},
					{"clientID": lid, "changes": []any{2, []any{0, "文"}}},
				}
			} else {
				edit["meta"] = M{"name": "改名"}
			}
			if res := exchange(left, edit, 200); number(res["version"]) != int64(rev) {
				t.Fatal(res)
			}
			event := "document.updated"
			if kind == "rich" {
				event = "document.renamed"
			}
			var count int
			check(a.db.QueryRow("SELECT count(*) FROM activity WHERE resource=$1 AND actor=$2 AND event_type=$3 AND request_id<>''", doc, leftID, event).Scan(&count))
			if count != 1 {
				t.Fatalf("expected one audited socket write, got %d", count)
			}
			hint(right, "changed")
			// An acknowledgement lost in transit is safe to retry via HTTP.
			if res := owner.api(path+doc, edit, 200); number(res["version"]) != int64(rev) {
				t.Fatal(res)
			}
			if kind == "md" && owner.api(path+doc, nil, 200)["text"] != "🙂文" {
				t.Fatal("batch snapshot")
			}
			stream := poll(rid, 0)
			stream["stream"] = true
			if res := exchange(right, stream, 200); number(res["version"]) != int64(rev) {
				t.Fatal(res)
			}
			// Keep mixed clients (HTTP fallback + WebSocket tabs) in sync.
			v := poll(id()+"-000", rev)
			if kind == "rich" {
				v["meta"] = M{"name": "HTTP"}
			} else {
				v["updates"] = []M{{"clientID": obj(v["cursor"])["clientID"], "changes": []any{3, []any{0, "!"}}}}
			}
			owner.api(path+doc, v, 200)
			rev++
			hint(left, "changed")
			delta := readCollaboration(t, right)
			if delta["type"] != "changed" || delta["status"] != float64(200) || delta["from"] != float64(rev-1) || obj(delta["body"])["version"] != float64(rev) {
				t.Fatalf("unexpected delta: %v", delta)
			}
			field := "changes"
			if kind == "md" {
				field = "updates"
			}
			if len(arr(obj(delta["body"])[field])) != 1 {
				t.Fatal(delta)
			}
			// The reader must not receive another delta after losing access.
			share("none")
			v = poll(id()+"-000", rev)
			if kind == "rich" {
				v["meta"] = M{"name": "private"}
			} else {
				v["updates"] = []M{{"clientID": obj(v["cursor"])["clientID"], "changes": []any{4, []any{0, "!"}}}}
			}
			owner.api(path+doc, v, 200)
			rev++
			hint(left, "changed")
			hint(right, "changed")
			// Do not rely on the handshake's original permissions or login.
			share("viewer")
			denied := poll(rid, rev)
			if kind == "rich" {
				denied["meta"] = M{"name": "不可写"}
			} else {
				denied["updates"] = []M{{"clientID": rid, "changes": []any{5, []any{0, "!"}}}}
			}
			exchange(right, denied, 403)
			_, err := a.db.Exec("DELETE FROM oidc_sessions WHERE user_id=$1", leftID)
			check(err)
			// A final presence hint may be queued as the other socket exits.
			writeCollaboration(t, left, poll(lid, rev))
			for {
				msg := readCollaboration(t, left)
				if msg["type"] == "presence" {
					continue
				}
				if msg["status"] != float64(401) {
					t.Fatal(msg)
				}
				break
			}
		})
	}
}

func TestCollaborationRoomIsolation(t *testing.T) {
	a, member := collaborationFixture(t)
	owner, ownerID := member("作者")
	editor, editorID := member("编辑者")
	reader, readerID := member("读者")
	srv := httptest.NewServer(a)
	defer srv.Close()
	share := func(doc, uid, role string) {
		owner.api("/personal/share/rich:"+doc, M{"action": "grant", "ids": []string{uid}, "role": role}, 200)
	}
	create := func() string {
		doc := str(owner.api("/rich/", M{"name": "协作", "content": block("doc", block("paragraph"))}, 201)["id"])
		share(doc, editorID, "editor")
		return doc
	}
	doc, other := create(), create()
	share(doc, readerID, "viewer")
	poll := func(client string, version int) M {
		return M{"version": version, "stream": true, "sync": true, "client": client, "caret": M{"head": 1}}
	}
	// Presence hints can be coalesced or interleaved with any response. Never
	// skip a frame with a payload, even if it claims to be a presence hint.
	next := func(ws *websocket.Conn) M {
		t.Helper()
		for {
			m := readCollaboration(t, ws)
			if len(m) != 1 || m["type"] != "presence" {
				return m
			}
		}
	}
	exchange := func(ws *websocket.Conn, req M, status int) M {
		t.Helper()
		writeCollaboration(t, ws, req)
		res := next(ws)
		if res["type"] != nil || res["status"] != float64(status) {
			t.Fatalf("expected direct reply %d, got %v", status, res)
		}
		return obj(res["body"])
	}
	join := func(b browser, uid, room, client string, peers int) *websocket.Conn {
		t.Helper()
		ws := dialCollaboration(t, srv.URL+"/collaboration/rich/"+room, b, uid, a.auth.origin, 101)
		if res := exchange(ws, poll(client, 0), 200); len(arr(res["peers"])) != peers || res["id"] != room {
			t.Fatalf("wrong room or peers: %v", res)
		}
		return ws
	}
	client, tab, observer := id()+"-000", id()+"-000", id()+"-000"
	old := join(editor, editorID, doc, client, 0)
	sibling := join(editor, editorID, doc, tab, 0)
	reconnected := join(editor, editorID, doc, client, 0)
	separate := join(editor, editorID, other, client, 0)
	// Both the old transport and a different tab close after reconnection.
	// Wait for the server's leave handlers, not just the local TCP close.
	old.CloseNow()
	sibling.CloseNow()
	for deadline := time.Now().Add(3 * time.Second); ; {
		live.Lock()
		left := len(live.rooms[doc].sockets)
		live.Unlock()
		if left == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d sockets left after disconnect", left)
		}
		time.Sleep(time.Millisecond)
	}
	watching := join(reader, readerID, doc, observer, 1)
	writer := id() + "-000"
	writing := join(owner, ownerID, doc, writer, 2)
	edit := func(client string, version int, text string) M {
		req := poll(client, version)
		req["steps"] = []M{{"stepType": "replace", "from": 1, "to": 1 + min(version, 1), "slice": M{"content": []M{txt(text, nil)}}}}
		req["content"] = block("doc", block("paragraph", txt(text, nil)))
		return req
	}
	push := func(ws *websocket.Conn, from int, role string) {
		t.Helper()
		res := next(ws)
		body := obj(res["body"])
		if res["type"] != "changed" || res["from"] != float64(from) || body["id"] != doc ||
			body["role"] != role || number(body["version"]) != int64(from+1) || len(arr(body["changes"])) != 1 {
			t.Fatalf("unexpected push: %v", res)
		}
	}
	first := exchange(writing, edit(writer, 0, "甲"), 200)
	if len(arr(first["pendingPeers"])) != 2 || len(arr(first["peers"])) != 0 {
		t.Fatalf("expected two pending cursors after the first write: %v", first)
	}
	push(reconnected, 0, "editor")
	push(watching, 0, "viewer")
	share(doc, editorID, "viewer")
	share(doc, readerID, "none")
	exchange(writing, edit(writer, 1, "乙"), 200)
	push(reconnected, 1, "viewer")
	if m := next(watching); len(m) != 1 || m["type"] != "changed" {
		t.Fatalf("revoked reader received document data: %v", m)
	}
	exchange(watching, poll(observer, 1), 403)
	exchange(reconnected, edit(client, 2, "拒绝"), 403)
	// The same client in another document keeps its own access and history.
	if res := exchange(separate, edit(client, 0, "丙"), 200); res["id"] != other || number(res["version"]) != 1 || len(arr(res["people"])) != 1 {
		t.Fatalf("room state leaked: %v", res)
	}
	if number(owner.api("/rich/"+doc, nil, 200)["version"]) != 2 {
		t.Fatal("denied or cross-room write changed the original document")
	}
}

func TestCollaborationMoveDuringSession(t *testing.T) {
	a, owner, _, writer, uid := collaborationTestUsers(t)
	srv := httptest.NewServer(a)
	defer srv.Close()
	const dir = "/knowledge/"
	lib := str(owner.api(dir, M{"action": "create", "name": "移入测试"}, 201)["id"])
	grant := M{"action": "grant", "node": lib, "principal": uid, "role": "editor"}
	owner.api(dir, grant, 200)
	doc := str(writer.api("/rich/", M{"name": "个人文档", "content": block("doc", block("paragraph"))}, 201)["id"])
	ws := dialCollaboration(t, srv.URL+"/collaboration/rich/"+doc, writer, uid, a.auth.origin, 101)
	poll := M{"version": 0, "sync": true, "client": id() + "-000"}
	role := func(want string) {
		t.Helper()
		writeCollaboration(t, ws, poll)
		msg := readCollaboration(t, ws)
		if msg["status"] != float64(200) || obj(msg["body"])["role"] != want {
			t.Fatalf("expected role %s, got %v", want, msg)
		}
	}
	role("owner")
	writer.api(dir, M{"action": "move", "key": "rich:" + doc, "node": lib}, 200)
	role("editor")
	grant["role"] = "viewer"
	owner.api(dir, grant, 200)
	role("viewer")
	poll["meta"] = M{"name": "拒绝改名"}
	writeCollaboration(t, ws, poll)
	if msg := readCollaboration(t, ws); msg["status"] != float64(403) {
		t.Fatal(msg)
	}
	if f := owner.api("/rich/"+doc, nil, 200); f["name"] != "个人文档" || number(f["version"]) != 0 {
		t.Fatal("a stale owner grant allowed a write")
	}
}

func TestMarkdownBatchConflict(t *testing.T) {
	a, b, _, _, _ := collaborationTestUsers(t)
	doc := str(b.api("/", M{"name": "合并.md", "text": ""}, 201)["id"])
	client := id() + "-000"
	batch := []M{{"clientID": client, "changes": []any{[]any{0, "a"}}}, {"clientID": client, "changes": []any{2}}}
	b.api("/"+doc, M{"version": 0, "updates": batch}, 400)
	if v := b.api("/"+doc, nil, 200); number(v["version"]) != 0 || v["text"] != "" {
		t.Fatal("partial batch committed")
	}
	batch[1]["changes"] = []any{1, []any{0, "b"}}
	res := b.api("/"+doc, M{"version": 0, "updates": batch}, 200)
	if encode(res["updates"]) != encode(batch) {
		t.Fatal(res)
	}
	// A socket can observe the ACL at version 1, then encounter version 2
	// on a history cache miss. Never include the newer operation.
	req := &request{app: a, r: httptest.NewRequest("POST", "/"+doc, nil), syncRead: true, socket: &collaborationSocket{doc: doc}}
	live.Lock()
	roomFor(doc)
	live.Unlock()
	if rows := req.history(&file{id: doc, version: 1}, 0, 100); len(rows) != 1 || rows[0].version != 1 {
		t.Fatalf("read past authorized snapshot: %v", rows)
	}
	_, err := a.db.Exec("DELETE FROM changes WHERE doc=$1 AND version=1", doc)
	check(err)
	b.api("/"+doc, M{"version": 0, "updates": []M{}}, 409)
}
