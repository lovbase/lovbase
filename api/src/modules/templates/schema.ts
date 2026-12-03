// Command idempotency lives in each project's own database (`_lovbase_requests`).
const CREATED = `TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

export const templateSchema = [
  `CREATE TABLE IF NOT EXISTS lb_template_instances (
    project_id TEXT PRIMARY KEY REFERENCES lb_projects(id) ON DELETE CASCADE,
    template_id TEXT NOT NULL, version INTEGER NOT NULL, locale TEXT NOT NULL,
    user_id TEXT NOT NULL, request_id TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
    UNIQUE(user_id,request_id)
  )`,
  // Bumped whenever a template's sample data changes, so an existing demo is rebuilt from the new seed.
  `ALTER TABLE lb_template_instances ADD COLUMN seed_revision INTEGER`,
  // Templates people publish from their own apps. A snapshot of the schema and the source, never
  // the rows: what someone typed into their app is theirs, and a reviewer should not have to look
  // through it. One per app, so publishing again replaces the snapshot and goes back to review.
  `CREATE TABLE IF NOT EXISTS lb_template_categories (
    id TEXT PRIMARY KEY, name_zh TEXT NOT NULL, name_en TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0, created_at ${CREATED}
  )`,
  // The built-in templates' categories, so the gallery filters both kinds with one list.
  `INSERT INTO lb_template_categories(id,name_zh,name_en,sort) VALUES
    ('games','游戏与互动','Games & Interactive',10),('operations','运营管理','Operations',20),('commerce','商品与销售','Commerce',30),
    ('finance','财务','Finance',40),('customers','客户与服务','Customers & Service',50),
    ('teamwork','团队协作','Teamwork',60)
    ON CONFLICT (id) DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS lb_community_templates (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT REFERENCES lb_projects(id) ON DELETE SET NULL,
    app_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    category_id TEXT REFERENCES lb_template_categories(id) ON DELETE SET NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    ir TEXT NOT NULL, files TEXT NOT NULL, cover_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    featured INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0,1)),
    review_note TEXT, reviewed_by TEXT, reviewed_at TEXT,
    uses INTEGER NOT NULL DEFAULT 0,
    created_at ${CREATED}, updated_at ${CREATED}
  )`,
  // The snapshot's schema as SQLite DDL (the project's tables and indexes). Templates published
  // before projects moved to SQLite have none: their `ir` is turned into tables when remixed.
  `ALTER TABLE lb_community_templates ADD COLUMN ddl TEXT`,
  // Large file contents of a snapshot, in pieces, as app sources keep theirs
  // (api/src/modules/apps/source-store.ts): one database value has a size ceiling.
  `CREATE TABLE IF NOT EXISTS lb_community_template_parts (
    template_id TEXT NOT NULL,
    path TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (template_id, path, seq)
  )`,
  `CREATE TRIGGER IF NOT EXISTS lb_community_templates_parts_gc AFTER DELETE ON lb_community_templates
   BEGIN DELETE FROM lb_community_template_parts WHERE template_id = old.id; END`,
  `CREATE INDEX IF NOT EXISTS lb_community_templates_listing ON lb_community_templates(status, featured DESC, uses DESC)`,
  `CREATE TABLE IF NOT EXISTS lb_community_template_uses (
    user_id TEXT NOT NULL, request_id TEXT NOT NULL,
    template_id TEXT NOT NULL REFERENCES lb_community_templates(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    created_at ${CREATED},
    PRIMARY KEY(user_id, request_id)
  )`,
]
