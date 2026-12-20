// 长期任务和文档是业务数据，与交付运行的内核表分开。
export const planningSchema = `
CREATE TABLE IF NOT EXISTS planning_tasks(
  id TEXT PRIMARY KEY, repository TEXT NOT NULL, issue INTEGER, session TEXT UNIQUE,
  updated INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(repository,issue)
);
CREATE TABLE IF NOT EXISTS planning_messages(
  seq INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES planning_tasks(id),
  role TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS planning_messages_task ON planning_messages(task,seq);
CREATE TABLE IF NOT EXISTS planning_revisions(
  task TEXT NOT NULL REFERENCES planning_tasks(id), document TEXT NOT NULL, revision INTEGER NOT NULL,
  body TEXT NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(task,document,revision)
);
CREATE TABLE IF NOT EXISTS planning_operations(
  task TEXT NOT NULL REFERENCES planning_tasks(id), op_key TEXT NOT NULL, digest TEXT NOT NULL,
  result TEXT NOT NULL, PRIMARY KEY(task,op_key)
);
`;

export function planningStore(db) {
  const decode = row => row && JSON.parse(row.data);
  const task = id => decode(db.prepare('SELECT data FROM planning_tasks WHERE id=?').get(id));
  const changes = id => db.prepare('SELECT updated FROM planning_tasks WHERE id=?').get(id)?.updated;
  return {
    task, changes,
    bySession: session => decode(db.prepare('SELECT data FROM planning_tasks WHERE session=?').get(session)),
    byIssue: (repository, issue) => decode(db.prepare('SELECT data FROM planning_tasks WHERE repository=? AND issue=?').get(repository, issue)),
    list: repository => db.prepare('SELECT data FROM planning_tasks WHERE repository=? ORDER BY updated DESC').all(repository).map(decode),
    save(row) {
      row.updated = Math.max(Date.now(), (changes(row.id) ?? 0) + 1);
      db.prepare(`INSERT INTO planning_tasks VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET session=excluded.session,updated=excluded.updated,data=excluded.data`)
        .run(row.id, row.repository, row.issue ?? null, row.session ?? null, row.updated, JSON.stringify(row));
    },
    message(task, role, text) {
      return db.prepare('INSERT INTO planning_messages(task,role,body,created) VALUES(?,?,?,?)')
        .run(task,role,text,Date.now()).lastInsertRowid;
    },
    messages(task, after = 0) {
      return db.prepare('SELECT seq,role,body AS text,created FROM planning_messages WHERE task=? AND seq>? ORDER BY seq').all(task,after);
    },
    source(task, seq) {
      return db.prepare('SELECT seq,role,body AS text FROM planning_messages WHERE task=? AND seq=?').get(task,seq);
    },
    revision(task, name, number) {
      const row = db.prepare('SELECT body,metadata FROM planning_revisions WHERE task=? AND document=? AND revision=?').get(task,name,number);
      return row && {revision:number, text:row.body, ...JSON.parse(row.metadata)};
    },
    append(task, name, number, text, metadata) {
      db.prepare('INSERT INTO planning_revisions VALUES(?,?,?,?,?)').run(task,name,number,text,JSON.stringify(metadata));
    },
    receipt(task, key) {
      const found = db.prepare('SELECT digest,result FROM planning_operations WHERE task=? AND op_key=?').get(task,key);
      return found && {digest:found.digest, result:JSON.parse(found.result)};
    },
    record(task, key, digest, result) {
      db.prepare('INSERT INTO planning_operations VALUES(?,?,?,?)').run(task,key,digest,JSON.stringify(result));
    },
  };
}
