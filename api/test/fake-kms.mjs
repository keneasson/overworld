// An in-memory stand-in for AWS KMS, behind the same interface as api/aws.mjs's awsKms: a data key is wrapped under a master key
// and only opens again for the encryption context it was made with.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const aad = (c) => Buffer.from(JSON.stringify(Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1))));

export function fakeKms() {
  const master = randomBytes(32);
  return {
    async generateDataKey(context) {
      const plaintext = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(aad(context));
      const wrapped = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return { plaintext, encrypted: Buffer.concat([iv, cipher.getAuthTag(), wrapped]) };
    },
    async decrypt(encrypted, context) {
      const decipher = createDecipheriv('aes-256-gcm', master, encrypted.subarray(0, 12));
      decipher.setAAD(aad(context));
      decipher.setAuthTag(encrypted.subarray(12, 28));
      return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
    },
  };
}
