#!/bin/bash
# gira.sh: i video che il server prepara per iPhone e iPad, aperti col lettore vero di Apple
cd "$(dirname "$0")" || exit 1
sw_vers | tr '\n' ' '; echo; ffmpeg -version | head -1
swiftc -O lettore.swift -o /tmp/lettore -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist || exit 1
time SOLO=d ./film.sh /tmp/film
time python3 pronti.py ../server /tmp/film/d.mkv /tmp/pronti
export FFVERO=$(command -v ffmpeg) PRONTI=/tmp/pronti PASSO=/tmp/passo.txt PATH="$PWD/ff:$PATH"
HLS_DIR=/tmp/pezzi python3 servi.py ../server /tmp/film 18099 > /tmp/servi.log 2>&1 &
S=$!
for _ in $(seq 30); do curl -s -m 2 -o /dev/null http://127.0.0.1:18099/ && break; sleep 1; done
n=1
prova() {      # MODO LINEA INDIRIZZO [SECONDI]
  n=$((n + 1)); echo; echo "#### $1 linea $2"
  echo "#### $1 $2 $3 prova0000$n" >> /tmp/servi.log
  /tmp/lettore "$1" "${4:-25}" "http://127.0.0.1:18099/linea/$2/api/${3/@/prova0000$n-1}"
}
passo() { printf '%s\n' "$@" > $PASSO; echo; echo "######## passo: $*"; }
M="abr/1/@/master.m3u8?audio=0&bw=12000&at=0"
passo "1080 0.9 0.22" "720 0.8 0.13" "480 0.7 0.1" "360 0.7 0.1"      # un Full HD su Fra Server
prova av 12/60/0/0 "$M" 45
prova web 12/60/0/0 "$M" 45
passo "1080 2.2 1.0" "720 1.9 0.77" "480 1.7 0.6" "360 1.6 0.5"       # un 4K HDR
prova av 12/60/0/0 "$M" 60
prova web 12/60/0/0 "$M" 60
passo "1080 1.5 1.0" "720 1.3 0.77" "480 1.2 0.6" "360 1.1 0.5"       # un 4K HDR, quando va bene
prova web 12/60/0/0 "$M" 60
kill $S
echo "== richieste"; cat /tmp/servi.log
