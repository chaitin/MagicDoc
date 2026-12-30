package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestPresencePendingPeers(t *testing.T) {
	for _, kind := range []string{"rich", "md"} {
		t.Run(kind, func(t *testing.T) {
			f := &file{id: id(), kind: kind, version: 1}
			sender := func(uid, client string) *collaborationSocket {
				return &collaborationSocket{doc: f.id, participant: participant{uid, strings.Repeat(client, 36)}}
			}
			poll := func(s *collaborationSocket, visible bool) M {
				c := &request{app: &app{auth: &provider{}}, uid: s.uid, name: s.uid, socket: s}
				out := M{}
				c.presence(f, out, s.client, M{"head": float64(8), "anchor": float64(3), "visible": visible}, true, 100)
				return out
			}
			self, otherTab := sender("alice", "1"), sender("alice", "2")
			// The same client ID from two accounts must not alias their cursors.
			bob, carol, dan := sender("bob", "3"), sender("carol", "3"), sender("dan", "1")
			for _, s := range []*collaborationSocket{self, otherTab, carol, bob, dan} {
				poll(s, true)
			}
			f.version++
			out := poll(self, true)
			if len(out["peers"].([]M)) != 0 || out["online"] != 4 {
				t.Fatal("stale coordinates leaked or the participants disappeared")
			}
			if kind == "md" {
				if _, ok := out["pendingPeers"]; ok {
					t.Fatal("Markdown presence must not include pending cursors")
				}
				return
			}
			want := []M{{"id": "dan", "client": dan.client}, {"id": "bob", "client": bob.client}, {"id": "carol", "client": carol.client}}
			if !reflect.DeepEqual(out["pendingPeers"], want) {
				t.Fatalf("expected only ordered identities, got %v", out["pendingPeers"])
			}
			poll(bob, true)
			poll(carol, false)
			dan.leave()
			out = poll(self, true)
			if peers := out["peers"].([]M); len(peers) != 1 || peers[0]["id"] != "bob" || out["online"] != 3 {
				t.Fatalf("expected only the caught-up cursor, got %v", out)
			}
			if _, ok := out["pendingPeers"]; ok {
				t.Fatal("caught-up, hidden or disconnected cursors must not remain pending")
			}
			f.version++
			if got := poll(self, true)["pendingPeers"]; !reflect.DeepEqual(got, want[1:2]) {
				t.Fatalf("only the visible cursor can become pending again, got %v", got)
			}
		})
	}
}

func TestPresenceHidesOtherClientsOfSignedInUser(t *testing.T) {
	for _, kind := range []string{"rich", "md"} {
		t.Run(kind, func(t *testing.T) {
			f := &file{id: id(), kind: kind}
			poll := func(uid, client string, visible bool) M {
				t.Helper()
				c := &request{app: &app{auth: &provider{}}, uid: uid, name: "同名用户"}
				out := M{}
				c.presence(f, out, client, M{"head": float64(1), "anchor": float64(1), "visible": visible}, true, 100)
				return out
			}
			first, second, third := id()+"0000", id()+"0000", id()+"0000"
			poll("alice", first, true)
			same := poll("alice", second, true)
			if len(same["peers"].([]M)) != 0 || same["online"] != 1 {
				t.Fatal("same account shown as a collaborator")
			}
			poll("bob", third, true)
			mixed := poll("alice", first, true)
			cursors := mixed["peers"].([]M)
			if len(cursors) != 1 || cursors[0]["id"] != "bob" || mixed["online"] != 2 {
				t.Fatal("must keep other users, including users with identical names")
			}
			poll("bob", third, false)
			preview := poll("alice", first, true)
			if len(preview["peers"].([]M)) != 0 || preview["online"] != 2 {
				t.Fatal("preview should stay online without a cursor")
			}
		})
	}
}

func TestPresenceKeepsAnonymousClients(t *testing.T) {
	f := &file{id: id(), kind: "rich"}
	c := &request{app: &app{}}
	first, second := id()+"0000", id()+"0000"
	out := M{}
	for _, client := range []string{first, second} {
		c.presence(f, out, client, M{"head": float64(1)}, true, 100)
	}
	if peers := out["peers"].([]M); len(peers) != 1 || peers[0]["client"] != first {
		t.Fatal("standalone clients treated as one account")
	}
	f.version++
	out = M{}
	c.presence(f, out, second, M{"head": float64(1)}, true, 100)
	if !reflect.DeepEqual(out["pendingPeers"], []M{{"id": "", "client": first}}) {
		t.Fatal("standalone pending cursors must retain their client identity")
	}
	for _, client := range []string{first, second} {
		c.presence(f, out, client, M{"head": float64(1), "visible": false}, true, 100)
	}
}
