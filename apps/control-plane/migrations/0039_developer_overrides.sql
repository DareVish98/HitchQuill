BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- People an admin made developers by hand on the admin site, by email. They
-- get the developer edition whatever their Entra groups say.
CREATE TABLE IF NOT EXISTS developer_overrides (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  emails text[] NOT NULL DEFAULT '{}' CHECK (cardinality(emails) <= 100),
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
