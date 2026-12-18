-- Funnel a richiesta: quando qualcuno ha chiesto di aprire il server da fuori
ALTER TABLE server_creds ADD COLUMN wake INTEGER NOT NULL DEFAULT 0;
