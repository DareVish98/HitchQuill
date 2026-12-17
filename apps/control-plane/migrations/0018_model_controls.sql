BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Which models people in a tenant may not use. A deny list: a missing row, or
-- empty lists, switches nothing off, and a model the provider adds later is
-- available until an admin turns it (or its family) off.
CREATE TABLE IF NOT EXISTS model_controls (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  -- Families ('anthropic','openai','xai',...) and the 'open-source' umbrella.
  disabled_groups text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(disabled_groups) <= 32),
  -- Model names or patterns with '*'; compared by one canonical spelling.
  disabled_models text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(disabled_models) <= 500),
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
