-- Il numero che chi manda un avviso gli ha dato: se la risposta si perde lo rimanda, e l'avviso resta uno solo
ALTER TABLE notices ADD COLUMN ref TEXT;
