BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Admins an existing admin added on the admin site, by email. They are added
-- to the admins the identity provider and the server settings already name;
-- they never replace them.
CREATE TABLE IF NOT EXISTS admin_users (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  emails text[] NOT NULL DEFAULT '{}' CHECK (cardinality(emails) <= 100),
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
