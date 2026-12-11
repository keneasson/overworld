// Shared config (#688): one row per entry in an environment, holding the value only as ciphertext (CONF-05) and a short history of
// who changed it and when, never what it was (CONF-06). The row's `version` is what a save is based on (CONF-07).

import { keys, strip } from '../keys.mjs';

const HISTORY = 100; // history rows kept on an entry: small, and a row stays far inside 400 KB

export function conf(table) {
  return {
    /** GetItem: one entry as stored (ciphertext included, so only the vault should ask), or null. */
    async get(projectId, env, name) {
      const it = await table.get(keys.conf(projectId, env, name));
      return it ? strip(it) : null;
    },

    /** Query begins_with(SK, CONF#<env>#): an environment's entries, by name. */
    async list(projectId, env) {
      return (await table.query(keys.confOf(projectId, env))).map(strip);
    },

    /** Conditional PutItem: writes the entry only if the row still holds `version` (0: none yet). False, and nothing written, if it moved. */
    async put(projectId, entry, version) {
      const history = [...(entry.history ?? [])].slice(-HISTORY);
      return table.swap({ ...keys.conf(projectId, entry.env, entry.name), entity: 'conf', ...entry, history }, version);
    },

    /** DeleteItem. */
    async delete(projectId, env, name) {
      await table.delete(keys.conf(projectId, env, name));
    },
  };
}
