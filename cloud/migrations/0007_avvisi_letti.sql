-- Cresce quando l'account legge un avviso o apre una segnalazione: le pagine aperte sugli altri
-- dispositivi e i server lo guardano per sapere se rileggere gli avvisi
ALTER TABLE notice_seen ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
