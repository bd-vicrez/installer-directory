BEGIN;
SET LOCAL lock_timeout='4s';
ALTER TABLE directory_security_settings ADD COLUMN review_username text;
ALTER TABLE directory_action_assignments DROP CONSTRAINT directory_action_assignments_kind_check;
ALTER TABLE directory_action_assignments ADD CONSTRAINT directory_action_assignments_kind_check
 CHECK(kind IN ('application','claim','inquiry','pilot','notification','operation','freshness','correction'));
CREATE TABLE directory_quote_monitor_state (
 id int PRIMARY KEY CHECK(id=1),
 opened_at timestamptz, healthy_since timestamptz, escalated_at timestamptz, last_check_at timestamptz
);
REVOKE ALL ON directory_quote_monitor_state FROM PUBLIC;
INSERT INTO directory_quote_monitor_state(id) VALUES (1);
INSERT INTO directory_schema_migrations(id) VALUES ('20261219_review_operations');
COMMIT;
