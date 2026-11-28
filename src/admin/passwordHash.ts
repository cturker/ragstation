import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * scrypt password hashes of the admin users ("scrypt$N$r$p$keyLen$salt$key", base64url). Hashing runs on the
 * libuv thread pool (async), so a login never blocks the event loop and other requests keep being answered.
 */

const SCRYPT_PREFIX = "scrypt";
const DEFAULT_SCRYPT_COST = 16384;
const DEFAULT_SCRYPT_BLOCK_SIZE = 8;
const DEFAULT_SCRYPT_PARALLELIZATION = 1;
const DEFAULT_KEY_LENGTH = 64;

/** Passwords of admin users: long enough to resist guessing, short enough to hash cheaply. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

export type PasswordHashParts = {
  cost: number;
  blockSize: number;
  parallelization: number;
  keyLength: number;
  salt: Buffer;
  derivedKey: Buffer;
};

export function parsePasswordHash(passwordHash: string): PasswordHashParts {
  const parts = passwordHash.split("$");
  if (parts.length !== 7 || parts[0] !== SCRYPT_PREFIX) {
    throw new Error("Invalid scrypt password hash format.");
  }

  const cost = Number(parts[1]);
  const blockSize = Number(parts[2]);
  const parallelization = Number(parts[3]);
  const keyLength = Number(parts[4]);
  const salt = Buffer.from(parts[5] || "", "base64url");
  const derivedKey = Buffer.from(parts[6] || "", "base64url");

  if (!Number.isInteger(cost) || cost <= 0 || !Number.isInteger(blockSize) || blockSize <= 0 ||
    !Number.isInteger(parallelization) || parallelization <= 0 || !Number.isInteger(keyLength) || keyLength <= 0 ||
    salt.length === 0 || derivedKey.length === 0) {
    throw new Error("Invalid scrypt password hash parameters.");
  }

  return { cost, blockSize, parallelization, keyLength, salt, derivedKey };
}

function derive(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { ...options, maxmem: 64 * 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export async function hashPassword(password: string, options: {
  salt?: Buffer;
  cost?: number;
  blockSize?: number;
  parallelization?: number;
  keyLength?: number;
} = {}): Promise<string> {
  const salt = options.salt ?? randomBytes(16);
  const cost = options.cost ?? DEFAULT_SCRYPT_COST;
  const blockSize = options.blockSize ?? DEFAULT_SCRYPT_BLOCK_SIZE;
  const parallelization = options.parallelization ?? DEFAULT_SCRYPT_PARALLELIZATION;
  const keyLength = options.keyLength ?? DEFAULT_KEY_LENGTH;
  const derivedKey = await derive(password, salt, keyLength, { N: cost, r: blockSize, p: parallelization });

  return [
    SCRYPT_PREFIX,
    String(cost),
    String(blockSize),
    String(parallelization),
    String(keyLength),
    salt.toString("base64url"),
    derivedKey.toString("base64url"),
  ].join("$");
}

export async function verifyPasswordHash(password: string, passwordHash: string): Promise<boolean> {
  const parsed = parsePasswordHash(passwordHash);
  const candidate = await derive(password, parsed.salt, parsed.keyLength, {
    N: parsed.cost,
    r: parsed.blockSize,
    p: parsed.parallelization,
  });
  return candidate.length === parsed.derivedKey.length && timingSafeEqual(candidate, parsed.derivedKey);
}

/** A random password for a reset (shown once): 18 random bytes, 24 characters. */
export function generatePassword(): string {
  return randomBytes(18).toString("base64url");
}
