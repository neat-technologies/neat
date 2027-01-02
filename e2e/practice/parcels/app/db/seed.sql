CREATE TABLE parcels (
  id integer PRIMARY KEY,
  code text NOT NULL,
  receiver text NOT NULL,
  status text NOT NULL
);
CREATE TABLE jobs (
  id serial PRIMARY KEY,
  name text NOT NULL,
  payload jsonb NOT NULL,
  done_at timestamptz,
  skipped_at timestamptz
);
CREATE TABLE messages (
  id serial PRIMARY KEY,
  parcel_id integer NOT NULL REFERENCES parcels (id),
  receiver text NOT NULL,
  text text NOT NULL
);
INSERT INTO parcels (id, code, receiver, status) VALUES
  (1, 'PX-100', 'first receiver', 'at the depot'),
  (2, 'PX-200', 'second receiver', 'delivered');
