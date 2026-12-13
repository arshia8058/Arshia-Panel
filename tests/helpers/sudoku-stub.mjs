#!/usr/bin/env node
/*
 * TEST DOUBLE for the external Sudoku core binary.
 *
 * The real core is a Go program the panel downloads from a GitHub release into <dataDir>/bin/sudoku
 * on the first user write. Integration/unit tests must never depend on that download (sandboxed and
 * CI environments block it), so `tests/helpers/app.ts` seeds the temp data dir with this stub when no
 * real binary is available.
 *
 * It answers only the two invocations the panel makes while managing users:
 *   sudoku -keygen                 -> "Master Public Key: <hex>" / "Master Private Key: <hex>"
 *   sudoku -keygen -more <priv>    -> "Split Private Key: <hex>"
 *
 * It implements NO Sudoku protocol logic. Any test that needs real core behaviour must set SUDOKU_BIN
 * to a real binary (see tests/helpers/sudoku-bin.ts); those suites run instead of this stub, never
 * against it.
 */
import { randomBytes } from 'node:crypto';

const hex = (bytes) => randomBytes(bytes).toString('hex');
const args = process.argv.slice(2);

if (args[0] === '-keygen' && args[1] === '-more') {
  // 64-byte key: what the real `-keygen -more` prints.
  process.stdout.write(`Split Private Key: ${hex(64)}\n`);
  process.exit(0);
}

if (args[0] === '-keygen') {
  process.stdout.write(`Master Public Key: ${hex(32)}\nMaster Private Key: ${hex(64)}\n`);
  process.exit(0);
}

process.stderr.write(`sudoku-stub: unsupported invocation "${args.join(' ')}" — set SUDOKU_BIN to a real core for these tests\n`);
process.exit(2);
