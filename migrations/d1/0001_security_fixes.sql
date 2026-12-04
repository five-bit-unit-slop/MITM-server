-- gateway tokens expire now, so the purge cron has something to do
ALTER TABLE GatewayCredentials ADD COLUMN expires_at TEXT;

-- existing gateways get 30 days from the moment this migration runs
UPDATE GatewayCredentials
    SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 days')
    WHERE expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_GatewayCredentials_expires_at
    ON GatewayCredentials(expires_at);

CREATE INDEX IF NOT EXISTS idx_UserSessions_expires_at
    ON UserSessions(expires_at);

-- usernames are case insensitive now, so Foo and foo cant both exist
-- if this fails there are existing case-duplicate usernames, rename those first
CREATE UNIQUE INDEX IF NOT EXISTS idx_Users_username_nocase
    ON Users(username COLLATE NOCASE);
