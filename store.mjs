import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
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


const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export function connectPool(connectionString, { local = false } = {}) {
  if (!connectionString) throw new Error('Set DATABASE_URL to the Supabase PostgreSQL connection string.');
  const url = new URL(connectionString);
  if (!['postgresql:', 'postgres:'].includes(url.protocol)) throw new Error('DATABASE_URL must be a PostgreSQL URI.');
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl', 'uselibpqcompat']) url.searchParams.delete(key);
  const rootCertificate = process.env.DATABASE_CA_CERT?.replaceAll('\\n', '\n');
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: local ? false : { rejectUnauthorized: true, ...(rootCertificate ? { ca: rootCertificate } : {}) },
    max: 5, connectionTimeoutMillis: 12000, idleTimeoutMillis: 20000
  });
  pool.on('error', error => console.error('Idle database connection lost:', error.code ?? error.name));
  return pool;
}

export async function transaction(pool, action, options = '') {
  const client = await pool.connect();
  let unusable = false;
  try {
    await client.query('BEGIN ' + options);
    await client.query('SET LOCAL search_path TO santa_private, pg_catalog');
    const sql = {
      run: (query, ...params) => client.query(query, params),
      get: async (query, ...params) => (await client.query(query, params)).rows[0],
      all: async (query, ...params) => (await client.query(query, params)).rows
    };
    const result = await action(sql);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch { unusable = true; }
    throw error;
  } finally {
    client.release(unusable);
  }
}

export async function initialize(pool) {
  await transaction(pool, async sql => {
    await sql.run('SELECT pg_advisory_xact_lock(1290929602)');
    await sql.run(schema);
  });
}

export function openStore(pool) {
  async function event(sql, eventId, lock = false) {
    const record = await sql.get('SELECT id,name,budget,deadline,exchange_date,closed,drawn FROM events WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), eventId);
    if (!record) throw new Problem(404, 'This event could not be found.');
    return { ...record, closed: !!record.closed || Date.parse(record.deadline) <= Date.now(), drawn: !!record.drawn };
  }

  async function session(sql, eventId, role, key) {
    if (!key || !/^[\w-]{43}$/.test(key)) return null;
    return await sql.get('SELECT person_id FROM sessions WHERE key=$1 AND event_id=$2 AND role=$3 AND expires>$4', digest(key), eventId, role, Date.now()) ?? null;
  }

  async function createSession(sql, eventId, role, personId = null) {
    const key = token();
    await sql.run('DELETE FROM sessions WHERE event_id=$1 AND expires <= $2', eventId, Date.now());
    await sql.run('INSERT INTO sessions VALUES ($1,$2,$3,$4,$5)', digest(key), eventId, role, personId, Date.now() + 30 * 86400000);
    return key;
  }

  async function requireRole(sql, eventId, role, key) {
    const auth = await session(sql, eventId, role, key);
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
    close: () => pool.end(),
    create(data) {
      const values = settings(data);
      if (Date.parse(values[2]) <= Date.now()) throw new Problem(400, 'Choose a future sign-up deadline.');
      return transaction(pool, async sql => {
        const eventId = id(), access = token();
        await sql.run('INSERT INTO events (id,name,budget,deadline,exchange_date,manager_key) VALUES ($1,$2,$3,$4,$5,$6)', eventId, ...values, digest(access));
        return { eventId, access, session: await createSession(sql, eventId, 'manager') };
      });
    },
    exchange(eventId, data) {
      const role = data.role;
      if (!['manager', 'person'].includes(role) || typeof data.access !== 'string' || !/^[\w-]{43}$/.test(data.access)) {
        throw new Problem(403, 'This private link is invalid.');
      }
      return transaction(pool, async sql => {
        await event(sql, eventId, true);
        const key = digest(data.access);
        const match = role === 'manager'
          ? await sql.get('SELECT id FROM events WHERE id=$1 AND manager_key=$2', eventId, key)
          : await sql.get('SELECT id FROM people WHERE event_id=$1 AND access_key=$2', eventId, key);
        if (!match) throw new Problem(403, 'This private link is invalid or has been revoked.');
        return { role, session: await createSession(sql, eventId, role, role === 'person' ? match.id : null) };
      });
    },
    invitation(data) {
      return transaction(pool, async sql => {
        const code = typeof data.code === 'string' ? data.code.trim().toUpperCase().replace(/[ -]/g, '') : '';
        if (!/^[A-F0-9]{16}$/.test(code)) throw new Problem(404, 'Invitation code not found.');
        const row = await sql.get('SELECT id FROM events WHERE invite_code=$1', code);
        if (!row) throw new Problem(404, 'Invitation code not found.');
        return { event: await event(sql, row.id) };
      }, 'READ ONLY');
    },
    organizer(eventId, key) {
      return transaction(pool, async sql => {
        await requireRole(sql, eventId, 'manager', key);
        const info = await event(sql, eventId);
        const row = await sql.get('SELECT invite_code FROM events WHERE id=$1', eventId);
        return { ...info, inviteCode: row.invite_code };
      }, 'READ ONLY');
    },
    participant(eventId, key) {
      return transaction(pool, async sql => {
        await requireRole(sql, eventId, 'person', key);
        return event(sql, eventId);
      }, 'READ ONLY');
    },
    read(eventId, keys) {
      return transaction(pool, async sql => {
        const info = await event(sql, eventId);
        const manager = !!await session(sql, eventId, 'manager', keys.manager);
        const person = await session(sql, eventId, 'person', keys.person);
        if (!manager && !person) return { event: info, manager, me: null };
        const roster = await sql.all('SELECT id,name,1 AS submitted FROM people WHERE event_id=$1 ORDER BY sort_order', eventId);
        const me = person && await sql.get('SELECT name,wish,note,revealed FROM people WHERE event_id=$1 AND id=$2', eventId, person.person_id);
        return { event: info, manager, me, roster };
      }, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
    },
    join(eventId, data, key, managerKey) {
      const values = letter(data);
      return transaction(pool, async sql => {
        const info = await event(sql, eventId, true);
        if (info.closed || info.drawn) throw new Problem(409, 'Sign-ups are closed.');
        const code = typeof data.code === 'string' ? data.code.trim().toUpperCase().replace(/[ -]/g, '') : '';
        const invite = code && await sql.get('SELECT 1 FROM events WHERE id=$1 AND invite_code=$2', eventId, code);
        if (!invite && !await session(sql, eventId, 'manager', managerKey)) {
          throw new Problem(403, 'Enter the invitation code first.');
        }
        if (await session(sql, eventId, 'person', key)) throw new Problem(409, 'You already have a wish in this event.');
        if ((await sql.get('SELECT count(*)::integer AS count FROM people WHERE event_id=$1', eventId)).count >= 200) {
          throw new Problem(409, 'This event has reached 200 participants.');
        }
        const personId = id(), access = token();
        await sql.run('INSERT INTO people (event_id,id,name,wish,note,access_key) VALUES ($1,$2,$3,$4,$5,$6)', eventId, personId, ...values, digest(access));
        return { access, session: await createSession(sql, eventId, 'person', personId) };
      });
    },
    edit(eventId, data, key) {
      const values = letter(data);
      return transaction(pool, async sql => {
        const info = await event(sql, eventId, true);
        const person = await requireRole(sql, eventId, 'person', key);
        if (info.drawn) throw new Problem(409, 'Wishes are locked after the draw.');
        await sql.run('UPDATE people SET name=$1,wish=$2,note=$3 WHERE event_id=$4 AND id=$5', ...values, eventId, person.person_id);
        return {};
      });
    },
    manage(eventId, action, data, key) {
      return transaction(pool, async sql => {
        const info = await event(sql, eventId, true);
        await requireRole(sql, eventId, 'manager', key);
        if (info.drawn) throw new Problem(409, 'The draw has already been saved.');
        if (action === 'close') await sql.run('UPDATE events SET closed=1 WHERE id=$1', eventId);
        if (action === 'settings') {
          await sql.run('UPDATE events SET name=$1,budget=$2,deadline=$3,exchange_date=$4 WHERE id=$5', ...settings(data), eventId);
        }
        if (action === 'remove') {
          const removed = await sql.run('DELETE FROM people WHERE event_id=$1 AND id=$2', eventId, String(data.id ?? ''));
          if (!removed.rowCount) throw new Problem(404, 'Participant not found.');
        }
        if (action === 'draw') {
          const givers = (await sql.all('SELECT id FROM people WHERE event_id=$1', eventId)).map(person => person.id);
          if (givers.length < 2) throw new Problem(409, 'At least two participants are needed.');
          const recipients = givers.slice();
          do {
            for (let i = recipients.length - 1; i > 0; i--) {
              const j = randomInt(i + 1);
              [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
            }
          } while (recipients.some((recipient, i) => recipient === givers[i]));
          await sql.run('INSERT INTO matches SELECT $1, giver, recipient FROM unnest($2::text[], $3::text[]) AS pairs(giver, recipient)', eventId, givers, recipients);
          await sql.run('UPDATE events SET closed=1, drawn=1 WHERE id=$1', eventId);
        }
        return {};
      });
    },
    result(eventId, key, reveal = false) {
      return transaction(pool, async sql => {
        await event(sql, eventId, true);
        const person = await requireRole(sql, eventId, 'person', key);
        const own = await sql.get('SELECT revealed FROM people WHERE event_id=$1 AND id=$2', eventId, person.person_id);
        if (!reveal && !own.revealed) throw new Problem(409, 'Open your gift first.');
        const result = await sql.get(`
          SELECT p.name,p.wish,p.note FROM matches m
          JOIN people p ON p.event_id=m.event_id AND p.id=m.recipient
          WHERE m.event_id=$1 AND m.giver=$2`, eventId, person.person_id);
        if (!result) throw new Problem(409, 'The draw is not ready yet.');
        if (reveal && !own.revealed) await sql.run('UPDATE people SET revealed=1 WHERE event_id=$1 AND id=$2', eventId, person.person_id);
        return result;
      });
    }
  };
}
