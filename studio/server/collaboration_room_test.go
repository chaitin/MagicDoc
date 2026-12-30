package main

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"
)

// Compare the point lookup against the catalog views, including the roles and
// policy flags the browser uses for actions beyond editing.
func TestCollaborationScope(t *testing.T) {
	a, member := collaborationFixture(t)
	owner, ownerID := member("owner")
	_, admin := member("admin")
	_, uid := member("reader")
	child := func(parent string) string {
		return str(owner.api("/knowledge/", M{"action": "create", "name": id(), "parent": parent}, 201)["id"])
	}
	lib := str(owner.api("/knowledge/", M{"action": "create", "name": "library"}, 201)["id"])
	sub := child(lib)
	leaf := child(sub)
	doc := str(owner.api("/", M{"name": "acl.md", "text": "", "node": leaf}, 201)["id"])
	key := "md:" + doc
	group := "group:" + a.auth.issuer + "|team"
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := a.db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO folder_grants VALUES($1,$2,'admin'),($1,$3,'viewer'),($4,$5,'editor')", lib, admin, uid, sub, group)
	exec("UPDATE folder_owners SET owner_id=$1 WHERE node=$2", uid, leaf)
	compare := func(stage string) {
		t.Helper()
		for _, user := range []string{ownerID, admin, uid} {
			for _, inGroup := range []bool{false, true} {
				c := &request{app: a, uid: user, r: httptest.NewRequest("GET", "/"+doc, nil)}
				if inGroup {
					c.verified = map[string]checkKey{group: {}}
				}
				c.begin()
				want := c.files(doc, "")
				c.socket = &collaborationSocket{doc: doc}
				got := c.files(doc, "")
				c.commit()
				if stage == "nested" && (len(want) != 1 || want[0].library != lib) {
					t.Fatal("expected a document inside a managed library")
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("%s uid=%s member=%t point=%v catalog=%v", stage, user, inGroup, got, want)
				}
			}
		}
	}
	compare("nested")
	exec("INSERT INTO restricted_nodes VALUES($1)", sub)
	compare("restricted subtree")
	exec("INSERT INTO restricted_files VALUES($1)", key)
	compare("restricted file")
	exec("INSERT INTO file_grants VALUES($1,$2,'editor')", key, uid)
	compare("direct")
	exec("INSERT INTO folder_trash VALUES($1,1)", sub)
	compare("hidden")
	exec("DELETE FROM folder_trash WHERE node=$1", sub)
	exec("DELETE FROM restricted_files WHERE file_key=$1", key)
	exec("DELETE FROM restricted_nodes WHERE node=$1", sub)
	exec("INSERT INTO doc_spaces VALUES($1,$2,'team')", lib, a.auth.issuer)
	compare("mandatory space")
}

func TestCollaborationBroadcast(t *testing.T) {
	r := &room{sockets: map[*collaborationSocket]bool{}}
	tabs := make([]*collaborationSocket, 10)
	for i := range tabs {
		tabs[i] = &collaborationSocket{pending: make(chan roomHint, 1), guest: i == 0}
		r.sockets[tabs[i]] = true
	}
	live.Lock()
	r.notify(tabs[1], "presence")
	batch := r.batch
	for i := 0; i < 50; i++ {
		r.notify(tabs[2+i%2], "changed")
	}
	r.notify(tabs[1], "presence")
	merged := batch != nil && batch == r.batch && batch.kind == "changed" && batch.sender == nil
	live.Unlock()
	if !merged {
		t.Fatal("expected one shared change window")
	}
	for _, s := range tabs {
		select {
		case hint := <-s.pending:
			if hint.kind != "changed" {
				t.Fatal("lost document notification")
			}
		case <-time.After(time.Second):
			t.Fatal("missed broadcast")
		}
	}
	live.Lock()
	r.dispatch(broadcast{roomHint{"presence", time.Now()}, tabs[1]})
	live.Unlock()
	if len(tabs[0].pending) != 0 || len(tabs[1].pending) != 0 || len(tabs[2].pending) != 1 {
		t.Fatal("presence recipient mismatch")
	}
}

func TestCollaborationQueuedHistory(t *testing.T) {
	doc := id()
	s := &collaborationSocket{doc: doc}
	live.Lock()
	r := roomFor(doc)
	r.sockets[s] = true
	for i := int64(1); i <= 50; i++ {
		r.remember([]revision{{i, "a", "[]"}})
	}
	live.Unlock()
	defer s.leave()
	c := &request{socket: s, syncRead: true, body: M{}}
	f := &file{id: doc, version: 49}
	if n := len(c.history(f, 0, 16)); n != 16 {
		t.Fatalf("ordinary read expanded to %d", n)
	}
	c.body["turn"] = true
	batch := c.history(f, 0, 16)
	if len(batch) != 49 || batch[48].version != 49 {
		t.Fatalf("queued read missed the authorized snapshot: %d", len(batch))
	}
}

// A remote membership check can take longer than a full write burst. Do
// not reserve the document until it returns, and never trust a removed grant.
func TestCollaborationTurnAuthorization(t *testing.T) {
	a, owner, _, writer, uid := collaborationTestUsers(t)
	started, release := make(chan struct{}, 1), make(chan struct{})
	base := a.auth.http.Transport
	a.auth.memberships.token.value = "test"
	a.auth.memberships.token.until = now() + 60000
	a.auth.http = &http.Client{Transport: editorTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/integrations/v1/memberships/check" {
			return base.RoundTrip(r)
		}
		keys := readChecks(r)
		if len(keys) != 1 || keys[0].Group != "team" {
			t.Error("wrong group candidates")
		}
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		w := httptest.NewRecorder()
		respond(w, 200, answers(keys))
		return w.Result(), nil
	})}
	lib := str(owner.api("/knowledge/", M{"action": "create", "name": "queue"}, 201)["id"])
	doc := str(owner.api("/", M{"name": "queue.md", "node": lib, "text": "private"}, 201)["id"])
	grant := M{"action": "grant", "node": lib, "principal": uid, "role": "editor"}
	owner.api("/knowledge/", grant, 200)
	a.auth.directory = true
	srv := httptest.NewServer(a)
	defer srv.Close()
	ws := dialCollaboration(t, srv.URL+"/collaboration/md/"+doc, writer, uid, a.auth.origin, 101)
	finish := sync.OnceFunc(func() { close(release) })
	defer finish()
	_, err := a.db.Exec("UPDATE folder_grants SET principal=$2 WHERE node=$1", lib, "group:"+a.auth.issuer+"|team")
	check(err)
	writeCollaboration(t, ws, M{"turn": true, "version": 0, "updates": []M{}, "cursor": M{"clientID": id() + "-000", "head": 0, "anchor": 0}})
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("missing membership check")
	}
	live.Lock()
	turns := live.rooms[doc].turns
	live.Unlock()
	select {
	case turns <- struct{}{}:
	default:
		t.Fatal("blocked membership check occupied the queue")
	}
	_, err = a.db.Exec("DELETE FROM folder_grants WHERE node=$1", lib)
	check(err)
	<-turns
	// Let the group lookup answer positively after the grant is gone.
	// The late answer cannot restore access.
	finish()
	if msg := readCollaboration(t, ws); msg["status"] != float64(403) {
		t.Fatalf("expected denied preflight: %v", msg)
	}
	if len(turns) != 0 {
		t.Fatal("denied preflight leaked the turn")
	}
}

func TestCollaborationAbandonedTurn(t *testing.T) {
	a, owner, uid, _, _ := collaborationTestUsers(t)
	srv := httptest.NewServer(a)
	defer srv.Close()
	for _, disconnect := range []bool{false, true} {
		doc := str(owner.api("/", M{"name": "abandon.md", "text": ""}, 201)["id"])
		url := srv.URL + "/collaboration/md/" + doc
		ws := dialCollaboration(t, url, owner, uid, a.auth.origin, 101)
		writeCollaboration(t, ws, M{"turn": true, "version": 0, "updates": []M{}, "cursor": M{"clientID": id() + "-000", "head": 0, "anchor": 0}})
		if msg := readCollaboration(t, ws); msg["status"] != float64(200) {
			t.Fatal(msg)
		}
		live.Lock()
		queue := live.rooms[doc].turns
		live.Unlock()
		if disconnect {
			ws.CloseNow()
		}
		select {
		case queue <- struct{}{}:
			<-queue
		case <-time.After(2 * time.Second):
			t.Fatal("abandoned preflight stalled the next writer")
		}
		ws.CloseNow()
	}
}

// The unbuffered channel lets us observe both ends of the permit handoff
// without relying on sleeps. A busy tab must return its slot before waiting.
func TestCollaborationSlowTab(t *testing.T) {
	s := &collaborationSocket{pushes: make(chan struct{})}
	hint := roomHint{"changed", time.Now()}
	s.mu.Lock()
	done := make(chan bool, 1)
	go func() {
		acquired := s.lockHint(t.Context(), hint)
		if acquired {
			s.mu.Unlock()
		}
		done <- acquired
	}()
	select {
	case <-s.pushes:
	case <-time.After(time.Second):
		s.mu.Unlock()
		t.Fatal("push did not start")
	}
	select {
	case s.pushes <- struct{}{}:
	case <-time.After(time.Second):
		s.mu.Unlock()
		t.Fatal("slow tab held a shared permit")
	}
	s.lastRead = hint.at.Add(time.Millisecond)
	s.mu.Unlock()
	select {
	case acquired := <-done:
		if acquired {
			t.Fatal("sent an update already covered by a successful read")
		}
	case <-time.After(time.Second):
		t.Fatal("stalled after read")
	}
}
