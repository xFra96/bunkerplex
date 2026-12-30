#!/bin/bash
# gira.sh: i video che il server prepara per iPhone e iPad, aperti col lettore vero di Apple
cd "$(dirname "$0")" || exit 1
sw_vers | tr '\n' ' '; echo; ffmpeg -version | head -1
swiftc -O lettore.swift -o /tmp/lettore -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist || exit 1
time ./film.sh /tmp/film
HLS_DIR=/tmp/pezzi python3 servi.py ../server /tmp/film 18099 > /tmp/servi.log 2>&1 &
S=$!
for _ in $(seq 30); do curl -s -m 2 -o /dev/null http://127.0.0.1:18099/ && break; sleep 1; done
n=1
prova() {      # MODO LINEA INDIRIZZO [SECONDI]
  n=$((n + 1)); echo; echo "#### $1 linea $2"
  echo "#### $1 $2 $3 prova0000$n" >> /tmp/servi.log
  /tmp/lettore "$1" "${4:-25}" "http://127.0.0.1:18099/linea/$2/api/${3/@/prova0000$n-1}"
}
prova av 12/60/0/0 "hls/2/@/index.m3u8?start=0&vcopy=1" 60
prova web 12/60/0/0 "hls/2/@/index.m3u8?start=0&vcopy=1" 60
prova av 12/60/0/0 "hls/1/@/index.m3u8?start=0"
prova web 12/60/0/0 "hls/1/@/index.m3u8?start=0"
prova av 100/5/0/0 "hls/2/@/index.m3u8?start=0&vcopy=1"
for a in 0/0 5/0 5/10; do
  prova av "12/60/$a" "abr/3/@/master.m3u8?audio=0&bw=12000&at=0"
  prova web "12/60/$a" "abr/3/@/master.m3u8?audio=0&bw=12000&at=0"
done
kill $S
echo "== richieste"; cat /tmp/servi.log
