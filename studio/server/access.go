package main

import "strings"

// Resolve group candidates before taking a document write lock. The actual ACL
// is always read again inside the file transaction with the verified principals.
func (c *request) prepareAccess(path string) {
	if c.auth == nil || c.uid == "" || !c.auth.directory {
		return
	}
	var key string
	switch path {
	case "/personal/access-requests":
		if c.post {
			_, key, _ = strings.Cut(str(c.body["key"]), ":")
			break
		}
		c.inboxAccess()
		return
	case "/personal/state":
		c.listAccess()
		return
	case "/", "/rich/", "/office/", "/knowledge/":
		if !c.post {
			c.listAccess()
		} else if (path == "/rich/" || path == "/") && docID.MatchString(str(c.body["copyFrom"])) {
			c.documentAccess(str(c.body["copyFrom"]))
		}
		return
	default:
		if doc, _, ok := parseAttachmentPath(path); ok {
			key = doc
		} else if doc, ok := parseMentionPath(path); ok {
			key = doc
		} else {
			_, key, _ = strings.Cut(path, "/")
			if strings.HasPrefix(key, "personal/share/") {
				_, key, _ = strings.Cut(key, ":")
			} else if strings.Contains(key, "/") {
				_, key, _ = strings.Cut(key, "/")
			}
		}
	}
	if docID.MatchString(key) {
		c.documentAccess(key)
	}
}

// The catalog views expand folder_tree for every folder. For a single
// document, walk only its ancestors once, in the same snapshot as the file.
// Keep the rules in sync with folder_access and effective_grants (schema.sql).
// A restriction stops ordinary inheritance but never hides a library manager,
// a trashed ancestor or a mandatory space membership.
const documentScope = `WITH RECURSIVE
 target AS MATERIALIZED (
   SELECT id,kind,file_key,name,icon,storage_name,version,created,updated_at,
          node,deleted_at,owner_id,creator_id FROM files WHERE id=$1
 ),
 path(node,inherit) AS (
   SELECT o.node,true FROM target f JOIN folder_owners o ON o.node=f.node
   UNION
   SELECT n.parent,p.inherit AND r.node IS NULL FROM path p
   JOIN knowledge_nodes n ON n.id=p.node LEFT JOIN restricted_nodes r ON r.node=p.node
   WHERE n.parent IS NOT NULL
 ),
 library AS (SELECT r.* FROM path JOIN knowledge_roots r USING(node)),
 scoped AS (
   SELECT f.id,f.kind,f.file_key,f.name,f.icon,f.storage_name,f.version,f.created,f.updated_at,
          f.node,f.deleted_at,coalesce(l.owner_id,f.owner_id) AS owner_id,f.creator_id,l.node AS library_id
   FROM target f LEFT JOIN library l ON true
 ),
 spaces AS (
   SELECT 'group:'||s.issuer||'|'||s.group_id AS principal,p.inherit
   FROM path p JOIN doc_spaces s ON s.root=p.node
 ),
 inherited AS (
   SELECT g.principal,g.role FROM path p JOIN folder_grants g USING(node)
   WHERE p.inherit AND g.role<>'admin'
   UNION ALL SELECT principal,'editor' FROM spaces WHERE inherit
   UNION ALL SELECT o.owner_id,'editor' FROM path p JOIN folder_owners o USING(node)
   WHERE p.inherit AND NOT EXISTS(SELECT FROM library)
 ),
 managers AS (SELECT m.principal FROM library JOIN knowledge_managers m USING(node)),
 grants AS (
   SELECT g.principal,g.role FROM target JOIN file_grants g USING(file_key)
   UNION ALL SELECT principal,'admin' FROM managers
   UNION ALL SELECT principal,role FROM inherited
   WHERE NOT EXISTS(SELECT FROM target JOIN restricted_files USING(file_key))
 )
`

func (c *request) documentAccess(key string) {
	if c.auth == nil || c.uid == "" || !c.auth.directory || c.prepared == key {
		return
	}
	c.prepared = key
	query := c.db.QueryContext
	if c.tx != nil {
		query = c.tx.QueryContext
	}
	rows, err := query(c.r.Context(), documentScope+`
 SELECT g.principal FROM scoped f CROSS JOIN grants g
 LEFT JOIN file_grants u ON u.file_key=f.file_key AND u.principal=$2
 WHERE f.owner_id<>$2 AND g.principal LIKE 'group:%'
 AND (u.role IS NULL OR g.role < u.role)
 UNION SELECT principal FROM spaces`, key, c.uid)
	check(err)
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var principal string
		check(rows.Scan(&principal))
		if id, ok := strings.CutPrefix(principal, "group:"+c.auth.issuer+"|"); ok && id != "" {
			ids = append(ids, id)
		}
	}
	check(rows.Err())
	rows.Close()
	c.verifyGroups(ids)
}

func (c *request) listAccess() {
	if c.auth == nil || c.uid == "" || !c.auth.directory || c.prepared == "*" {
		return
	}
	c.prepared = "*"
	// A directory snapshot can narrow the search but cannot confer access.
	if strings.HasPrefix(c.r.URL.Path, "/openapi/") {
		return
	}
	ids := c.groupIDs()
	if len(ids) == 0 {
		return
	}
	prefix := "group:" + c.auth.issuer + "|"
	candidates := make([]string, 0, len(ids))
	for _, id := range ids {
		candidates = append(candidates, prefix+id)
	}
	query := c.db.QueryContext
	if c.tx != nil {
		query = c.tx.QueryContext
	}
	rows, err := query(c.r.Context(), `SELECT principal FROM effective_grants WHERE principal=ANY($1) UNION SELECT principal FROM folder_access WHERE principal=ANY($1) UNION SELECT principal FROM space_nodes WHERE principal=ANY($1)`, candidates)
	check(err)
	defer rows.Close()
	var granted []string
	for rows.Next() {
		var k string
		check(rows.Scan(&k))
		granted = append(granted, strings.TrimPrefix(k, prefix))
	}
	check(rows.Err())
	rows.Close()
	c.verifyGroups(granted)
}

func (c *request) verifyGroups(ids []string) {
	if len(ids) == 0 {
		return
	}
	keys := make([]checkKey, 0, len(ids))
	for _, id := range ids {
		k := c.identity
		k.Group = id
		keys = append(keys, k)
	}
	if c.verified == nil {
		c.verified = map[string]checkKey{}
	}
	matches := c.groupQueue().lookup(c.r.Context(), c.auth, keys)
	for _, k := range keys {
		if _, ok := matches[k]; !ok {
			if c.identity.TokenID != "" {
				fail(503, "delegation_unavailable")
			}
			// Background messages must distinguish a transient lookup
			// failure from an authoritative "not a member" response.
			c.groupsUnavailable = true
		}
	}
	for k, r := range matches {
		if r.allowed {
			c.verified["group:"+c.auth.issuer+"|"+k.Group] = k
		}
	}
}

// A response or write may have waited on a lock or a remote API. Never commit
// on the strength of an expired lease or one invalidated during the request.
func (c *request) checkAccess() {
	if c.uid == "" || c.auth == nil {
		return
	}
	if !c.liveSession() {
		fail(503, "登录状态已变化，请重试")
	}
	for _, k := range c.verified {
		if !c.groupQueue().current(k) {
			fail(503, "群权限已变化，请重试")
		}
	}
}
func (q *checkQueue) current(k checkKey) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	e := q.entries[k]
	return e != nil && e.allowed && e.fresh(now())
}
