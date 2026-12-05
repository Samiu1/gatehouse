-- I2: replays must return the original body byte for byte. JSONB reorders keys, so store the raw text.
ALTER TABLE idempotency_keys ALTER COLUMN response_body TYPE TEXT USING response_body::text;
