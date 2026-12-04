-- one request can contain multiple sensors, so request_id alone cant be unique
ALTER TABLE measurements DROP CONSTRAINT IF EXISTS measurements_request_id_key;
DROP INDEX IF EXISTS measurements_request_id_key;

-- the old check-then-insert race may have left duplicates, keep one per request+sensor
DELETE FROM measurements a
USING measurements b
WHERE a.request_id = b.request_id
    AND a.sensor_id = b.sensor_id
    AND a.ctid > b.ctid;

CREATE UNIQUE INDEX IF NOT EXISTS uq_measurements_request_sensor
    ON measurements(request_id, sensor_id);

-- alerts also get a server timestamp so ordering doesnt trust the client clock
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT now();
