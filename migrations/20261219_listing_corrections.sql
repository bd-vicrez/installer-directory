BEGIN;
SET LOCAL lock_timeout='4s';
CREATE TABLE directory_listing_corrections (
 id uuid PRIMARY KEY, reference text UNIQUE NOT NULL, request_id uuid NOT NULL UNIQUE,
 installer_id text NOT NULL REFERENCES installers(id), grant_id uuid NOT NULL REFERENCES directory_owner_grants(id),
 grant_version int NOT NULL, payload_hash text NOT NULL, snapshot_hash text NOT NULL,
 before_data jsonb NOT NULL, changes jsonb NOT NULL, note text NOT NULL, location_hash text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','needs_information','approved','rejected')),
 candidate jsonb, reviewer text, public_message text, reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX listing_correction_pending ON directory_listing_corrections(installer_id) WHERE status='pending';
CREATE INDEX listing_correction_history ON directory_listing_corrections(grant_id,created_at DESC);
INSERT INTO directory_schema_migrations(id) VALUES ('20261219_listing_corrections');
COMMIT;
