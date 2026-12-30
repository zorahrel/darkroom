"""python3 -m scripts.lab <comando>: i comandi in Python (gli altri li serve scripts/lab/cli.ts)."""
import argparse
import sys

from . import board, chatgpt_inpaint, check, composite, despike, edit_region, head3d, head3d_panohead, heal, liquify, matte


def main(argv=None):
    p = argparse.ArgumentParser(prog="lab", description="Strumenti condivisi del laboratorio di ritocco")
    sub = p.add_subparsers(dest="cmd", required=True)
    for mod in (board, chatgpt_inpaint, check, matte, composite, edit_region, liquify, heal, despike, head3d, head3d_panohead):
        mod.add_parser(sub)
    a = p.parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
