"""Il diario del server: quello che scrive (docker logs) resta anche dopo un aggiornamento, che rifa' il
contenitore e ne butta i messaggi. Sta in DATA/server.log; a un megabyte diventa server.log.1 e si ricomincia."""
import logging
import logging.handlers
import sys
import threading


class _Copy:
    """Al posto dello schermo: ogni riga ci va come prima, e anche nel diario."""

    def __init__(self, screen, log):
        self.screen, self.log, self.rest, self.lock = screen, log, "", threading.Lock()

    def write(self, text):
        with self.lock:
            *lines, self.rest = (self.rest + text).split("\n")
        for line in filter(str.strip, lines):
            self.log.info(line)
        return self.screen.write(text)

    def __getattr__(self, name):
        return getattr(self.screen, name)


def start(data):
    pages = logging.handlers.RotatingFileHandler(data / "server.log", maxBytes=1_000_000, backupCount=1,
                                                 encoding="utf-8", delay=True)
    pages.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    pages.handleError = lambda record: None      # disco pieno: il diario salta la riga, il server no
    log = logging.getLogger("bunkerplex")
    log.setLevel(logging.INFO)
    log.propagate = False
    log.addHandler(pages)
    logging.getLogger("uvicorn.error").addHandler(pages)      # accensioni, ed errori delle richieste con la traccia
    sys.stdout = _Copy(sys.stdout, log)
