import fs from 'node:fs';
import path from 'node:path';

/**
 * The Sudoku core is an external binary (the panel downloads it at runtime), so the tests that
 * drive it cannot ship with the repo. Point SUDOKU_BIN at a real binary to run them; otherwise
 * they are skipped and said to be skipped — never reported as passing.
 *
 * Default: ./data/bin/sudoku (the panel's own data directory layout).
 */
export const SUDOKU_BIN = process.env.SUDOKU_BIN
  ? path.resolve(process.env.SUDOKU_BIN)
  : path.join(process.cwd(), 'data', 'bin', 'sudoku');

export function hasSudokuBin(file: string = SUDOKU_BIN): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export const SUDOKU_BIN_MISSING =
  `Sudoku core not found at ${SUDOKU_BIN} — set SUDOKU_BIN to run these tests (skipped, not passed).`;
