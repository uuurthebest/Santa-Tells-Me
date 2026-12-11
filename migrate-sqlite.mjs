import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, join, resolve } from 'node:path';
import { connectPool, initialize, transaction } from './store.mjs';

const tables = {
  events: ['id','name','budget','deadline','exchange_date','closed','drawn','manager_key'],
  people: ['event_id','id','name','wish','note','access_key','revealed'],
  matches: ['event_id','giver','recipient'],
  sessions: ['key','event_id','role','person_id','expires']
};

export async function migrate(sourcePath, backupDirectory, pool) {
  if (!existsSync(sourcePath)) throw new Error('The SQLite source file was not found.');
  mkdirSync(backupDirectory,{recursive:true,mode:0o700});
  const folder = mkdtempSync(join(resolve(backupDirectory), 'snapshot-'));
  chmodSync(folder,0o700);
  const snapshotPath = join(folder,basename(sourcePath));
  const source = new DatabaseSync(sourcePath,{readOnly:true});
  try {
    await backup(source,snapshotPath);
    chmodSync(snapshotPath,0o600);
  } finally {
    source.close();
  }
  const snapshot = new DatabaseSync(snapshotPath,{readOnly:true});
  try {
    if (snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        snapshot.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('The SQLite backup did not pass integrity checks.');
    }
    await initialize(pool);
    const counts = await transaction(pool, async sql => {
      await sql.run('LOCK TABLE events, people, matches, sessions IN ACCESS EXCLUSIVE MODE');
      for (const table of Object.keys(tables)) {
        if (await sql.get('SELECT 1 FROM ' + table + ' LIMIT 1')) {
          throw new Error('The destination already contains data. Nothing was overwritten.');
        }
      }
      const counts = {};
      for (const [table, columns] of Object.entries(tables)) {
        const columnList = columns.join(',');
        const placeholders = columns.map((_, index) => '$' + (index + 1)).join(',');
        const insert = 'INSERT INTO ' + table + ' (' + columnList + ') VALUES (' + placeholders + ')';
        const rows = snapshot.prepare('SELECT ' + columnList + ' FROM ' + table + ' ORDER BY rowid');
        for (const row of rows.iterate()) await sql.run(insert,...columns.map(column=>row[column]));
        const original = snapshot.prepare('SELECT count(*) AS count FROM ' + table).get().count;
        const imported = await sql.get('SELECT count(*)::integer AS count FROM ' + table);
        if (original !== imported.count) throw new Error('The imported row count did not match the backup.');
        counts[table] = original;
      }
      return counts;
    });
    return {snapshotPath,counts};
  } catch (error) {
    console.error('SQLite backup retained at %s',snapshotPath);
    throw error;
  } finally {
    snapshot.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , sourcePath, backupDirectory] = process.argv;
  if (!sourcePath || !backupDirectory || !process.env.DATABASE_URL) {
    console.error('Set DATABASE_URL and run: node migrate-sqlite.mjs <sqlite-file> <private-backup-directory>');
    process.exitCode = 1;
  } else {
    let pool;
    try {
      pool = connectPool(process.env.DATABASE_URL);
      console.log(await migrate(sourcePath,backupDirectory,pool));
    } catch (error) {
      console.error('Migration stopped: %s',error.code ?? error.message);
      process.exitCode = 1;
    } finally {
      await pool?.end();
    }
  }
}
