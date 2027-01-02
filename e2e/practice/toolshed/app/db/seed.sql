CREATE TABLE tools (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE loans (
  id serial PRIMARY KEY,
  tool_id integer NOT NULL REFERENCES tools (id),
  borrower text NOT NULL,
  lent_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz
);
INSERT INTO tools (id, name) VALUES (1, 'Cordless drill'), (2, 'Spirit level');
INSERT INTO loans (tool_id, borrower) VALUES (1, 'first borrower');
