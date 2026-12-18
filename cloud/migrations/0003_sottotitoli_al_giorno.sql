-- Download di sottotitoli con la chiave Subdl comune, per account e giorno (ora di Roma):
-- la chiave ne ha 50 al giorno per tutti, cosi' nessuno li finisce agli altri.
CREATE TABLE IF NOT EXISTS subs_use(user_id INTEGER NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, day));
