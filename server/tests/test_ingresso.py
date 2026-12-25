"""Appena acceso il Funnel, il server guarda da solo se da Internet si entra: il nome su tutti i
server DNS della zona, poi la stretta di mano. Avvio (da server/): python -m unittest tests.test_ingresso"""
import socket
import struct
import threading
import time
import unittest
from unittest import mock

import ingresso

NAME = "bunkerplex-ab12.rete.ts.net"


class Dns:
    """Un server DNS finto: `answer(n)` dice cosa rispondere alla domanda numero n."""

    def __init__(self, answer, authoritative=True):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.address = self.sock.getsockname()
        self.asked = []
        self.answer, self.flags = answer, 0x8400 if authoritative else 0x8000
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        while True:
            try:
                q, who = self.sock.recvfrom(4096)
            except OSError:
                return
            self.asked.append(q)
            records = self.answer(len(self.asked))
            if records is None:
                continue                                  # pacchetto perso
            code = 0 if records else 3                    # 3 = il nome non esiste
            d = q[:2] + struct.pack(">5H", self.flags | code, 1, len(records), 0, 0) + q[12:]
            for typ, data in records:
                d += b"\xc0\x0c" + struct.pack(">HHIH", typ, 1, 60, len(data)) + data
            self.sock.sendto(d, who)

    def close(self):
        self.sock.close()


def address(ip):
    return [(ingresso.A, socket.inet_aton(ip))]


class Ingresso(unittest.TestCase):
    def dns(self, *a, **k):
        d = Dns(*a, **k)
        self.addCleanup(d.close)
        return d

    def wait(self, *servers, hands=lambda ip, name: True, seconds=3):
        """((si entra?, il nome c'e'?), quanto ci ha messo, la stretta di mano)"""
        with mock.patch.object(ingresso, "zone_servers", return_value=[s.address for s in servers]), \
                mock.patch.object(ingresso, "shakes_hands", side_effect=hands) as shaken:
            start = time.monotonic()
            return ingresso.wait_open(NAME, seconds), time.monotonic() - start, shaken

    def test_aspetta_che_il_nome_sia_su_tutti_i_server(self):
        first = self.dns(lambda n: address("203.0.113.7"))
        late = self.dns(lambda n: address("203.0.113.7") if n > 3 else [])
        found, _, shaken = self.wait(first, late)
        self.assertEqual(found, (True, True))
        self.assertEqual(len(late.asked), 4)
        shaken.assert_called_once_with("203.0.113.7", NAME)
        # Domande dirette: senza chiedere di cercare altrove (chi cerca si ricorda «inesistente»)
        self.assertTrue(all(q[2:4] == b"\0\0" for q in first.asked + late.asked))

    def test_aspetta_che_la_porta_risponda(self):
        tries = []
        found, _, _ = self.wait(self.dns(lambda n: address("203.0.113.7")),
                                hands=lambda ip, name: tries.append(1) or len(tries) > 2)
        self.assertEqual(found, (True, True))
        self.assertEqual(len(tries), 3)

    def test_non_ancora(self):
        found, took, shaken = self.wait(self.dns(lambda n: []), seconds=0.6)
        self.assertEqual(found, (False, False))           # il nome non c'e': e' solo presto
        self.assertLess(took, 2)
        shaken.assert_not_called()
        found, took, _ = self.wait(self.dns(lambda n: address("203.0.113.7")), hands=lambda ip, name: False, seconds=0.6)
        self.assertEqual(found, (False, True))            # il nome c'e' ma non si entra: e' fermo
        self.assertLess(took, 2)

    def test_la_porta_ha_il_suo_tempo(self):
        """Il nome compare tardi: la porta ha comunque tutti i suoi secondi."""
        tries = []
        found, took, _ = self.wait(self.dns(lambda n: address("203.0.113.7") if n > 3 else []),
                                   hands=lambda ip, name: tries.append(1) or len(tries) > 3, seconds=1)
        self.assertEqual(found, (True, True))
        self.assertGreater(took, 1.2)

    def test_se_non_lo_si_puo_vedere_non_fa_perdere_tempo(self):
        # Il router o il fornitore risponde al posto dei server della zona
        self.assertLess(self.wait(self.dns(lambda n: [], authoritative=False))[1], 1)
        # Domande bloccate
        found, took, _ = self.wait(self.dns(lambda n: None), self.dns(lambda n: None), seconds=9)
        self.assertEqual(found, (None, False))
        self.assertLess(took, 3)
        self.assertEqual(self.wait()[0], (None, False))   # nessun server trovato

    def test_un_pacchetto_perso_non_conta(self):
        self.assertEqual(self.wait(self.dns(lambda n: address("203.0.113.7") if n > 1 else None))[0], (True, True))

    def test_legge_i_nomi_con_i_rimandi(self):
        def servers(n):
            # ns1.<la zona della domanda>: il resto del nome e' un rimando alla domanda (byte 12)
            return [(ingresso.NS, b"\x03ns1\xc0\x0c"), (5, b"\x01x\0"), (ingresso.NS, b"\x03ns2\x07esempio\0")]
        d = self.dns(servers, authoritative=False)
        self.assertEqual(ingresso.ask(d.address, "ts.net", ingresso.NS, recurse=True), ["ns1.ts.net", "ns2.esempio"])
        with self.assertRaises(ValueError):
            ingresso.read_name(b"\xc0\x00", 0)             # rimando a se stesso


if __name__ == "__main__":
    unittest.main()
