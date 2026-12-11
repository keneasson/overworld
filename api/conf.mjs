// Shared config (#688): a value is saved encrypted and only ever read back by Overworld's own code, never by a route (CONF-05).
// Envelope encryption: each save asks KMS for a fresh data key, encrypts the value with it (AES-256-GCM) and keeps only the
// encrypted data key and the ciphertext. The encryption context names the project, the environment and the entry, so a copy in
// another place fails to decrypt. `kms` is { generateDataKey(context) -> { plaintext, encrypted }, decrypt(encrypted, context) -> plaintext }:
// AWS KMS in api/aws.mjs, an in-memory one in tests. Nothing here logs or returns a value.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { ValidationError } from '../shared/schema.js';

const ENV = /^[a-z][a-z0-9-]{0,30}$/;
const NAME = /^[\w.-]{1,100}$/;
const MAX_VALUE = 150_000; // characters: one entry stays well inside a table item (400 KB)

export class ConfError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const contextOf = (projectId, env, name) => ({ project: projectId, environment: env, entry: name });
const aadOf = (context) => Buffer.from(JSON.stringify([context.project, context.environment, context.entry]));

// Short, so it says "this changed" without helping anyone guess a secret; the place is mixed in so equal values elsewhere differ.
const fingerprint = (projectId, env, name, value) => createHash('sha256').update(`${projectId}\n${env}\n${name}\n${value}`).digest('hex').slice(0, 8);

/** What anyone may see of an entry: never the value, never its ciphertext. */
const metaOf = ({ env, name, version, fingerprint: fp, by, at, history }) => ({ env, name, version, fingerprint: fp, by, at, history });

export function createConf({ model, kms, clock = Date.now }) {
  const check = (env, name) => {
    if (!ENV.test(String(env))) throw new ValidationError('environment: lower-case letters, digits and dashes, starting with a letter');
    if (name != null && !NAME.test(String(name))) throw new ValidationError('name: letters, digits, dots, dashes and underscores');
  };

  async function seal(projectId, env, name, value) {
    const context = contextOf(projectId, env, name);
    const { plaintext, encrypted } = await kms.generateDataKey(context);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', plaintext, iv);
    cipher.setAAD(aadOf(context));
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    plaintext.fill(0);
    return { key: encrypted.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
  }

  const conflict = (held) => new ConfError(409, `${held.by} changed ${held.name} at ${held.at} (version ${held.version}): fetch it first, or overwrite it explicitly`, { conflict: { name: held.name, by: held.by, at: held.at, version: held.version } });

  return {
    /**
     * Save a value. `base` is the version the saver saw (0 or left out for a new entry); if the store holds a newer one nothing is
     * written and the saver is told who changed it and when (CONF-07). `overwrite` replaces whatever is held. The old value is not kept (CONF-06).
     */
    async set(projectId, env, name, value, { by = 'Someone', base = 0, overwrite = false } = {}) {
      check(env, name);
      if (typeof value !== 'string' || !value) throw new ValidationError('value: expected a non-empty string');
      if (value.length > MAX_VALUE) throw new ValidationError(`value: at most ${MAX_VALUE} characters`);
      const sealed = await seal(projectId, env, name, value);
      for (let tries = 0; tries < 3; tries++) {
        const held = await model.conf.get(projectId, env, name);
        const version = held?.version ?? 0;
        if (!overwrite && version !== (Number(base) || 0)) throw conflict(held);
        const at = new Date(clock()).toISOString();
        const fp = fingerprint(projectId, env, name, value);
        const entry = { env, name, version: version + 1, fingerprint: fp, by: String(by).slice(0, 80), at, blob: sealed, history: [...(held?.history ?? []), { version: version + 1, fingerprint: fp, by: String(by).slice(0, 80), at }] };
        if (await model.conf.put(projectId, entry, version)) return metaOf(entry);
        // Another save landed between the read and the write: the write was refused. Look again (an overwrite goes on top of it).
      }
      const held = await model.conf.get(projectId, env, name);
      if (!overwrite && held) throw conflict(held);
      throw new ConfError(409, 'This entry is being changed at the moment: try again');
    },

    /** Entries of an environment: names, versions, fingerprints, who and when. Never values. */
    async list(projectId, env) {
      check(env);
      return (await model.conf.list(projectId, env)).map(metaOf);
    },

    /** One entry's version, fingerprint and history, or null. Never its value. */
    async meta(projectId, env, name) {
      check(env, name);
      const it = await model.conf.get(projectId, env, name);
      return it ? metaOf(it) : null;
    },

    /** The value, for Overworld's own code to use (an AI provider's key, #769); no route calls this. Null if there is none. */
    async reveal(projectId, env, name) {
      check(env, name);
      const it = await model.conf.get(projectId, env, name);
      if (!it) return null;
      const context = contextOf(projectId, env, name);
      const key = await kms.decrypt(Buffer.from(it.blob.key, 'base64'), context);
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(it.blob.iv, 'base64'));
      decipher.setAAD(aadOf(context));
      decipher.setAuthTag(Buffer.from(it.blob.tag, 'base64'));
      const value = Buffer.concat([decipher.update(Buffer.from(it.blob.ct, 'base64')), decipher.final()]).toString('utf8');
      key.fill(0);
      return value;
    },

    /** Remove an entry. */
    async remove(projectId, env, name) {
      check(env, name);
      await model.conf.delete(projectId, env, name);
    },
  };
}
