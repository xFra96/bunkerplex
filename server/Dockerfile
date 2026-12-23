FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg openssl \
 && rm -rf /var/lib/apt/lists/*
# tesseract: legge come testo i sottotitoli a immagini dei Blu-ray (server/pgs.py).
# Se manca, il server prova a installarlo da solo la prima volta che serve.
RUN apt-get update \
 && (apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-ita tesseract-ocr-eng \
     tesseract-ocr-spa tesseract-ocr-fra tesseract-ocr-deu || echo "tesseract non disponibile") \
 && rm -rf /var/lib/apt/lists/*
# adb: installa l'app sulle TV di casa dal PC (server/tvinstall.py). Se il
# pacchetto mancasse l'immagine si crea lo stesso: adb si scarica al primo uso.
RUN apt-get update \
 && (apt-get install -y --no-install-recommends adb || echo "Pacchetto adb non disponibile") \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

ENV DATA_DIR=/data HOST_ROOT=/host PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
EXPOSE 32500
# Il server parte dai file della cartella di BunkerPlex (montata in /programma):
# cosi' un aggiornamento scaricato da GitHub vale al riavvio, senza ricostruire
# l'immagine. Se il disco non e' collegato o quei file non vanno (rovinati, o
# aggiornati a meta'), parte la copia che sta dentro l'immagine (/app).
CMD ["sh", "-c", "cd /programma/server && PYTHONDONTWRITEBYTECODE= python -c 'import app' || cd /app; exec uvicorn app:app --host 0.0.0.0 --port 32500"]
