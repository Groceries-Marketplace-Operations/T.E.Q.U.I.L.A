-- No lock, backfill or trigger on the live order tables. A row represents
-- the initial lifecycle metadata for one order, never a confirmation request.
CREATE TABLE didi_order_new_cr_outbox (
  application_id UUID NOT NULL,
  order_id TEXT NOT NULL,
  app_shop_id TEXT,
  didi_shop_id TEXT,
  created_time TIMESTAMPTZ NOT NULL,
  event_time TIMESTAMPTZ NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  conflict_at TIMESTAMPTZ,
  PRIMARY KEY (application_id, order_id)
);

CREATE INDEX didi_order_new_cr_outbox_ready_idx
  ON didi_order_new_cr_outbox (queued_at, application_id, order_id)
  WHERE conflict_at IS NULL;
