-- Tentativi sbagliati (password, codice, PIN) e fino a quando contano: una regola sola per tutti, vedi
-- attempt() in worker.js. Le colonne di prima (fails, locked_until, tries, pin_fails, pin_locked) non servono piu'.
CREATE TABLE IF NOT EXISTS tries(
  what TEXT NOT NULL,                -- che cosa: password, code (app di autenticazione), reset (via email), pin
  id INTEGER NOT NULL,               -- di chi: l'account, o il profilo per il PIN
  n INTEGER NOT NULL,
  until REAL NOT NULL,
  PRIMARY KEY(what, id)
);
