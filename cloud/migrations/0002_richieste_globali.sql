-- Le richieste di prima del 15/12, fatte a un amico, diventano globali: l'amico le ha
-- in carico (request_takers) e to_id torna 0. Prima lo faceva il Worker a ogni chiamata.
INSERT OR IGNORE INTO request_takers(rid, user_id, t) SELECT id, to_id, t FROM requests WHERE to_id <> 0;
UPDATE requests SET by_id = to_id WHERE to_id <> 0 AND state = 'done' AND by_id IS NULL;
UPDATE requests SET state = 'open', t = CAST(strftime('%s', 'now') AS REAL) WHERE to_id <> 0 AND state = 'no';
UPDATE requests SET to_id = 0 WHERE to_id <> 0;
