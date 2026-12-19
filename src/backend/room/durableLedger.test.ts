import assert from "node:assert/strict";
import test from "node:test";
import {
  PlatformDataError,
  type GameDataRecord,
  type GameDataWriteRequest,
} from "@randseed/server-sdk";
import { computeActionGuardFromNormalizedState } from "./actionGuardAll";
import { createHostedRoomServer } from "./durableLedger";
import { readRoomPlayerState, mapAllRoomTablesFromSnapshot } from "../../store/game/snapshotMapper";
import type { BlackjackPlayerInput, RoyalBlackjackRoomState, WalletStanding } from "./types";

class WalletData {
  readonly rows = new Map<string, GameDataRecord<unknown>>();
  readonly attempts: GameDataWriteRequest<unknown>[] = [];
  readonly schemas = new Map<string, number>();
  readonly calls: string[] = [];
  disabled = false;
  scopeUnavailable = false;
  unavailableReads = false;
  failWriteBeforeCommit = false;
  loseResponseAfterCommit = false;
  loseReadbackAfterCommit = false;

  async registerSchema(collection: string, schema: { version: number }) {
    this.calls.push("schema:" + collection);
    if (this.disabled) throw new PlatformDataError(503, "GAME_DATA_DISABLED");
    if (this.scopeUnavailable) throw new PlatformDataError(503, "GAME_DATA_SCOPE_UNAVAILABLE");
    this.schemas.set(collection, schema.version);
  }

  async get<T>(collection: string, id: string): Promise<GameDataRecord<T> | null> {
    this.calls.push(`get:${collection}:${id}`);
    if (this.disabled) throw new PlatformDataError(503, "GAME_DATA_DISABLED");
    if (this.scopeUnavailable) throw new PlatformDataError(503, "GAME_DATA_SCOPE_UNAVAILABLE");
    if (this.unavailableReads) throw new PlatformDataError(503, "GAME_DATA_UNAVAILABLE");
    return structuredClone(this.rows.get(collection + ":" + id) ?? null) as GameDataRecord<T> | null;
  }

  async mutate<T>(request: GameDataWriteRequest<T>) {
    this.calls.push("mutate");
    this.attempts.push(structuredClone(request));
    if (this.failWriteBeforeCommit) {
      this.failWriteBeforeCommit = false;
      throw new TypeError("Connection dropped before the write");
    }
    for (const mutation of request.mutations) {
      const revision = this.rows.get(mutation.collection + ":" + mutation.id)?.revision ?? 0;
      if (revision !== mutation.expectedRevision) throw new PlatformDataError(409, "DATA_REVISION_CONFLICT");
    }
    const items = request.mutations.map((mutation) => {
      assert.equal(mutation.op, "put");
      if (mutation.op !== "put") throw new Error("Unexpected mutation");
      const { id, collection, value, expectedRevision } = mutation;
      const stored = { id, value, revision: expectedRevision + 1, deleted: false };
      this.rows.set(collection + ":" + id, structuredClone(stored));
      return { id, collection, revision: stored.revision, deleted: false };
    });
    if (this.loseResponseAfterCommit) {
      this.loseResponseAfterCommit = false;
      this.unavailableReads = this.loseReadbackAfterCommit;
      throw new TypeError("Connection dropped after committing the write");
    }
    return { idempotencyKey: request.idempotencyKey, items };
  }

  async standing(id: string) {
    const row = await this.get<WalletStanding>("playerStandings", id);
    assert.ok(row?.value);
    return row;
  }
}

const alice = "test-alice";
const bob = "test-bob";
const gameId = "royal-holdem-test";
type Server = ReturnType<typeof createHostedRoomServer>;

async function createRoom(server: Server, matchId: string, players = [alice]) {
  return (await server.init({ gameId, matchId, matchSeq: 1, players, options: { seed: 7 } })).state;
}

function playerInput(state: RoyalBlackjackRoomState, id: string, actionId: string, action: BlackjackPlayerInput) {
  const actionGuard = computeActionGuardFromNormalizedState(state, id, action);
  assert.ok(actionGuard);
  return { playerId: id, actionId, data: { ...action, actionGuard } };
}

function loadWallets(server: Server, state: RoyalBlackjackRoomState, tick: number, ids = state.players) {
  return server.tick({
    tick,
    elapsedSeconds: tick / 2,
    inputs: ids.map((id) => playerInput(state, id, `load-${id}-${tick}`, { action: "load_wallet" })),
  }, state, state.players);
}

async function createFundedRoom(server: Server, matchId: string, players = [alice]) {
  const room = await createRoom(server, matchId, players);
  const loaded = await loadWallets(server, room, 1);
  assert.deepEqual(loaded.actionResults?.map((result) => result.status), players.map(() => "applied"));
  return loaded.state;
}

async function sit(server: Server, state: RoyalBlackjackRoomState, tick: number, id: string, seatIndex: number) {
  const joined = await server.tick({
    tick,
    elapsedSeconds: tick / 2,
    inputs: [playerInput(state, id, "sit-" + tick, { action: "join_seat", seatIndex })],
  }, state, state.players);
  assert.equal(joined.actionResults?.[0].status, "applied");
  return joined.state;
}

function dealStep(state: RoyalBlackjackRoomState, tick: number) {
  return {
    tick,
    elapsedSeconds: tick / 2,
    inputs: [playerInput(state, alice, "deal-" + tick, { action: "start_game" })],
  };
}

test("init, idle ticks and joins need no Game Data admission, and an untracked player cannot spend", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  data.scopeUnavailable = true;
  const player = "readiness-0";
  const matchId = "synthetic-runtime-verification";
  const result = await server.init({
    gameId, matchId, matchSeq: 1, players: [player],
    options: { randomSeed: "ab".repeat(32), initialWalletCoins: { [player]: 99_999 } },
  });
  const state = result.state;
  assert.equal(result.joinable, true);
  assert.deepEqual(state.walletCoins, {});
  assert.equal(state.totalTokensIssued, 0);
  assert.deepEqual(state.walletLedger.accounts, {});
  const firstView = readRoomPlayerState(result.playerViews[player] as Record<string, unknown>, player, matchId);
  assert.equal(firstView?._privateState.walletStatus, "pending");
  assert.equal(firstView?._privateState.walletCoins, null);

  const idle = await server.tick({ tick: 1, elapsedSeconds: 0.5, inputs: [] }, state, [player]);
  assert.equal(idle.joinable, true);
  assert.equal(idle.state.phase, "betting");
  const attempted = await server.tick({
    tick: 2, elapsedSeconds: 1,
    inputs: [playerInput(idle.state, player, "unscoped-seat", { action: "join_seat", seatIndex: 0 })],
  }, idle.state, [player]);
  assert.deepEqual(attempted.actionResults, [
    { actionId: "unscoped-seat", status: "rejected", code: "WALLET_LOADING" },
  ]);
  assert.equal(attempted.state.seats[0].playerId, null);
  const joined = await server.onPlayerJoin(bob, attempted.state, [player, bob]);
  assert.deepEqual(joined.state.walletCoins, {});
  const outsiders = await loadWallets(server, joined.state, 3, [alice]);
  assert.equal(outsiders.actionResults?.[0].code, "PLAYER_NOT_IN_ROOM");
  assert.deepEqual(data.calls, []);

  const unavailable = await loadWallets(server, outsiders.state, 4, [player]);
  assert.equal(unavailable.actionResults?.[0].code, "GAME_DATA_SCOPE_UNAVAILABLE");
  assert.deepEqual(unavailable.state.walletCoins, {});
  assert.equal(unavailable.state.totalTokensIssued, 0);
  assert.equal(data.attempts.length, 0);
});

test("hosted wallet loading distinguishes legacy, missing, disabled, and deleted records", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const pending = await createRoom(server, "legacy", [alice, bob]);
  data.disabled = true;
  const disabled = await loadWallets(server, pending, 1, [alice]);
  assert.equal(disabled.actionResults?.[0].code, "GAME_DATA_DISABLED");
  assert.deepEqual(disabled.state.walletCoins, {});
  data.disabled = false;
  data.unavailableReads = true;
  const unavailable = await loadWallets(server, disabled.state, 2, [alice]);
  assert.equal(unavailable.actionResults?.[0].code, "GAME_DATA_UNAVAILABLE");
  assert.deepEqual(unavailable.state.walletCoins, {});
  assert.equal(unavailable.state.totalTokensIssued, 0);
  data.unavailableReads = false;

  data.rows.set("playerStandings:" + alice, {
    id: alice,
    revision: 4,
    deleted: false,
    value: { season: 1, netProfit: 250, handsPlayed: 12, handsWon: 5, blackjacks: 0, walletCoins: 1250, updatedAtMs: 12 },
  });
  const loaded = await server.tick({
    tick: 3, elapsedSeconds: 1.5,
    inputs: [
      playerInput(unavailable.state, alice, "load-alice", { action: "load_wallet" }),
      playerInput(unavailable.state, bob, "load-bob", { action: "load_wallet" }),
      playerInput(unavailable.state, bob, "premature-seat", { action: "join_seat", seatIndex: 0 }),
    ],
  }, unavailable.state, pending.players);
  assert.deepEqual(Object.fromEntries(loaded.actionResults?.map((result) => [result.actionId, result.code ?? result.status])),
    { "load-alice": "applied", "load-bob": "applied", "premature-seat": "WALLET_LOADING" });
  const state = loaded.state;
  assert.equal(data.schemas.get("playerStandings"), 3);
  assert.equal(state.walletCoins[alice], 1250);
  assert.equal(state.walletLedger.accounts[alice].revision, 4);
  assert.equal(state.walletCoins[bob], 1000);
  assert.equal(state.totalTokensIssued, 1000);
  assert.equal(state.seats[0].playerId, null);
  assert.equal(data.attempts.length, 0);

  const callCount = data.calls.length;
  const rejoined = await server.onPlayerJoin(alice, state, state.players);
  const reconnectLoad = await loadWallets(server, rejoined.state, 4, [alice]);
  assert.equal(reconnectLoad.actionResults?.[0].status, "applied");
  assert.equal(data.calls.length, callCount);
  assert.equal((reconnectLoad.playerViews as Record<string, any>)[alice].self.privateState.walletCoins, 1250);

  data.rows.set("playerStandings:" + alice, { id: alice, revision: 5, deleted: true, value: null });
  const retired = await loadWallets(server, await createRoom(server, "deleted"), 1);
  assert.equal(retired.actionResults?.[0].code, "WALLET_RETIRED");
  assert.deepEqual(retired.state.walletLedger.accounts, {});
});

test("only one concurrent room can reserve the same player's Coins", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const first = await sit(server, await createFundedRoom(server, "first"), 2, alice, 0);
  const second = await sit(server, await createFundedRoom(server, "second"), 2, alice, 0);
  const [winning, losing] = await Promise.all([
    server.tick(dealStep(first, 3), first, first.players),
    server.tick(dealStep(second, 3), second, second.players),
  ]);
  const hand = [winning, losing].find((result) => result.state.phase === "playing");
  const rejected = [winning, losing].find((result) => result.state.phase === "betting");
  assert.ok(hand && rejected);
  assert.equal(rejected.actionResults?.[0].code, "WALLET_CHANGED");
  assert.equal(rejected.state.walletCoins[alice], 0);
  const row = await data.standing(alice);
  assert.equal(row.value.reservedByMatch, hand.state.matchId);
  assert.equal(row.value.walletCoins, hand.state.walletCoins[alice]);
  assert.equal(row.revision, 1);
  assert.equal((rejected.playerViews[alice] as Record<string, any>).self.privateState.walletStatus, "in_use");
});

test("hosted profile and reward inputs cannot restore or mint Coins", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const state = await createFundedRoom(server, "client-wallet-inputs");
  const oldProfile = {
    action: "sync_profile" as const, name: "Test player",
    restoredWalletCoins: 50_000, restoredDailyClaimDay: "2099-01-01",
  };
  const tick = await server.tick({
    tick: 2, elapsedSeconds: 1,
    inputs: [
      playerInput(state, alice, "profile", oldProfile),
      { ...playerInput(state, alice, "daily", { action: "claim_refill" }), timestamp: Date.UTC(2026, 11, 19) },
      playerInput(state, alice, "purchase", { action: "buy_coins", usdAmount: 1 }),
    ],
  }, state, state.players);
  assert.deepEqual(tick.actionResults, [
    { actionId: "profile", status: "applied" },
    { actionId: "daily", status: "rejected", code: "DAILY_CLAIM_TIME_UNAVAILABLE" },
    { actionId: "purchase", status: "rejected", code: "PURCHASE_UNAVAILABLE" },
  ]);
  assert.equal(tick.state.walletCoins[alice], 1000);
  assert.equal(tick.state.lastDailyClaimDayByPlayer[alice], undefined);
  assert.equal(data.attempts.length, 0);
});

test("a tip cannot credit a recipient whose wallet is absent from the checkpoint", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const state = await sit(server, await createFundedRoom(server, "tip"), 2, alice, 0);
  const joined = await server.onPlayerJoin(bob, state, [alice, bob]);
  // Exercise the recipient independently of the earlier join-seat gate.
  joined.state.seats[2].playerId = bob;
  joined.state.seats[2].seatedAtElapsedSec = joined.state.elapsedSeconds;
  const tip = await server.tick({
    tick: 3, elapsedSeconds: 1.5,
    inputs: [playerInput(joined.state, alice, "tip-bob", { action: "tip_player", toPlayerId: bob, amount: 10 })],
  }, joined.state, joined.state.players);
  assert.equal(tip.actionResults?.[0].code, "WALLET_LOADING");
  assert.deepEqual(tip.state.walletCoins, { [alice]: 1000 });
  assert.equal(data.attempts.length, 0);
});

test("uncertain write repeats the identical batch and recovers a lost Room checkpoint after restart", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const charlie = "test-charlie";
  const pending = await createRoom(server, "replay", [alice, bob, charlie]);
  let state = (await loadWallets(server, pending, 1, [alice, bob])).state;
  state = await sit(server, state, 2, alice, 0);
  state = await sit(server, state, 3, bob, 1);

  data.failWriteBeforeCommit = true;
  const dealt = await server.tick(dealStep(state, 4), state, state.players);
  assert.equal(dealt.state.phase, "playing");
  assert.deepEqual(data.attempts[0], data.attempts[1]);
  assert.equal((await data.standing(alice)).value.reservedByMatch, state.matchId);
  assert.equal((await data.standing(bob)).value.reservedByMatch, state.matchId);

  const inPlay = dealt.state;
  const liveView = (dealt.playerViews as Record<string, any>)[alice];
  assert.equal(readRoomPlayerState({ ...liveView, seats: [] }, alice, state.matchId), null);
  assert.equal(readRoomPlayerState(liveView, bob, state.matchId), null);
  assert.equal(readRoomPlayerState(liveView, alice, "wrong-match"), null);
  assert.deepEqual(liveView.balances, {});
  const playable = readRoomPlayerState(liveView, alice, state.matchId);
  assert.ok(playable);
  const rendered = mapAllRoomTablesFromSnapshot(playable, {}).table_1;
  assert.ok(rendered.seats[0].hand?.cards.every((card) => !card.isHidden));
  assert.ok(rendered.seats[1].hand?.cards.every((card) => card.isHidden));
  assert.equal(rendered.seats[1].hand?.score, 0);
  assert.deepEqual(Object.keys(rendered.userBalances), [alice]);

  const actor = inPlay.seats[inPlay.currentTurnSeatIndex];
  const fold = {
    tick: 5, elapsedSeconds: 4,
    inputs: [
      playerInput(inPlay, charlie, "load-charlie", { action: "load_wallet" }),
      playerInput(inPlay, actor.playerId, "fold-5", { action: "fold", seatIndex: actor.seatIndex }),
    ],
  };
  data.loseResponseAfterCommit = true;
  data.loseReadbackAfterCommit = true;
  await assert.rejects(async () => server.tick(fold, inPlay, inPlay.players), { message: "GAME_DATA_UNAVAILABLE" });
  assert.equal(data.calls.includes("get:playerStandings:" + charlie), false);
  data.unavailableReads = false;
  const walletRevision = (await data.standing(alice)).revision;
  const attempts = data.attempts.length;
  const restarted = createHostedRoomServer(data);
  const replayed = await restarted.tick(fold, inPlay, inPlay.players);
  assert.equal(replayed.state.phase, "settled");
  assert.equal(replayed.state.walletCoins[charlie], 1000);
  assert.equal(data.attempts.length, attempts);
  assert.equal((await data.standing(alice)).revision, walletRevision);
  assert.equal((await data.standing(alice)).value.reservedByMatch, "");
  assert.deepEqual(replayed.broadcasts?.find((value: any) => value.type === "round:settled"), {
    type: "round:settled", tableId: "table_1", roundId: replayed.state.lastRoundSummary.roundId,
    pot: replayed.state.holdem.pot,
  });
  const closed = await restarted.isGameOver({ ...replayed.state, forceClose: true });
  assert.equal(closed.over, true);
  assert.equal(closed.summary?.scores, undefined);
  assert.equal(closed.summary?.customMetrics?.settlementUnit, undefined);
  const rounds = closed.summary?.customMetrics?.settledRounds as typeof state.matchSettledRounds;
  assert.ok(rounds[0].seatResults.every((seat) => seat.score === undefined && seat.handRankLabel === undefined));
  const newRoom = await createFundedRoom(restarted, "new-room", [alice, bob]);
  assert.deepEqual(newRoom.walletCoins, {
    [alice]: replayed.state.walletCoins[alice],
    [bob]: replayed.state.walletCoins[bob],
  });
  const missingCheckpoint = await loadWallets(restarted, await createRoom(restarted, "replay"), 1);
  assert.equal(missingCheckpoint.actionResults?.[0].code, "WALLET_CHECKPOINT_REQUIRED");
  assert.deepEqual(missingCheckpoint.state.walletCoins, {});
  assert.equal((await data.standing(alice)).value.handsPlayed, 1);
});

test("Room and Agent views reveal only eligible hands at an actual showdown", async () => {
  const server = createHostedRoomServer(new WalletData());
  const charlie = "test-charlie";
  let state = await createFundedRoom(server, "showdown", [alice, bob, charlie]);
  for (const [index, player] of state.players.entries()) {
    state = await sit(server, state, index + 2, player, index);
  }
  state = (await server.tick(dealStep(state, 5), state, state.players)).state;
  const foldedIndex = state.currentTurnSeatIndex;
  for (const [index, action] of (["fold", "all_in", "all_in"] as const).entries()) {
    const seat = state.seats[state.currentTurnSeatIndex];
    const result = await server.tick({
      tick: 6 + index,
      elapsedSeconds: 4 + index,
      inputs: [playerInput(state, seat.playerId, "turn-" + index, { action, seatIndex: seat.seatIndex })],
    }, state, state.players);
    assert.equal(result.actionResults?.[0].status, "applied");
    state = result.state;
  }
  assert.equal(state.phase, "dealer_turn");
  assert.ok((await server.tick({ tick: 9, elapsedSeconds: state.elapsedSeconds, inputs: [] }, state, state.players))
    .playerViews);
  const foldedPlayer = state.seats[foldedIndex].playerId;
  const request = (committedEvents: unknown[]) => ({
    context: {
      scope: { gameId, environment: "test", releaseVersion: "test-release" },
      roomId: "showdown-room", matchId: state.matchId, matchSeq: state.matchSeq,
      playerId: foldedPlayer, sequence: 1, tick: 8,
    },
    players: state.players,
    state: JSON.parse(JSON.stringify(state)),
    committedEvents: JSON.parse(JSON.stringify(committedEvents)),
  }) as Parameters<NonNullable<Server["projectAgentPlayerView"]>>[0];
  const runout = await server.projectAgentPlayerView(request([{
    type: "round:dealt", tableId: "table_1", privateWallet: 969_123,
  }]));
  const runoutView = runout.publicState as Record<string, any>;
  assert.ok(runoutView.seats.filter((seat: any) => seat.h).every((seat: any) =>
    seat.h.s === 0 && seat.h.c.every((card: string) => card === "??")));
  assert.deepEqual(runout.visibleEvents, [{ type: "round:dealt", tableId: "table_1" }]);

  let result;
  for (let tick = 10; tick < 15 && state.phase === "dealer_turn"; tick++) {
    result = await server.tick({ tick, elapsedSeconds: state.elapsedSeconds + 4, inputs: [] }, state, state.players);
    state = result.state;
  }
  assert.equal(state.phase, "settled");
  assert.equal(state.holdem.showdownReason, "showdown");
  const room = (result.playerViews as Record<string, any>)[alice];
  assert.ok(room.seats[foldedIndex].hand.cards.every((card: any) => card.isHidden));
  const shown = room.seats.filter((seat: any) => seat.hand && !seat.hand.folded);
  assert.equal(shown.length, 2);
  assert.ok(shown.every((seat: any) => seat.hand.score > 0 && seat.hand.cards.every((card: any) => !card.isHidden)));
  const showdown = await server.projectAgentPlayerView(request(result.broadcasts ?? []));
  const publicView = showdown.publicState as Record<string, any>;
  assert.ok(publicView.seats[foldedIndex].h.c.every((card: string) => card === "??"));
  const history = room.matchSettledRounds.at(-1);
  assert.equal(history.settlementUnit, undefined);
  assert.equal(history.seatResults.find((seat: any) => seat.seatIndex === foldedIndex).score, undefined);
});
