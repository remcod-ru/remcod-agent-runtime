-- R2.5: managed session effect journal; legacy idempotency is not adopted.
-- A stale owner may not complete a claim from a previous fencing epoch.
CREATE TABLE remcod_runtime.fenced_effects (
  tenant_id remcod_runtime.opaque_id NOT NULL,
  runtime_id remcod_runtime.opaque_id NOT NULL,
  session_id remcod_runtime.opaque_id NOT NULL,
  effect_key remcod_runtime.opaque_id NOT NULL,
  capability remcod_runtime.opaque_id NOT NULL,
  fingerprint remcod_runtime.opaque_id NOT NULL,
  claim_fencing_token remcod_runtime.counter NOT NULL
    CHECK (claim_fencing_token > 0),
  status text NOT NULL CHECK (status IN (
    'in_flight', 'completed', 'needs_resolution'
  )),
  value json,
  PRIMARY KEY (tenant_id, runtime_id, session_id, effect_key),
  FOREIGN KEY (tenant_id, runtime_id, session_id)
    REFERENCES remcod_runtime.leases ON DELETE RESTRICT,
  CHECK (
    (status IN ('in_flight', 'needs_resolution') AND value IS NULL) OR
    (status = 'completed' AND value IS NOT NULL)
  )
);
