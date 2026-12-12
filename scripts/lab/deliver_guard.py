"""Cancello per i messaggi degli agenti: blocca chi mostra una versione Darkroom non consegnata.

Legge da stdin il testo del messaggio. Se cita come risultato una versione (percorso o immagine in
.../data/generations/<foto>/vNNN.png, oppure link UI /p/<progetto>/photo/<foto>?v=NNN) che non e'
passata da `bun run lab deliver`, esce 2 col motivo su stderr. Il testo semplice («v1156 bocciata») passa.
"""
import json
import os
import re
import sqlite3
import sys
from urllib.parse import unquote

PATH_RE = re.compile(r"((?:file://)?[~\w./%-]*/data/generations/([^/\s)\"'>]+)/v(\d+)\.png)")
URL_RE = re.compile(r"/p/([\w.-]+)/photo/([^/?\s#)\"'>]+)\?(?:[^\s#)\"'>]*&)?v=(\d+)")


def _registry():
    path = os.environ.get("DARKROOM_REGISTRY") or os.path.expanduser("~/Darkroom/projects.json")
    try:
        with open(path) as f:
            return {p["id"]: p["root"] for p in json.load(f)}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def citations(text):
    """[(db_path|None, foto, versione, citazione)] delle versioni mostrate come risultato."""
    out = []
    for m in PATH_RE.finditer(text):
        full = unquote(m.group(1).removeprefix("file://"))
        root = os.path.expanduser(full.split("/data/generations/")[0])
        out.append((os.path.join(root, "photos.db") if root else None, unquote(m.group(2)), int(m.group(3)), m.group(1)))
    reg = None
    for m in URL_RE.finditer(text):
        reg = reg if reg is not None else _registry()
        root = reg.get(m.group(1))
        out.append((os.path.join(root, "photos.db") if root else None, unquote(m.group(2)), int(m.group(3)), m.group(0)))
    return out


def delivered(db_path, photo, version):
    if not db_path or not os.path.exists(db_path):
        return False
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        row = con.execute(
            "SELECT 1 FROM versions v JOIN version_deliveries d ON d.version_id = v.id "
            "WHERE v.photo_id = ? AND v.version_number = ?", (photo, version)).fetchone()
    except sqlite3.OperationalError:
        return False  # tabella assente: nessuna consegna mai registrata
    finally:
        con.close()
    return row is not None


def check(text):
    """Torna la lista dei motivi di blocco (vuota = passa)."""
    reasons = []
    for db_path, photo, version, cited in citations(text):
        if not delivered(db_path, photo, version):
            reasons.append(f"v{version} della foto {photo} ({cited}) non e' consegnata: "
                           f"serve una revisione pass di un altro agente e `bun run lab deliver`")
    return reasons


def main():
    reasons = check(sys.stdin.read())
    if reasons:
        print("\n".join(reasons), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
