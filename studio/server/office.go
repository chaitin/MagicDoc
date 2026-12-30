package main

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/golang-jwt/jwt/v5"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

func dsSecret(name string) []byte {
	data, e := os.ReadFile(env("STUDIO_DS_CONFIG", "/etc/euro-office/documentserver/local.json"))
	check(e)
	var config M
	check(json.Unmarshal(data, &config))
	for _, k := range []string{"services", "CoAuthoring", "secret", name} {
		config = obj(config[k])
	}
	s := stringOf(config["string"])
	allow(s != "")
	return []byte(s)
}
func signedClaims(value string, key []byte) jwt.MapClaims {
	t, e := jwt.Parse(value, func(t *jwt.Token) (any, error) { return key, nil }, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	allow(e == nil && t.Valid)
	return t.Claims.(jwt.MapClaims)
}
func (c *request) nativeFile(q url.Values) *file {
	for k, v := range q {
		allow(len(v) == 1 && (k == "fileName" || k == "lang" || k == "mode"))
	}
	mode := q.Get("mode")
	allow(mode == "" || mode == "view" || mode == "edit" || mode == "review")
	name := q.Get("fileName")
	allow(storageRE.MatchString(name))
	var key string
	allow(exists(c.row("SELECT id FROM files WHERE storage_name=$1", name).Scan(&key)))
	f := c.file(key, false)
	allow(f.role != "")
	return f
}

// Archived Example originals must not be served or edited after cutover.
func (c *request) legacyOnly(name string) {
	if !storageRE.MatchString(name) {
		return
	}
	var managed bool
	query := c.db.QueryRowContext
	if c.tx != nil {
		query = c.tx.QueryRowContext
	}
	check(query(c.r.Context(), "SELECT EXISTS(SELECT FROM files f JOIN office_objects a ON a.doc=f.id AND a.slot='current' WHERE f.storage_name=$1)", name).Scan(&managed))
	allow(!managed)
}
func (c *request) native() M {
	u, e := url.ParseRequestURI(c.r.Header.Get("X-MagicDoc-Original"))
	allow(e == nil)
	if u.Path == "/example/upload" {
		allow(c.uid != "" && c.r.Header.Get("Origin") == c.auth.origin && u.RawQuery == "")
		return M{}
	}
	allow(strings.ReplaceAll(u.Path, "//", "/") == "/example/download")
	q, e := url.ParseQuery(u.RawQuery)
	allow(e == nil)
	// Only the local document converter can retrieve the source without a browser session.
	client := c.r.Header.Get("X-MagicDoc-Client")
	if (client == "127.0.0.1" || client == "::1") && q.Has("useraddress") && storageRE.MatchString(q.Get("fileName")) {
		c.legacyOnly(q.Get("fileName"))
		return M{}
	}
	f := c.nativeFile(q)
	found(f.officeKey == "")
	allow(f.perm(f.Download))
	bucket := c.officeBucket(f.storage)
	allow(bucket != "")
	c.w.Header().Set("X-Office-Bucket", bucket)
	return M{}
}
func (c *request) editor() any {
	allow(!c.post)
	q, e := url.ParseQuery(c.r.URL.RawQuery)
	valid(e == nil)
	var f *file
	bucket := c.r.Header.Get("X-Forwarded-For")
	if c.auth == nil {
		if officePreviewOnly(q.Get("fileName")) {
			allow(len(q["fileName"]) == 1)
			f = &file{storage: q.Get("fileName")}
		}
		c.legacyOnly(q.Get("fileName"))
	} else {
		f = c.nativeFile(q)
		found(f.officeKey == "")
		allow(officePreviewOnly(f.storage) || f.editable() || q.Get("mode") == "view")
		bucket = c.officeBucket(f.storage)
		found(bucket != "")
	}
	if f != nil && officePreviewOnly(f.storage) {
		q.Set("mode", "view")
	}
	data := c.editorHTML(c.r.Context(), q, bucket)
	if f != nil {
		cfg, start, end := c.restrictConfig(data, f)
		data = bytes.Join([][]byte{data[:start], []byte(encode(cfg)), data[end:]}, nil)
		c.closeDraft(f, q.Get("mode"))
	}
	c.after = func() { c.w.Header().Set("Content-Type", "text/html; charset=utf-8"); c.w.Write(data) }
	return nil
}

func (c *request) closeDraft(f *file, mode string) {
	if c.auth != nil && f.editable() && mode != "view" {
		c.exec("DELETE FROM office_drafts WHERE doc=$1", f.id)
	}
}

// Office originals remain read-only regardless of the user's file management
// rights. PDF keeps its explicit edit mode. Visio is always a preview.
func officePreviewOnly(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".docx", ".xlsx", ".pptx":
		return true
	}
	return false
}

func (f *file) officeMode(requested string) string {
	if filepath.Ext(f.storage) == ".pdf" && requested == "edit" && f.editable() {
		return "edit"
	}
	return "view"
}

func (c *request) bootstrapOffice(f *file, bucket, requested string) M {
	if f.officeKey != "" {
		return c.storedOfficeConfig(f, requested)
	}
	mode := f.officeMode(requested)
	q := url.Values{"fileName": {f.storage}, "lang": {"zh"}}
	if mode != "edit" {
		q.Set("mode", mode)
	}
	// Only the local example request and config verification are optional.
	// On failure the client uses /example/editor with its own permission checks.
	var cfg M
	if !optional(func() {
		ctx, cancel := context.WithTimeout(c.r.Context(), 2*time.Second)
		defer cancel()
		data := c.editorHTML(ctx, q, bucket)
		cfg, _, _ = c.restrictConfig(data, f)
	}) {
		return nil
	}
	c.closeDraft(f, mode)
	return M{"config": cfg, "mode": mode}
}

var officeClient = &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (c *request) editorHTML(ctx context.Context, q url.Values, bucket string) []byte {
	r, e := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:3000/editor?"+q.Encode(), nil)
	check(e)
	for _, k := range []string{"X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Path", "User-Agent", "Accept-Language"} {
		r.Header.Set(k, c.r.Header.Get(k))
	}
	r.Header.Set("X-Forwarded-For", bucket)
	res, e := officeClient.Do(r)
	check(e)
	defer res.Body.Close()
	found(res.StatusCode == 200)
	data, e := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	check(e)
	return data
}

// Only rewrite a verified config from the local, pinned DocumentServer example.
// Never sign JSON supplied by a browser. Set both SDK and signed permissions.
func (c *request) restrictConfig(data []byte, f *file) (M, int, int) {
	index := bytes.Index(data, []byte("config = {"))
	found(index >= 0)
	start := index + len("config = ")
	dec := json.NewDecoder(bytes.NewReader(data[start:]))
	var cfg M
	check(dec.Decode(&cfg))
	end := start + int(dec.InputOffset())
	key := dsSecret("browser")
	claims := signedClaims(str(cfg["token"]), key)
	doc, editor := obj(claims["document"]), obj(claims["editorConfig"])
	allow(doc["title"] == f.storage)
	perm := obj(doc["permissions"])
	if c.auth != nil {
		rights := f.rights()
		for _, k := range []string{"copy", "download", "print"} {
			perm[k] = rights[k] == true && perm[k] != false
		}
		name, uid := c.name, c.uid
		if uid == "" {
			name = "访客"
			uid = "guest-" + id()
		}
		editor["user"] = M{"id": uid, "name": name, "image": c.avatar}
	}
	if officePreviewOnly(f.storage) || !f.editable() {
		for _, k := range []string{"edit", "review", "comment", "fillForms", "modifyContentControl", "protect", "modifyFilter"} {
			perm[k] = false
		}
		doc["permissions"] = perm
		editor["mode"] = "view"
		delete(editor, "callbackUrl")
		delete(editor, "coEditing")
	}
	cfg["document"] = doc
	cfg["editorConfig"] = editor
	value, e := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(key)
	check(e)
	cfg["token"] = value
	return cfg, start, end
}

var mediaName = regexp.MustCompile(`^/slide-media/([a-zA-Z0-9_-]+)\.(mp3|mp4)$`)
var cacheName = regexp.MustCompile(`^[a-zA-Z0-9_.=-]{1,240}$`)

func (c *request) media() {
	bearer, ok := strings.CutPrefix(c.r.Header.Get("Authorization"), "Bearer ")
	allow(ok)
	claims := signedClaims(bearer, dsSecret("session"))
	doc, editor := obj(claims["document"]), obj(claims["editorConfig"])
	key := str(doc["key"])
	allow(cacheName.MatchString(key) && key != "." && key != ".." && editor["ds_isCloseCoAuthoring"] == false && editor["ds_sessionTimeConnect"] != nil)
	m := mediaName.FindStringSubmatch(c.r.URL.Path)
	valid(m != nil)
	base := "/var/lib/euro-office/documentserver/App_Data/cache/files/data/" + key + "/media/"
	stem, ext := m[1], m[2]
	if !c.post {
		c.w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeFile(c.w, c.r, base+stem+"."+ext)
		return
	}
	allow(obj(doc["permissions"])["edit"] == true && editor["mode"] != "view")
	valid(docID.MatchString(stem))
	n := c.r.ContentLength
	if n < 12 || n > 100<<20 {
		fail(413, "媒体文件须在 100 MiB 以内")
	}
	head := make([]byte, 12)
	_, e := io.ReadFull(c.r.Body, head)
	check(e)
	if ext == "mp4" && string(head[4:8]) != "ftyp" || ext == "mp3" && string(head[:3]) != "ID3" && !(head[0] == 255 && head[1]&224 == 224) {
		fail(415, "请选择 MP4 视频或 MP3 音频")
	}
	tmp, e := os.CreateTemp(base, ".media")
	check(e)
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	_, e = tmp.Write(head)
	check(e)
	_, e = io.CopyN(tmp, c.r.Body, n-12)
	check(e)
	check(tmp.Close())
	preview := "display8image" + stem + ".png"
	target := "display8image" + stem + "." + ext
	if e = os.Link(base+stem+".png", base+preview); e != nil {
		if os.IsNotExist(e) {
			fail(404, "找不到预览")
		}
		fail(409, "预览已关联媒体")
	}
	if e = os.Link(tmp.Name(), base+target); e != nil {
		os.Remove(base + preview)
		fail(409, "媒体已存在")
	}
	respond(c.w, 201, M{"name": filepath.Base(target), "preview": preview})
}
