#!/bin/bash
# film.sh CARTELLA: due film finti di 5 minuti, H.264 e H.265 a 10 bit (GOP aperti fino a 250 fotogrammi), audio Dolby 5.1
D=$1; mkdir -p "$D" "$D/pezzo"
V="testsrc2=s=1920x1080:r=24000/1001:d=40,noise=alls=10:allf=t"
A="sine=f=300:r=48000:d=40,aformat=channel_layouts=mono,pan=5.1(side)|c0=c0|c1=c0|c2=c0|c3=0.2*c0|c4=0.5*c0|c5=0.5*c0"
[ -s "$D/pezzo/a.mkv" ] || ffmpeg -v error -y -f lavfi -i "$V,format=yuv420p" -f lavfi -i "$A" -c:v libx264 -preset ultrafast -b:v 4M -maxrate 6M -bufsize 8M -g 96 -c:a ac3 -b:a 448k "$D/pezzo/a.mkv"
[ -s "$D/pezzo/b.mkv" ] || ffmpeg -v error -y -f lavfi -i "$V,format=yuv420p10le" -f lavfi -i "$A" -c:v libx265 -preset ultrafast -x265-params "keyint=250:min-keyint=23:open-gop=1:bframes=4:rc-lookahead=25:bitrate=4000:vbv-maxrate=6000:vbv-bufsize=8000:log-level=error" -c:a eac3 -b:a 640k "$D/pezzo/b.mkv"
for x in a b; do ffmpeg -v error -y -stream_loop 7 -i "$D/pezzo/$x.mkv" -map 0 -c copy "$D/$x.mkv"; done
ls -l "$D"/*.mkv | awk '{print $5, $NF}'
