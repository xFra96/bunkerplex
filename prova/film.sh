#!/bin/bash
# film.sh CARTELLA: film finti di 5 minuti. a: H.264, b: H.265 a 10 bit coi fotogrammi chiave ogni 10 secondi (tutti e due 1080p,
# 6 Mbit/s, Dolby 5.1), c: H.264 a 480p, che il PC converte in un attimo. d: H.264 1080p, due minuti, che convertito pesa come un film vero
D=$1; mkdir -p "$D" "$D/pezzo"
V="testsrc2=s=1920x1080:r=24000/1001:d=40,noise=alls=10:allf=t"
A="sine=f=300:r=48000:d=40,aformat=channel_layouts=mono,pan=5.1(side)|c0=c0|c1=c0|c2=c0|c3=0.2*c0|c4=0.5*c0|c5=0.5*c0"
fai() { [ -s "$D/pezzo/$1.mkv" ] || ffmpeg -v error -y -f lavfi -i "$V,$2" -f lavfi -i "$A" "${@:3}" "$D/pezzo/$1.mkv"; }
[ -s "$D/d.mkv" ] || ffmpeg -v error -y -f lavfi -i "testsrc2=s=960x540:r=24000/1001:d=120,scale=1920:1080:flags=bicubic,boxblur=2,format=yuv420p" -f lavfi -i "${A/d=40/d=120}" -c:v libx264 -preset ultrafast -crf 14 -c:a ac3 -b:a 448k "$D/d.mkv"
[ -z "$SOLO" ] || exit 0
fai a format=yuv420p -c:v libx264 -preset ultrafast -b:v 6M -maxrate 8M -bufsize 12M -g 96 -c:a ac3 -b:a 448k
fai b format=yuv420p10le -c:v libx265 -preset ultrafast -x265-params "keyint=250:min-keyint=23:open-gop=1:bframes=4:rc-lookahead=25:bitrate=6000:vbv-maxrate=8000:vbv-bufsize=12000:log-level=error" -c:a eac3 -b:a 640k
fai c scale=854:480,format=yuv420p -c:v libx264 -preset ultrafast -b:v 1500k -g 48 -c:a ac3 -b:a 448k
for x in a b c; do ffmpeg -v error -y -stream_loop 7 -i "$D/pezzo/$x.mkv" -map 0 -c copy "$D/$x.mkv"; done
ls -l "$D"/*.mkv | awk '{print $5, $NF}'
