/**
 * Local account auth — zero dependencies.
 *
 * Passwords are hashed with scrypt (per-user salt, timing-safe compare) and
 * sessions are opaque random tokens stored server-side in the user's
 * KeyValueStore. The app never sees raw passwords; the server never logs them.
 * Everything is local: no email, no external identity providers, no phone
 * home. Delete the data dir to wipe all accounts.
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { KeyValueStore } from '@voice-reader/core';
import { getJSON, setJSON } from '@voice-reader/core';

export const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
export const MIN_PASSWORD_LENGTH = 6;

interface UserRecord {
  username: string;
  salt: string;
  hash: string;
  createdAt: string;
}

const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 } as const;

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32, SCRYPT_OPTS).toString('hex');
}

function timingSafe(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function validUsername(username: string): boolean {
  return USERNAME_RE.test(username);
}

export function validPassword(password: string): boolean {
  return typeof password === 'string' && password.length >= MIN_PASSWORD_LENGTH;
}

export class AuthStore {
  constructor(private readonly store: KeyValueStore) {}

  private userKey(username: string): string {
    return `auth:user:${username.toLowerCase()}`;
  }

  private sessionKey(token: string): string {
    return `auth:session:${token}`;
  }

  async userExists(username: string): Promise<boolean> {
    return (await this.store.get(this.userKey(username))) !== null;
  }

  async register(username: string, password: string): Promise<UserRecord> {
    const name = username.trim();
    if (!validUsername(name)) {
      throw new Error('Username must be 3-24 characters: letters, numbers, underscore.');
    }
    if (!validPassword(password)) {
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    const lower = name.toLowerCase();
    if (await this.userExists(lower)) {
      throw new Error('That username is already taken. Try logging in instead.');
    }
    const salt = randomBytes(16).toString('hex');
    const user: UserRecord = {
      username: name,
      salt,
      hash: hashPassword(password, salt),
      createdAt: new Date().toISOString(),
    };
    await setJSON(this.store, this.userKey(lower), user);
    return user;
  }

  async verify(username: string, password: string): Promise<UserRecord | null> {
    const raw = await this.store.get(this.userKey(username.trim().toLowerCase()));
    if (!raw) return null;
    let user: UserRecord;
    try {
      user = JSON.parse(raw) as UserRecord;
    } catch {
      return null;
    }
    if (!timingSafe(hashPassword(password, user.salt), user.hash)) return null;
    return user;
  }

  async createSession(username: string): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await this.store.set(this.sessionKey(token), username.toLowerCase());
    return token;
  }

  /** Username for a valid session token, or null. */
  async usernameForToken(token: string): Promise<string | null> {
    if (!token || token.length < 16) return null;
    const raw = await this.store.get(this.sessionKey(token));
    // A logged-out session is stored as an empty tombstone. Treat it as
    // invalid rather than returning an empty username as an authenticated user.
    return raw?.trim() ? raw : null;
  }

  async destroySession(token: string): Promise<void> {
    await this.store.set(this.sessionKey(token), '');
  }
}
