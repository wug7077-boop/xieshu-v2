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
CREATE TABLE IF NOT EXISTS planning_publications(
  task TEXT NOT NULL REFERENCES planning_tasks(id), document TEXT NOT NULL, status TEXT NOT NULL,
  version INTEGER NOT NULL, pending_op_key TEXT, data TEXT NOT NULL, PRIMARY KEY(task,document)
);
CREATE TABLE IF NOT EXISTS planning_publication_issues(
  repository TEXT COLLATE NOCASE NOT NULL, number INTEGER NOT NULL, task TEXT NOT NULL, document TEXT NOT NULL,
  PRIMARY KEY(repository,number), FOREIGN KEY(task,document) REFERENCES planning_publications(task,document)
);
`;

export function planningStore(db) {
  const decode = row => row && JSON.parse(row.data);
  const task = id => decode(db.prepare('SELECT data FROM planning_tasks WHERE id=?').get(id));
  const changes = id => db.prepare('SELECT updated FROM planning_tasks WHERE id=?').get(id)?.updated;
  return {
    task, changes,
    publication:(task,id)=>decode(db.prepare('SELECT data FROM planning_publications WHERE task=? AND document=?').get(task,id)),
    pendingPublications:()=>db.prepare("SELECT task,document FROM planning_publications WHERE status IN ('publishing','waiting')").all(),
    pendingIssueWrites:repo=>db.prepare(`SELECT data FROM planning_publications
      WHERE pending_op_key IS NOT NULL AND json_extract(data,'$.manifest.repository')=?`).all(repo)
      .map(decode).filter(p=>p.steps.some(s=>s.kind==='issue' && s.op===p.pending_op_key)),
    issueOwner:(repo,n)=>db.prepare('SELECT task,document FROM planning_publication_issues WHERE repository=? AND number=?').get(repo,n),
    claimIssue(repo,n,task,id) {
      db.prepare('INSERT INTO planning_publication_issues VALUES(?,?,?,?) ON CONFLICT DO NOTHING').run(repo,n,task,id);
    },
    savePublication(row) {
      const {manifest:{task,id},version,status,pending_op_key}=row;
      const data=JSON.stringify({...row,version:version+1});
      const result=version===0
        ? db.prepare('INSERT INTO planning_publications VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING')
          .run(task,id,status,1,pending_op_key??null,data)
        : db.prepare('UPDATE planning_publications SET status=?,version=?,pending_op_key=?,data=? WHERE task=? AND document=? AND version=?')
          .run(status,version+1,pending_op_key??null,data,task,id,version);
      return result.changes===1;
    },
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
    entryReceipt:key=>db.prepare('SELECT task,digest FROM planning_operations WHERE op_key=?').get(key),
    receipt(task, key) {
      const found = db.prepare('SELECT digest,result FROM planning_operations WHERE task=? AND op_key=?').get(task,key);
      return found && {digest:found.digest, result:JSON.parse(found.result)};
    },
    record(task, key, digest, result) {
      db.prepare('INSERT INTO planning_operations VALUES(?,?,?,?)').run(task,key,digest,JSON.stringify(result));
    },
  };
}
