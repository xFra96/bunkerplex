-- Da quando c'e' il PIN di un profilo: chi l'aveva aperto prima (il suo biglietto dura 30 giorni) lo riscrive
ALTER TABLE profiles ADD COLUMN pin_at REAL NOT NULL DEFAULT 0;
