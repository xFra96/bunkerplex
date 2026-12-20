-- Il server dice se il suo indirizzo pubblico (Funnel) e' acceso: chi lo apre da fuori
-- aspetta questo prima di cercarne il nome (un nome cercato a Funnel spento resta
-- «inesistente» nel telefono per minuti)
ALTER TABLE server_creds ADD COLUMN funnel_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE server_creds ADD COLUMN funnel_on INTEGER NOT NULL DEFAULT 0;
