-- R2.2: scope is supplied by trusted composition, not by model output.
-- Opaque identifiers are lossless UTF-16LE bytes (see storage guide).
CREATE DOMAIN remcod_runtime.opaque_id AS bytea
  CHECK (octet_length(VALUE) > 0 AND octet_length(VALUE) % 2 = 0);

CREATE DOMAIN remcod_runtime.counter AS bigint
  CHECK (VALUE BETWEEN 0 AND 9007199254740991);

CREATE TABLE remcod_runtime.sessions (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  agent_id remcod_runtime.opaque_id NOT NULL,
  protocol_version text NOT NULL CHECK (protocol_version = '1'),
  status text NOT NULL CHECK (status IN (
    'idle', 'running', 'waiting_input', 'waiting_event', 'waiting_schedule',
    'waiting_next_turn', 'completed', 'failed', 'cancelled'
  )),
  version remcod_runtime.counter NOT NULL DEFAULT 0,
  last_event_cursor remcod_runtime.counter NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id)
);

CREATE TABLE remcod_runtime.turns (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  turn_id remcod_runtime.opaque_id NOT NULL,
  record json NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id, turn_id),
  FOREIGN KEY (tenant_id, runtime_id, session_id)
    REFERENCES remcod_runtime.sessions ON DELETE RESTRICT
);

CREATE TABLE remcod_runtime.steps (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  turn_id remcod_runtime.opaque_id NOT NULL,
  step_id remcod_runtime.opaque_id NOT NULL,
  record json NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id, turn_id, step_id),
  FOREIGN KEY (tenant_id, runtime_id, session_id, turn_id)
    REFERENCES remcod_runtime.turns ON DELETE RESTRICT
);

CREATE TABLE remcod_runtime.events (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  cursor remcod_runtime.counter NOT NULL CHECK (cursor > 0),
  event_id remcod_runtime.opaque_id NOT NULL,
  record json NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id, cursor),
  FOREIGN KEY (tenant_id, runtime_id, session_id)
    REFERENCES remcod_runtime.sessions ON DELETE RESTRICT
);

CREATE TABLE remcod_runtime.idempotency (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  scope remcod_runtime.opaque_id NOT NULL,
  key remcod_runtime.opaque_id NOT NULL,
  fingerprint remcod_runtime.opaque_id NOT NULL,
  status text NOT NULL CHECK (status IN ('in_flight', 'completed')),
  value json,
  PRIMARY KEY (tenant_id, runtime_id, scope, key),
  CHECK (
    (status = 'in_flight' AND value IS NULL) OR
    (status = 'completed' AND value IS NOT NULL)
  )
);
