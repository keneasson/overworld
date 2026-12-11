// The single table, and the only file that talks to DynamoDB. A JSON-file copy of the
// same table runs local dev and the tests, so they exercise the same keys and access
// patterns as AWS.
//
// Both adapters offer the same operations:
//   get(key)                                         -> item | null
//   put(item)                                        replaces the whole item
//   delete(key)
//   query({ pk, skBeginsWith, skFrom, skTo, index, newestFirst })  -> every matching item, all pages
//                                                    (skFrom: sort keys from this one on; skTo: up to this one)
//   write({ puts, deletes })                         batched, retried while throttled
//   transact({ puts, deletes })                      all or nothing, at most 100 items (the outbox)
//   claim(key, { owner, until, now })                -> true if this owner now holds the lease: nobody did,
//                                                    it ran out, or it was already this owner's
//   create(item)                                     -> true if it was put, false if an item with its key exists
//   count(key, { limit, expiresAt })                 -> the count after adding one, or null if it already reached `limit`
//   reserve(key, { n, floor })                       -> the last of `n` numbers taken atomically from a counter, every one above
//                                                    `floor` and above any number it gave before, so none is given twice
//   claimAll(items, { owner, now })                  -> true if this owner now holds every item (each has `until`), all or none:
//                                                    nobody held one, its hold ran out, or it was already this owner's
//   release(key, { owner, until })                   -> true if it was deleted: it was this owner's (and held until `until`)
//   swap(item, version)                              -> true if the item was written: the row held `version` (0 = no row yet) at that moment, else false and nothing changes
//   scan()                                           every item; for migrations and backups only
//
// `expiresAt` (seconds since 1970) is the table's TTL: DynamoDB deletes such items some time after, so a read still checks it.

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export const INDEXES = { GSI1: { pk: 'GSI1PK', sk: 'GSI1SK' } };
const BASE = { pk: 'PK', sk: 'SK' };

export function createTable(env = process.env) {
  return env.TABLE_NAME ? dynamoTable(env.TABLE_NAME) : fileTable(env.DATA_FILE ?? '.data/table.json');
}

export async function dynamoTable(tableName, { region } = {}) {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, QueryCommand, BatchWriteCommand, ScanCommand, TransactWriteCommand, UpdateCommand } = await import('@aws-sdk/lib-dynamodb');
  const db = DynamoDBDocumentClient.from(new DynamoDBClient(region ? { region } : {}), {
    marshallOptions: { removeUndefinedValues: true, convertEmptyValues: false },
  });

  async function all(command, input) {
    const items = [];
    let ExclusiveStartKey;
    do {
      const res = await db.send(new command({ ...input, TableName: tableName, ExclusiveStartKey }));
      items.push(...res.Items);
      ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  return {
    async get(key) {
      return (await db.send(new GetCommand({ TableName: tableName, Key: key }))).Item ?? null;
    },
    async put(item) {
      await db.send(new PutCommand({ TableName: tableName, Item: item }));
    },
    async delete(key) {
      await db.send(new DeleteCommand({ TableName: tableName, Key: key }));
    },
    async query({ pk, skBeginsWith, skFrom, skTo, index, newestFirst = false }) {
      const names = index ? INDEXES[index] : BASE;
      const sk = skBeginsWith ?? skFrom;
      const between = skBeginsWith == null && skFrom != null && skTo != null;
      const range = skBeginsWith != null ? ' AND begins_with(#sk, :sk)' : between ? ' AND #sk BETWEEN :sk AND :to' : skFrom != null ? ' AND #sk >= :sk' : '';
      return all(QueryCommand, {
        IndexName: index,
        KeyConditionExpression: `#pk = :pk${range}`,
        ExpressionAttributeNames: range ? { '#pk': names.pk, '#sk': names.sk } : { '#pk': names.pk },
        ExpressionAttributeValues: range ? { ':pk': pk, ':sk': sk, ...(between ? { ':to': skTo } : {}) } : { ':pk': pk },
        ScanIndexForward: !newestFirst,
      });
    },
    async write({ puts = [], deletes = [] }) {
      // Puts go first, so a write that fails part-way leaves extra items rather than holes.
      const requests = [...puts.map((Item) => ({ PutRequest: { Item } })), ...deletes.map((Key) => ({ DeleteRequest: { Key } }))];
      for (let i = 0; i < requests.length; i += 25) {
        let pending = { [tableName]: requests.slice(i, i + 25) };
        for (let attempt = 0; pending && Object.keys(pending).length; attempt++) {
          if (attempt > 8) throw new Error('DynamoDB batch write kept throttling');
          if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
          pending = (await db.send(new BatchWriteCommand({ RequestItems: pending }))).UnprocessedItems;
        }
      }
    },
    async transact({ puts = [], deletes = [] }) {
      if (puts.length + deletes.length > 100) throw new Error('A transaction holds at most 100 items');
      const TransactItems = [...puts.map((Item) => ({ Put: { TableName: tableName, Item } })), ...deletes.map((Key) => ({ Delete: { TableName: tableName, Key } }))];
      await db.send(new TransactWriteCommand({ TransactItems }));
    },
    async claim(key, { owner, until, now }) {
      try {
        await db.send(
          new PutCommand({
            TableName: tableName,
            Item: { ...key, entity: 'lease', owner, until },
            ConditionExpression: 'attribute_not_exists(PK) OR #until < :now OR #owner = :owner',
            ExpressionAttributeNames: { '#until': 'until', '#owner': 'owner' },
            ExpressionAttributeValues: { ':now': now, ':owner': owner },
          }),
        );
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async create(item) {
      try {
        await db.send(new PutCommand({ TableName: tableName, Item: item, ConditionExpression: 'attribute_not_exists(PK)' }));
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async swap(item, version) {
      try {
        await db.send(
          new PutCommand({
            TableName: tableName,
            Item: item,
            ConditionExpression: version ? '#v = :v' : 'attribute_not_exists(PK)',
            ...(version ? { ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': version } } : {}),
          }),
        );
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async count(key, { limit, expiresAt }) {
      try {
        const res = await db.send(
          new UpdateCommand({
            TableName: tableName,
            Key: key,
            UpdateExpression: 'ADD #n :one SET #exp = :exp, #entity = :entity',
            ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit',
            ExpressionAttributeNames: { '#n': 'n', '#exp': 'expiresAt', '#entity': 'entity' },
            ExpressionAttributeValues: { ':one': 1, ':limit': limit, ':exp': expiresAt, ':entity': 'limit' },
            ReturnValues: 'UPDATED_NEW',
          }),
        );
        return res.Attributes.n;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return null;
        throw err;
      }
    },
    async reserve(key, { n, floor = 0 }) {
      // ADD when the counter is already above the floor; otherwise start it there. Each is conditional, so two writers
      // racing can never both take the same numbers: the loser's condition fails and it goes round again.
      const names = { '#n': 'n', '#entity': 'entity' };
      for (let tries = 0; tries < 10; tries++) {
        try {
          const res = await db.send(
            new UpdateCommand({ TableName: tableName, Key: key, UpdateExpression: 'ADD #n :k SET #entity = :entity', ConditionExpression: '#n >= :floor', ExpressionAttributeNames: names, ExpressionAttributeValues: { ':k': n, ':floor': floor, ':entity': 'counter' }, ReturnValues: 'UPDATED_NEW' }),
          );
          return res.Attributes.n;
        } catch (err) {
          if (err.name !== 'ConditionalCheckFailedException') throw err;
        }
        try {
          await db.send(
            new UpdateCommand({ TableName: tableName, Key: key, UpdateExpression: 'SET #n = :start, #entity = :entity', ConditionExpression: 'attribute_not_exists(#n) OR #n < :floor', ExpressionAttributeNames: names, ExpressionAttributeValues: { ':start': floor + n, ':floor': floor, ':entity': 'counter' } }),
          );
          return floor + n;
        } catch (err) {
          if (err.name !== 'ConditionalCheckFailedException') throw err;
        }
      }
      throw new Error('The counter is too busy: try again');
    },
    async claimAll(items, { owner, now }) {
      if (items.length > 100) throw new Error('A transaction holds at most 100 items');
      try {
        await db.send(
          new TransactWriteCommand({
            TransactItems: items.map((Item) => ({
              Put: {
                TableName: tableName,
                Item: { ...Item, owner },
                ConditionExpression: 'attribute_not_exists(PK) OR #until < :now OR #owner = :owner',
                ExpressionAttributeNames: { '#until': 'until', '#owner': 'owner' },
                ExpressionAttributeValues: { ':now': now, ':owner': owner },
              },
            })),
          }),
        );
        return true;
      } catch (err) {
        if (err.name === 'TransactionCanceledException') return false;
        throw err;
      }
    },
    async release(key, { owner, until }) {
      try {
        await db.send(
          new DeleteCommand({
            TableName: tableName,
            Key: key,
            ConditionExpression: until ? '#owner = :owner AND #until = :until' : '#owner = :owner',
            ExpressionAttributeNames: until ? { '#owner': 'owner', '#until': 'until' } : { '#owner': 'owner' },
            ExpressionAttributeValues: until ? { ':owner': owner, ':until': until } : { ':owner': owner },
          }),
        );
        return true;
      } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async scan() {
      return all(ScanCommand, {});
    },
  };
}

export function fileTable(path) {
  let items = null;
  let writing = Promise.resolve();
  const at = (key) => `${key.PK}\u0000${key.SK}`;
  const clone = (v) => structuredClone(v);

  async function load() {
    if (items) return items;
    try {
      items = new Map(JSON.parse(await readFile(path, 'utf8')).items.map((it) => [at(it), it]));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      items = new Map();
    }
    return items;
  }
  async function save() {
    // Like the TTL in AWS, if sooner: expired items go.
    const now = Date.now() / 1000;
    for (const [k, it] of items) if (it.expiresAt && it.expiresAt <= now) items.delete(k);
    const snapshot = JSON.stringify({ items: [...items.values()] }, null, 1);
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, snapshot);
      await rename(`${path}.tmp`, path);
    });
    await writing;
  }

  return {
    async get(key) {
      const it = (await load()).get(at(key));
      return it ? clone(it) : null;
    },
    async put(item) {
      (await load()).set(at(item), clone(item));
      await save();
    },
    async delete(key) {
      (await load()).delete(at(key));
      await save();
    },
    async query({ pk, skBeginsWith, skFrom, skTo, index, newestFirst = false }) {
      // Like DynamoDB: an index only holds items that carry its keys, sorted by its sort key.
      const names = index ? INDEXES[index] : BASE;
      const out = [...(await load()).values()].filter(
        (it) => it[names.pk] === pk && it[names.sk] != null && (skBeginsWith == null || it[names.sk].startsWith(skBeginsWith)) && (skFrom == null || it[names.sk] >= skFrom) && (skTo == null || it[names.sk] <= skTo),
      );
      out.sort((a, b) => (a[names.sk] < b[names.sk] ? -1 : a[names.sk] > b[names.sk] ? 1 : 0));
      if (newestFirst) out.reverse();
      return out.map(clone);
    },
    async write({ puts = [], deletes = [] }) {
      const all = await load();
      for (const it of puts) all.set(at(it), clone(it));
      for (const key of deletes) all.delete(at(key));
      await save();
    },
    async transact({ puts = [], deletes = [] }) {
      if (puts.length + deletes.length > 100) throw new Error('A transaction holds at most 100 items');
      // One in-memory change and one save: all or nothing already.
      const all = await load();
      for (const it of puts) all.set(at(it), clone(it));
      for (const key of deletes) all.delete(at(key));
      await save();
    },
    async claim(key, { owner, until, now }) {
      const all = await load();
      const held = all.get(at(key));
      if (held && held.until >= now && held.owner !== owner) return false;
      all.set(at(key), { ...key, entity: 'lease', owner, until });
      await save();
      return true;
    },
    async create(item) {
      const all = await load();
      if (all.has(at(item))) return false;
      all.set(at(item), clone(item));
      await save();
      return true;
    },
    async swap(item, version) {
      const all = await load();
      if ((all.get(at(item))?.version ?? 0) !== version) return false;
      all.set(at(item), clone(item));
      await save();
      return true;
    },
    async count(key, { limit, expiresAt }) {
      const all = await load();
      const held = all.get(at(key));
      if ((held?.n ?? 0) >= limit) return null;
      const n = (held?.n ?? 0) + 1;
      all.set(at(key), { ...key, entity: 'limit', n, expiresAt });
      await save();
      return n;
    },
    async reserve(key, { n, floor = 0 }) {
      const all = await load();
      const last = Math.max(all.get(at(key))?.n ?? 0, floor) + n;
      all.set(at(key), { ...key, entity: 'counter', n: last });
      await save();
      return last;
    },
    async claimAll(list, { owner, now }) {
      const all = await load();
      if (list.some((it) => { const held = all.get(at(it)); return held && held.until >= now && held.owner !== owner; })) return false;
      for (const it of list) all.set(at(it), clone({ ...it, owner }));
      await save();
      return true;
    },
    async release(key, { owner, until }) {
      const all = await load();
      const held = all.get(at(key));
      if (!held || held.owner !== owner || (until && held.until !== until)) return false;
      all.delete(at(key));
      await save();
      return true;
    },
    async scan() {
      return [...(await load()).values()].map(clone);
    },
  };
}
