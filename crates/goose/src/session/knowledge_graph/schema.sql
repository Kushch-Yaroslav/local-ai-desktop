-- Local AI Desktop, schema 20. Immutable notes keep their IDs and original parent JSON.
CREATE INDEX IF NOT EXISTS graph_kind ON graph_nodes(graph_id,kind,id);
CREATE INDEX IF NOT EXISTS graph_exact ON graph_nodes(graph_id,kind,content);
CREATE TABLE IF NOT EXISTS graph_origin(
 node INTEGER PRIMARY KEY REFERENCES graph_nodes(id) ON DELETE CASCADE,
 source TEXT NOT NULL, session TEXT, created INTEGER, explicit_links TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS graph_links(
 node INTEGER NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
 target INTEGER NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
 relation TEXT NOT NULL, PRIMARY KEY(node,target,relation));
CREATE INDEX IF NOT EXISTS graph_similarity ON graph_links(node) WHERE relation IN ('similar','semantic_topic');
CREATE INDEX IF NOT EXISTS graph_incoming ON graph_links(target,relation,node);
CREATE VIRTUAL TABLE IF NOT EXISTS graph_fts USING fts5(scope,body,category, tokenize="unicode61 tokenchars '_'");
CREATE TABLE IF NOT EXISTS graph_memory(
 graph INTEGER PRIMARY KEY REFERENCES knowledge_graphs(id) ON DELETE CASCADE,
 config TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
 cursor INTEGER NOT NULL DEFAULT 0, dimension INTEGER, error TEXT,
 consolidated INTEGER NOT NULL DEFAULT 0,
 preparation INTEGER NOT NULL DEFAULT 1, purge_until INTEGER NOT NULL DEFAULT 0,
 total INTEGER NOT NULL DEFAULT 0, latest INTEGER NOT NULL DEFAULT 0,
 indexed INTEGER NOT NULL DEFAULT 0,
 query_hash BLOB, query_vector BLOB);
CREATE TABLE IF NOT EXISTS graph_vectors(
 node INTEGER PRIMARY KEY REFERENCES graph_nodes(id) ON DELETE CASCADE,
 hash BLOB NOT NULL, vector BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS graph_bands(
 graph INTEGER NOT NULL REFERENCES knowledge_graphs(id) ON DELETE CASCADE,
 band INTEGER NOT NULL, node INTEGER NOT NULL REFERENCES graph_vectors(node) ON DELETE CASCADE,
 PRIMARY KEY(graph,band,node)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS graph_band_node ON graph_bands(node);
CREATE TRIGGER IF NOT EXISTS graph_insert AFTER INSERT ON graph_nodes BEGIN
 UPDATE graph_memory SET total=total+1,latest=new.id WHERE graph=new.graph_id;
 INSERT INTO graph_fts(rowid,scope,body,category) VALUES(new.id,new.graph_id,new.content,new.kind);
 INSERT INTO graph_links SELECT new.id,value,'part_of' FROM json_each(new.parents);
END;
CREATE TRIGGER IF NOT EXISTS graph_remove AFTER DELETE ON graph_nodes BEGIN
 DELETE FROM graph_fts WHERE rowid=old.id;
END;
INSERT INTO graph_fts(rowid,scope,body,category)
 SELECT id,graph_id,content,kind FROM graph_nodes WHERE NOT EXISTS(SELECT 1 FROM graph_fts LIMIT 1);
INSERT OR IGNORE INTO graph_links
 SELECT n.id,p.id,'legacy' FROM graph_nodes n,json_each(n.parents) j
 JOIN graph_nodes p ON p.id=j.value AND p.graph_id=n.graph_id
 WHERE NOT EXISTS(SELECT 1 FROM graph_links LIMIT 1);
CREATE TRIGGER IF NOT EXISTS graph_settings AFTER INSERT ON knowledge_graphs BEGIN
 INSERT INTO graph_memory(graph,config) VALUES(new.id,'{}');
END;
INSERT OR IGNORE INTO graph_memory(graph,config,total,latest)
 SELECT g.id,'{}',count(n.id),coalesce(max(n.id),0) FROM knowledge_graphs g
 LEFT JOIN graph_nodes n ON n.graph_id=g.id GROUP BY g.id;
CREATE VIEW IF NOT EXISTS graph_notes AS
 SELECT n.*,coalesce(o.source,'legacy') source,o.created,o.session,
 (SELECT json_group_array(json_object('target',target,'relation',relation)) FROM graph_links WHERE node=n.id AND relation NOT IN ('part_of','legacy')) links,
 (SELECT node FROM graph_links WHERE target=n.id AND relation IN ('supersedes','resolves') ORDER BY node DESC LIMIT 1) replaced
 FROM graph_nodes n LEFT JOIN graph_origin o ON o.node=n.id;
-- Extractive branch summaries retain IDs. No generated text or destructive merging.
CREATE TABLE IF NOT EXISTS graph_outline(
 branch INTEGER NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, latest INTEGER NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
 PRIMARY KEY(branch,kind));
CREATE INDEX IF NOT EXISTS graph_outline_source ON graph_outline(latest);
