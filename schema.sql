CREATE TABLE threads (
  id            text PRIMARY KEY,
  contact_email text NOT NULL,
  subject       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id         text PRIMARY KEY,
  thread_id  text NOT NULL REFERENCES threads (id),
  direction  text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  message_id text,
  from_email text NOT NULL,
  subject    text,
  body       text,
  status     text NOT NULL,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX messages_thread_idx ON messages (thread_id, created_at);

CREATE TABLE attachments (
  message_id    text NOT NULL REFERENCES messages (id),
  attachment_id text NOT NULL,
  filename      text NOT NULL,
  content_type  text,
  size          int,
  storage_key   text NOT NULL,
  text_content  text,
  PRIMARY KEY (message_id, attachment_id)
);
