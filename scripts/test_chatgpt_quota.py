"""Il rilevatore della quota immagini finita. `python3 -m unittest scripts/test_chatgpt_quota.py`"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from edit_batch import quota_error  # noqa: E402

# Risposta vera di ChatGPT del 24/12, in minuscolo come la legge la pagina.
REPLY = ("al momento la quota di utilizzo disponibile nel tuo piano non è sufficiente per creare immagini, "
         "ma potrai crearne altre il giorno 26 dicembre. vuoi provare qualcos'altro?")


class Quota(unittest.TestCase):
    def test_quota_finita_dice_quando_riapre(self):
        error = quota_error(REPLY)
        self.assertIn("chatgpt-throttled", error)
        self.assertIn("reset_hint=il giorno 26 dicembre", error)

    def test_una_risposta_normale_non_ferma_niente(self):
        self.assertIsNone(quota_error("sto creando la tua immagine"))


if __name__ == "__main__":
    unittest.main()
