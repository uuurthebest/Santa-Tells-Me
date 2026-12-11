import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomInt, createHash } from 'node:crypto';

export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const token = () => randomBytes(32).toString('base64url');
const id = () => randomBytes(12).toString('hex');
const digest = value => createHash('sha256').update(value).digest('hex');

function field(data, key, label, max, required = true) {
  const value = typeof data[key] === 'string' ? data[key].trim() : '';
  if ((required && !value) || [...value].length > max) throw new Problem(400, 'Check ' + label + '.');
  return value;
}

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, budget TEXT NOT NULL,
      deadline TEXT NOT NULL, exchange_date TEXT NOT NULL,
      closed INTEGER NOT NULL DEFAULT 0, drawn INTEGER NOT NULL DEFAULT 0,
      manager_key TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS people (
      event_id TEXT NOT NULL REFERENCES events(id), id TEXT NOT NULL,
      name TEXT NOT NULL, wish TEXT NOT NULL, note TEXT NOT NULL,
      access_key TEXT NOT NULL UNIQUE, revealed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (event_id,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS matches (
      event_id TEXT NOT NULL, giver TEXT NOT NULL, recipient TEXT NOT NULL,
      PRIMARY KEY (event_id,giver), UNIQUE (event_id,recipient),
      CHECK (giver <> recipient),
      FOREIGN KEY (event_id,giver) REFERENCES people(event_id,id),
      FOREIGN KEY (event_id,recipient) REFERENCES people(event_id,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id),
      role TEXT NOT NULL CHECK(role IN ('manager','person')), person_id TEXT,
      expires INTEGER NOT NULL,
      FOREIGN KEY(event_id,person_id) REFERENCES people(event_id,id) ON DELETE CASCADE
    ) STRICT;
  `);
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function event(eventId) {
    const record = get('SELECT id,name,budget,deadline,exchange_date,closed,drawn FROM events WHERE id = ?', eventId);
    if (!record) throw new Problem(404, 'This event could not be found.');
    return { ...record, closed: !!record.closed || Date.parse(record.deadline) <= Date.now(), drawn: !!record.drawn };
  }

  function session(eventId, role, key) {
    if (!key || !/^[\w-]{43}$/.test(key)) return null;
    return get('SELECT person_id FROM sessions WHERE key=? AND event_id=? AND role=? AND expires>?', digest(key), eventId, role, Date.now()) ?? null;
  }

  function createSession(eventId, role, personId = null) {
    const key = token();
    run('DELETE FROM sessions WHERE expires <= ?', Date.now());
    run('INSERT INTO sessions VALUES (?,?,?,?,?)', digest(key), eventId, role, personId, Date.now() + 30 * 86400000);
    return key;
  }

  function requireRole(eventId, role, key) {
    const auth = session(eventId, role, key);
    if (!auth) throw new Problem(403, 'Open your private access link first.');
    return auth;
  }

  function settings(data) {
    const name = field(data, 'name', 'the event name', 80);
    const budget = field(data, 'budget', 'the gift budget', 48);
    const deadline = field(data, 'deadline', 'the sign-up deadline', 30);
    const exchange = field(data, 'exchange', 'the gift exchange date', 10);
    const date = new Date(exchange);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exchange) || !Number.isFinite(+date) ||
        date.toISOString().slice(0, 10) !== exchange ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(deadline) ||
        !Number.isFinite(Date.parse(deadline))) throw new Problem(400, 'Check the event dates.');
    return [name, budget, deadline, exchange];
  }

  const letter = data => [
    field(data, 'name', 'your name', 60),
    field(data, 'wish', 'your Christmas wish', 500),
    field(data, 'note', 'your note', 500, false)
  ];

  return {
    close: () => db.close(),
    create(data) {
      const values = settings(data);
      if (Date.parse(values[2]) <= Date.now()) throw new Problem(400, 'Choose a future sign-up deadline.');
      return transaction(() => {
        const eventId = id(), access = token();
        run('INSERT INTO events (id,name,budget,deadline,exchange_date,manager_key) VALUES (?,?,?,?,?,?)', eventId, ...values, digest(access));
        return { eventId, access, session: createSession(eventId, 'manager') };
      });
    },
    exchange(eventId, data) {
      const role = data.role;
      if (!['manager', 'person'].includes(role) || typeof data.access !== 'string' || !/^[\w-]{43}$/.test(data.access)) {
        throw new Problem(403, 'This private link is invalid.');
      }
      return transaction(() => {
        const key = digest(data.access);
        const match = role === 'manager'
          ? get('SELECT id FROM events WHERE id=? AND manager_key=?', eventId, key)
          : get('SELECT id FROM people WHERE event_id=? AND access_key=?', eventId, key);
        if (!match) throw new Problem(403, 'This private link is invalid or has been revoked.');
        return { role, session: createSession(eventId, role, role === 'person' ? match.id : null) };
      });
    },
    read(eventId, keys) {
      const info = event(eventId);
      const manager = !!session(eventId, 'manager', keys.manager);
      const person = session(eventId, 'person', keys.person);
      if (!manager && !person) return { event: info, manager, me: null };
      const roster = all('SELECT id,name,1 AS submitted FROM people WHERE event_id=? ORDER BY rowid', eventId);
      const me = person && get('SELECT name,wish,note,revealed FROM people WHERE event_id=? AND id=?', eventId, person.person_id);
      return { event: info, manager, me, roster };
    },
    join(eventId, data, key) {
      const values = letter(data);
      return transaction(() => {
        const info = event(eventId);
        if (info.closed || info.drawn) throw new Problem(409, 'Sign-ups are closed.');
        if (session(eventId, 'person', key)) throw new Problem(409, 'You already have a wish in this event.');
        if (get('SELECT count(*) AS count FROM people WHERE event_id=?', eventId).count >= 200) {
          throw new Problem(409, 'This event has reached 200 participants.');
        }
        const personId = id(), access = token();
        run('INSERT INTO people (event_id,id,name,wish,note,access_key) VALUES (?,?,?,?,?,?)', eventId, personId, ...values, digest(access));
        return { access, session: createSession(eventId, 'person', personId) };
      });
    },
    edit(eventId, data, key) {
      const values = letter(data);
      return transaction(() => {
        const person = requireRole(eventId, 'person', key);
        if (event(eventId).drawn) throw new Problem(409, 'Wishes are locked after the draw.');
        run('UPDATE people SET name=?,wish=?,note=? WHERE event_id=? AND id=?', ...values, eventId, person.person_id);
        return {};
      });
    },
    manage(eventId, action, data, key) {
      return transaction(() => {
        requireRole(eventId, 'manager', key);
        const info = event(eventId);
        if (info.drawn) throw new Problem(409, 'The draw has already been saved.');
        if (action === 'close') run('UPDATE events SET closed=1 WHERE id=?', eventId);
        if (action === 'settings') {
          run('UPDATE events SET name=?,budget=?,deadline=?,exchange_date=? WHERE id=?', ...settings(data), eventId);
        }
        if (action === 'remove') {
          const removed = run('DELETE FROM people WHERE event_id=? AND id=?', eventId, String(data.id ?? ''));
          if (!removed.changes) throw new Problem(404, 'Participant not found.');
        }
        if (action === 'draw') {
          const givers = all('SELECT id FROM people WHERE event_id=?', eventId).map(person => person.id);
          if (givers.length < 2) throw new Problem(409, 'At least two participants are needed.');
          const recipients = givers.slice();
          do {
            for (let i = recipients.length - 1; i > 0; i--) {
              const j = randomInt(i + 1);
              [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
            }
          } while (recipients.some((recipient, i) => recipient === givers[i]));
          givers.forEach((giver, i) => run('INSERT INTO matches VALUES (?,?,?)', eventId, giver, recipients[i]));
          run('UPDATE events SET closed=1, drawn=1 WHERE id=?', eventId);
        }
        return {};
      });
    },
    result(eventId, key, reveal = false) {
      return transaction(() => {
        const person = requireRole(eventId, 'person', key);
        const own = get('SELECT revealed FROM people WHERE event_id=? AND id=?', eventId, person.person_id);
        if (!reveal && !own.revealed) throw new Problem(409, 'Open your gift first.');
        const result = get(`
          SELECT p.name,p.wish,p.note FROM matches m
          JOIN people p ON p.event_id=m.event_id AND p.id=m.recipient
          WHERE m.event_id=? AND m.giver=?`, eventId, person.person_id);
        if (!result) throw new Problem(409, 'The draw is not ready yet.');
        if (reveal && !own.revealed) run('UPDATE people SET revealed=1 WHERE event_id=? AND id=?', eventId, person.person_id);
        return result;
      });
    }
  };
}
