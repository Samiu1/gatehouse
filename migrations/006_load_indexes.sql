-- LOAD-1: webhook_deliveries.webhook_event_id cascades from webhook_events. Without an
-- index, deleting a webhook scanned every delivery once per deleted event (O(n^2)).
CREATE INDEX webhook_deliveries_event_idx ON webhook_deliveries (webhook_event_id);
