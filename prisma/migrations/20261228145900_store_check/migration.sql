-- Independent, additive observations. No changes or locks on existing tables.
CREATE TABLE "store_fetch_check" (
  shop_uuid uuid PRIMARY KEY,
  application_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  remote_brand text NOT NULL,
  remote_app text NOT NULL,
  shop_id text NOT NULL,
  app_shop_id text NOT NULL,
  checked_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  reason text NOT NULL,
  retries integer NOT NULL DEFAULT 0
);
CREATE INDEX "store_fetch_check_pending" ON "store_fetch_check"(checked_at)
  WHERE reason IN ('limited','transient') AND retries < 2;
CREATE TABLE "application_fetch_check" (
  application_id uuid PRIMARY KEY,
  remote_app text NOT NULL,
  checked_at timestamptz NOT NULL,
  complete_at timestamptz,
  returned integer NOT NULL,
  unresolved integer NOT NULL
);
