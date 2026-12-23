#!/usr/bin/env bash
# I controlli di ogni PR: test del server e del Worker, piu' i controlli statici che
# fermano gli errori silenziosi (nomi non definiti, funzioni dichiarate due volte,
# codice mai usato). Si lancia dalla radice del repo; esce con errore al primo fallito.
set -euo pipefail

echo "== Server: pyflakes"
python -m pyflakes server/*.py server/tests/*.py

echo "== PWA e Worker: eslint"
REGOLE='{"no-undef":"error","no-redeclare":"error","no-dupe-keys":"error","no-unreachable":"error","no-unused-vars":["error",{"args":"none"}]}'
python server/interfaccia.py server/static/app.js
npx --yes eslint@8 --no-eslintrc --env browser,es2017 --parser-options=ecmaVersion:2020 \
  --global APP,Android,BP,Hls,tizen,webapis --rule "$REGOLE" server/static/app.js
npx --yes eslint@8 --no-eslintrc --env browser,es2022,worker --parser-options=ecmaVersion:2022,sourceType:module \
  --rule "$REGOLE" cloud/worker.js

echo "== Server: test"
(cd server && python -m pytest -q)

echo "== Worker: test"
(cd cloud && node test_worker.mjs)
