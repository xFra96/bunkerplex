"""Le firme ES256: i gettoni del servizio account, e la chiave del certificato di casa.

Il pacchetto cryptography manca nelle immagini Docker di prima: li' `ec` e' None, niente https di casa,
e la firma di un gettone la controlla il servizio account (token_signed in servizio.py)."""
import base64

try:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
except ImportError:
    ec = None


def b64url(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def public_key(x, y):
    """La chiave pubblica dai due numeri che stanno in GET /keys del servizio."""
    x, y = (int.from_bytes(b64url(n), "big") for n in (x, y))
    return ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()


def es256_ok(pub, signed, sig):
    """`sig` (64 byte in base64url) e' la firma di `signed` fatta con la chiave di `pub`?"""
    sig = b64url(sig)
    if len(sig) != 64:
        return False
    try:
        pub.verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")),
                   signed, ec.ECDSA(hashes.SHA256()))
        return True
    except InvalidSignature:
        return False
