import Database from "better-sqlite3";

const db = new Database(":memory:");
db.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
db.prepare("INSERT INTO t VALUES (?)").run("hello world");
const row = db.prepare("SELECT * FROM t WHERE t MATCH 'hello'").get();
console.log("better-sqlite3 OK, FTS5 OK, match:", JSON.stringify(row));
