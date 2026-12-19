import { spawnSync } from "node:child_process";

// Il primo python che ha numpy: Homebrew sposta python3 alla versione nuova senza i pacchetti (18/12, lab rotto),
// e su Windows "python3" e' l'alias del Microsoft Store, che esce 9009 senza girare (19/12, test rossi sul PC).
// LAB_PYTHON vince su tutto.
export function labPython(): string {
  if (process.env.LAB_PYTHON) return process.env.LAB_PYTHON;
  for (const py of ["python3", "python3.14", "python3.13", "python3.12", "python", "py"]) {
    if (spawnSync(py, ["-c", "import numpy"], { stdio: "ignore" }).status === 0) return py;
  }
  return "python3";
}
