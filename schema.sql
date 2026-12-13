CREATE SCHEMA IF NOT EXISTS santa_private;
REVOKE ALL ON SCHEMA santa_private FROM PUBLIC;
SET LOCAL search_path TO santa_private, pg_catalog;

CREATE TABLE IF NOT EXISTS events (
  id text PRIMARY KEY, name text NOT NULL, budget text NOT NULL,
  deadline text NOT NULL, exchange_date text NOT NULL,
  closed integer NOT NULL DEFAULT 0, drawn integer NOT NULL DEFAULT 0,
  manager_key text NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS people (
  event_id text NOT NULL REFERENCES events(id), id text NOT NULL,
  name text NOT NULL, wish text NOT NULL, note text NOT NULL,
  access_key text NOT NULL UNIQUE, revealed integer NOT NULL DEFAULT 0,
  sort_order bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (event_id,id)
);
CREATE INDEX IF NOT EXISTS santa_people_order ON people(event_id, sort_order);
CREATE TABLE IF NOT EXISTS matches (
  event_id text NOT NULL, giver text NOT NULL, recipient text NOT NULL,
  PRIMARY KEY (event_id,giver), UNIQUE (event_id,recipient),
  CHECK (giver <> recipient),
  FOREIGN KEY (event_id,giver) REFERENCES people(event_id,id),
  FOREIGN KEY (event_id,recipient) REFERENCES people(event_id,id)
);
CREATE TABLE IF NOT EXISTS sessions (
  key text PRIMARY KEY, event_id text NOT NULL REFERENCES events(id),
  role text NOT NULL CHECK(role IN ('manager','person')), person_id text,
  expires bigint NOT NULL,
  CHECK ((role = 'manager' AND person_id IS NULL) OR (role = 'person' AND person_id IS NOT NULL)),
  FOREIGN KEY(event_id,person_id) REFERENCES people(event_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS santa_sessions_expiry ON sessions(event_id, expires);
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE people ENABLE ROW LEVEL SECURITY;
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA santa_private FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA santa_private FROM PUBLIC;

ALTER TABLE events ADD COLUMN IF NOT EXISTS invite_code text
  DEFAULT upper(left(replace(gen_random_uuid()::text, '-', ''), 16));
ALTER TABLE events ALTER COLUMN invite_code SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS santa_invite_code ON events(invite_code);
