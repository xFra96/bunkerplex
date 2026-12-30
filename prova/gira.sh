#!/bin/bash
# gira.sh: i video che il server prepara per iPhone e iPad, aperti col lettore vero di Apple
cd "$(dirname "$0")" || exit 1
sw_vers | tr '\n' ' '; echo; ffmpeg -version | head -1
swiftc -O lettore.swift -o /tmp/lettore -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist || exit 1
time ./film.sh /tmp/film
HLS_DIR=/tmp/pezzi python3 servi.py ../server /tmp/film 18099 > /tmp/servi.log 2>&1 &
S=$!
for _ in $(seq 30); do curl -s -m 2 -o /dev/null http://127.0.0.1:18099/ && break; sleep 1; done
B=http://127.0.0.1:18099/api
n=1
for q in "hls/1/@/index.m3u8?start=0" "hls/2/@/index.m3u8?start=0&vcopy=1" "hls/2/@/index.m3u8?start=0" "hls/2/@/index.m3u8?start=100&vcopy=1" "abr/2/@/master.m3u8?audio=0&bw=12000&at=0"; do
  for modo in av web; do
    n=$((n + 1)); /tmp/lettore $modo 20 "$B/${q/@/prova0000$n-1}"
  done
done
kill $S
echo "== richieste"; cat /tmp/servi.log
