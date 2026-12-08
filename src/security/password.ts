import crypto from 'node:crypto';
import { argon2id, argon2Verify } from 'hash-wasm';

/** Argon2id (RFC 9106 "second recommended" profile scaled for small hosts): 19 MiB, t=2, p=1. Pure WASM — no native module. */
const PARAMS = { memorySize: 19456, iterations: 2, parallelism: 1, hashLength: 32 };

export async function hashPassword(password: string): Promise<string> {
  return argon2id({ password, salt: crypto.randomBytes(16), ...PARAMS, outputType: 'encoded' });
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored.startsWith('$argon2id$')) return false;
  try {
    return await argon2Verify({ password, hash: stored });
  } catch {
    return false;
  }
}

export function passwordProblems(password: string): string | null {
  if (password.length < 10) return 'رمز عبور باید حداقل ۱۰ نویسه باشد / at least 10 characters';
  if (password.length > 256) return 'رمز عبور بیش از حد طولانی است / too long';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  if (classes < 2) return 'رمز عبور باید ترکیبی از حداقل دو نوع نویسه باشد / mix at least two character classes';
  return null;
}
