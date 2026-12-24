-- The regular forwarding history already identifies orderConfirm notifications.
-- Record only the order ID for an otherwise untracked store confirmation.
CREATE TABLE "cck_store_confirmation" (
  "order_id" TEXT NOT NULL PRIMARY KEY
);

-- The prior audit did not classify deliveryStatus. Its old bodies cannot be
-- assumed to be cancellations. Apply this only to the short-lived CCK audit.
DELETE FROM "cck_webhook_attempt" a
WHERE a."event_type" <> 'orderCancel' OR a."order_id" IS NULL
   OR a."order_id" !~ '^[0-9]{1,20}$' OR a."hostname" <> 'whcck.com'
   OR EXISTS (
     SELECT 1 FROM "didi_order_webhook_forward_target" t
     JOIN "didi_order_webhook_forward_delivery" d ON d."target_id" = t."id"
     WHERE t."application_id" = '4f186224-4245-45da-9939-e216a5c5a7ed'::uuid
       AND d."order_id" = a."order_id" AND d."event_type" = 'orderConfirm'
   );

ALTER TABLE "cck_webhook_attempt"
  ADD CONSTRAINT "cck_attempt_cancellation_only"
  CHECK ("event_type" IN ('orderCancel', 'deliveryStatus')
         AND "order_id" IS NOT NULL AND "order_id" ~ '^[0-9]{1,20}$');
