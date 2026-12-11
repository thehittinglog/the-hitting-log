const assert = require("assert");

const values = new Map();
global.localStorage = {
  getItem(key) { return values.has(key) ? values.get(key) : null; },
  setItem(key, value) { values.set(key, String(value)); },
  removeItem(key) { values.delete(key); },
};

const { createStore, recordKey } = require("../scripts/offline-game-store.js");

(async () => {
  const userOne = await createStore("user-one");
  const userTwo = await createStore("user-two");
  const firstDraft = { id: "game-1", status: "in_progress", opponent: "A", _sync: { clientRevision: 1 } };
  const newestDraft = { ...firstDraft, opponent: "B", _sync: { clientRevision: 2 } };

  await userOne.saveGame(firstDraft);
  await userOne.saveGame(newestDraft);
  await userOne.queueMutation({ gameId: "game-1", game: firstDraft, revision: 1 });
  await userOne.queueMutation({ gameId: "game-1", game: newestDraft, revision: 2 });

  assert.equal((await userOne.loadGames()).length, 1, "stable ids must prevent duplicate local games");
  assert.equal((await userOne.loadGames())[0].opponent, "B", "latest device save must win locally");
  assert.equal((await userOne.loadMutations()).length, 1, "pending writes must coalesce by game id");
  assert.equal((await userOne.loadMutations())[0].revision, 2, "the queue must retain the newest revision");
  assert.deepEqual(await userTwo.loadGames(), [], "drafts must be isolated by authenticated user");

  await userOne.acknowledgeMutation("game-1", 1);
  assert.equal((await userOne.loadMutations()).length, 1, "an older acknowledgement must not remove a newer write");
  await userOne.acknowledgeMutation("game-1", 2);
  assert.equal((await userOne.loadMutations()).length, 0, "acknowledged writes should leave the queue");
  assert.equal(recordKey("user-one", "game-1"), "user-one:game-1");

  await userOne.deleteGame("game-1");
  assert.deepEqual(await userOne.loadGames(), [], "discard must remove the device draft");

  await userOne.saveGame(newestDraft);
  await userOne.queueMutation({ gameId: "game-1", game: newestDraft, revision: 3 });
  await userOne.queueDelete("game-1", 4);
  assert.deepEqual(await userOne.loadGames(), [], "a discard tombstone must atomically hide the local draft");
  const deleteQueue = await userOne.loadMutations();
  assert.equal(deleteQueue.length, 1, "discard must replace any delayed upsert for the same game");
  assert.equal(deleteQueue[0].type, "delete", "discard must persist a durable tombstone");

  await userOne.saveGameMutation(firstDraft, { type: "upsert", gameId: "game-1", game: firstDraft, revision: 5 });
  assert.equal((await userOne.loadGames())[0].id, "game-1", "atomic saves must persist the recoverable game");
  assert.equal((await userOne.loadMutations())[0].revision, 5, "atomic saves must persist the matching sync mutation");
  console.log("offline-game-store tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
