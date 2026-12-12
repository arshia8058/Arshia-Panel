import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hasSudokuBin } from '../helpers/sudoku-bin.js';

// The gating logic that decides whether the Sudoku suites run or skip. No binary is executed here.

describe('hasSudokuBin', () => {
  it('is false when the file does not exist', () => {
    expect(hasSudokuBin(path.join(os.tmpdir(), 'definitely-not-here', 'sudoku'))).toBe(false);
  });

  it('is false when the path is a directory', () => {
    expect(hasSudokuBin(os.tmpdir())).toBe(false);
  });

  it('is true for an existing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-bin-'));
    const file = path.join(dir, 'sudoku');
    fs.writeFileSync(file, '#!/bin/sh\n');
    expect(hasSudokuBin(file)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('honours SUDOKU_BIN from the environment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudoku-env-'));
    const file = path.join(dir, 'sudoku-core');
    fs.writeFileSync(file, '#!/bin/sh\n');
    const before = process.env.SUDOKU_BIN;
    process.env.SUDOKU_BIN = file;
    vi.resetModules();
    try {
      const mod = await import('../helpers/sudoku-bin.js');
      expect(mod.SUDOKU_BIN).toBe(path.resolve(file));
      expect(mod.hasSudokuBin()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SUDOKU_BIN;
      else process.env.SUDOKU_BIN = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to ./data/bin/sudoku when SUDOKU_BIN is unset', async () => {
    const before = process.env.SUDOKU_BIN;
    delete process.env.SUDOKU_BIN;
    vi.resetModules();
    try {
      const mod = await import('../helpers/sudoku-bin.js');
      expect(mod.SUDOKU_BIN).toBe(path.join(process.cwd(), 'data', 'bin', 'sudoku'));
    } finally {
      if (before !== undefined) process.env.SUDOKU_BIN = before;
    }
  });
});
