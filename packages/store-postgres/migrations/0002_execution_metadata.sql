-- Reserved storage for R2.4-R2.6; no execution capability implied.
CREATE TABLE remcod_runtime.checkpoints (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  session_version remcod_runtime.counter NOT NULL,
  event_cursor remcod_runtime.counter NOT NULL CHECK (event_cursor > 0),
  agent_revision remcod_runtime.opaque_id NOT NULL,
  config_revision remcod_runtime.opaque_id NOT NULL,
  continuation json NOT NULL,
  budget_state json NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id, session_version, event_cursor),
  FOREIGN KEY (tenant_id, runtime_id, session_id, event_cursor)
    REFERENCES remcod_runtime.events ON DELETE RESTRICT
);

CREATE TABLE remcod_runtime.leases (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  fencing_token remcod_runtime.counter NOT NULL CHECK (fencing_token > 0),
  owner_id remcod_runtime.opaque_id,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, runtime_id, session_id),
  FOREIGN KEY (tenant_id, runtime_id, session_id)
    REFERENCES remcod_runtime.sessions ON DELETE RESTRICT,
  CHECK ((owner_id IS NULL) = (expires_at IS NULL))
);

CREATE TABLE remcod_runtime.usage_entries (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  entry_id remcod_runtime.opaque_id NOT NULL,
  event_cursor remcod_runtime.counter NOT NULL CHECK (event_cursor > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  entry json NOT NULL,
  PRIMARY KEY (tenant_id, runtime_id, session_id, entry_id),
  FOREIGN KEY (tenant_id, runtime_id, session_id, event_cursor)
    REFERENCES remcod_runtime.events ON DELETE RESTRICT
);

CREATE INDEX usage_entries_event_idx
  ON remcod_runtime.usage_entries (tenant_id, runtime_id, session_id, event_cursor);

CREATE INDEX leases_expiry_idx
  ON remcod_runtime.leases (tenant_id, runtime_id, expires_at)
  WHERE owner_id IS NOT NULL;
