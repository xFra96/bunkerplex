"""Il server tutto insieme: `from tests.tutto import app`.

I test non sanno (e non devono sapere) in che file sta una funzione. Qui `app.nome` la trova, e cambiarla
(anche con mock.patch.object) vale per ogni file che la usa, come se il server fosse un file solo."""
import sys
from pathlib import Path

import app as acceso        # carica tutti gli altri

HERE = Path(__file__).resolve().parents[1]
# I file che non sanno niente del resto: si usano per nome (app.accounts, app.cast...)
ALONE = {"accounts", "backup", "cast", "diario", "firme", "ingresso", "interfaccia", "migrazioni", "mkv", "pgs",
         "registro", "samsunginstall", "sigle", "tvinstall", "updater"}
FILES = sorted((m for m in list(sys.modules.values())
                if Path(getattr(m, "__file__", None) or "/").parent == HERE and m.__name__ not in ALONE),
               key=lambda m: m is acceso)       # app.py per ultimo: li' certi nomi sono i file


class Server:
    @property
    def __dict__(self):
        return {name: value for m in reversed(FILES) for name, value in vars(m).items()}

    def __getattr__(self, name):
        for m in FILES:
            if name in vars(m):
                return vars(m)[name]
        raise AttributeError(name)

    def __setattr__(self, name, value):
        for m in FILES:
            if name in vars(m):
                setattr(m, name, value)


app = Server()
