-- Fino al 24/12/2026 il punto di un titolo gia' visto restava scritto ma non serviva a niente; adesso dice che lo si
-- sta riguardando («Continua a guardare»). Quelli di allora si tolgono, come fa ogni server nel suo catalogo (init_db)
UPDATE state SET pos = 0 WHERE w = 1 AND pos > 0 AND lp < 1798156800;
UPDATE pstate SET pos = 0 WHERE w = 1 AND pos > 0 AND lp < 1798156800;
