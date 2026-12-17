BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Per-edition usage limit settings. A missing row means "use the built-in
-- defaults", so a fresh tenant works with no admin action.
CREATE TABLE IF NOT EXISTS usage_limit_settings (
  tenant_id text NOT NULL REFERENCES tenants(id),
  edition text NOT NULL CHECK (edition IN ('developer','business')),
  enabled boolean NOT NULL DEFAULT true,
  starting_limit_micros bigint NOT NULL CHECK (starting_limit_micros > 0),
  request_amounts_micros bigint[] NOT NULL
    CHECK (cardinality(request_amounts_micros) BETWEEN 1 AND 6),
  auto_approve_max_limit_micros bigint NOT NULL
    CHECK (auto_approve_max_limit_micros >= 0),
  min_request_percent integer NOT NULL DEFAULT 40
    CHECK (min_request_percent BETWEEN 0 AND 99),
  timezone text NOT NULL DEFAULT 'UTC',
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, edition)
);

-- Warning levels and the request button, shared by both editions.
CREATE TABLE IF NOT EXISTS usage_limit_shared (
  tenant_id text PRIMARY KEY REFERENCES tenants(id),
  first_warning_percent integer
    CHECK (first_warning_percent BETWEEN 50 AND 94),
  second_warning_percent integer
    CHECK (second_warning_percent BETWEEN 51 AND 99),
  show_request_action boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (first_warning_percent IS NULL OR second_warning_percent IS NULL
         OR first_warning_percent < second_warning_percent)
);

-- A person dismissing a banner hides that level for the rest of the period.
CREATE TABLE IF NOT EXISTS budget_alert_dismissals (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  period_start timestamptz NOT NULL,
  level_percent integer NOT NULL CHECK (level_percent BETWEEN 1 AND 100),
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, period_start, level_percent)
);

-- The edition a request was made under (group membership can change), so the
-- approver sees which rules applied.
ALTER TABLE budget_bump_requests
  ADD COLUMN IF NOT EXISTS edition text NOT NULL DEFAULT 'developer';

ALTER TABLE budget_bump_requests
  ADD CONSTRAINT budget_bump_requests_edition
  CHECK (edition IN ('developer','business')) NOT VALID;

ALTER TABLE budget_bump_requests
  VALIDATE CONSTRAINT budget_bump_requests_edition;

COMMIT;
