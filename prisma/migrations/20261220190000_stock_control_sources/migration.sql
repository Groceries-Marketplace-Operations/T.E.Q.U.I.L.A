BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE sftp_application
  ADD COLUMN stock_control_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN stock_layout jsonb,
  ADD COLUMN stock_layout_verified_at timestamptz;
ALTER TABLE stock_control_item_rule ADD COLUMN sftp_application_id uuid;

-- All previous item rules belonged to Soriana. Never guess if more than one
-- Soriana catalog exists or if the original account cannot be identified.
DO $$
DECLARE
  legacy_id uuid;
BEGIN
  SELECT (SELECT id FROM sftp_application WHERE lower(btrim(name)) = 'soriana'
            AND purpose = 'catalog' AND deleted_at IS NULL) INTO legacy_id;
  IF legacy_id IS NULL AND EXISTS (SELECT FROM stock_control_item_rule) THEN
    RAISE EXCEPTION 'Cannot identify the original Soriana catalog for legacy stock rules';
  END IF;
  UPDATE stock_control_item_rule
    SET sftp_application_id = legacy_id, app_shop_id = regexp_replace(app_shop_id, '^0+(?=[0-9])', '');
  -- Preserve the standard layout only where it has already processed real rows.
  UPDATE sftp_application SET stock_control_enabled = true,
    stock_layout_verified_at = (
      SELECT max(e.finished_at) FROM file_integration_execution e
      JOIN file_integration_rule f ON f.id = e.rule_id
      WHERE f.sftp_application_id = legacy_id AND f.kind = 'stock_transform'
        AND f.stock_column = 5 AND f.delimiter = '|' AND e.status = 'done'
        AND e.files_processed > 0 AND e.rows_read > 0
    )
    WHERE id = legacy_id;
  -- An old backend may still finish Soriana requests during the handoff.
  IF legacy_id IS NOT NULL THEN
    EXECUTE format('ALTER TABLE stock_control_item_rule ALTER COLUMN sftp_application_id SET DEFAULT %L::uuid', legacy_id);
  END IF;
END $$;

UPDATE sftp_application a SET stock_control_enabled = true
WHERE lower(btrim(a.name)) = 'woolworth' AND a.deleted_at IS NULL AND a.purpose = 'catalog'
  AND EXISTS (SELECT FROM brand b WHERE b.deleted_at IS NULL AND b.country = 'MX'
    AND b.brand_id = '5764608809130722178'
    AND (b.id = a.brand_id OR EXISTS (SELECT FROM sftp_application_brand ab WHERE ab.sftp_application_id = a.id AND ab.brand_id = b.id)));

ALTER TABLE stock_control_item_rule
  ALTER COLUMN sftp_application_id SET NOT NULL,
  ADD CONSTRAINT stock_control_item_rule_sftp_application_id_fkey FOREIGN KEY (sftp_application_id)
    REFERENCES sftp_application(id) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX stock_control_source_shop_upc_key
  ON stock_control_item_rule(sftp_application_id,app_shop_id,upc);
DROP INDEX stock_control_item_rule_app_shop_id_upc_key;

COMMIT;
