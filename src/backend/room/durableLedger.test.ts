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
  disabled = false;
  scopeUnavailable = false;
  unavailableReads = false;
  failWriteBeforeCommit = false;
  loseResponseAfterCommit = false;
  loseReadbackAfterCommit = false;

  async registerSchema(collection: string, schema: { version: number }) {
    if (this.disabled) throw new PlatformDataError(503, "GAME_DATA_DISABLED");
    if (this.scopeUnavailable) throw new PlatformDataError(503, "GAME_DATA_SCOPE_UNAVAILABLE");
    this.schemas.set(collection, schema.version);
  }

  async get<T>(collection: string, id: string): Promise<GameDataRecord<T> | null> {
    if (this.unavailableReads) throw new PlatformDataError(503, "GAME_DATA_UNAVAILABLE");
    return structuredClone(this.rows.get(collection + ":" + id) ?? null) as GameDataRecord<T> | null;
  }

  async mutate<T>(request: GameDataWriteRequest<T>) {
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

test("the runtime probe can initialize and tick without Game Data admission", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  data.scopeUnavailable = true;
  const player = "readiness-0";
  const matchId = "synthetic-runtime-verification";
  const result = await server.init({
    gameId, matchId, matchSeq: 1, players: [player],
    options: { randomSeed: "ab".repeat(32) },
  });
  const state = result.state;
  assert.equal(result.joinable, false);
  assert.equal(state.walletCoins[player], 0);
  assert.deepEqual(state.walletLedger.accounts, {});
  assert.equal(readRoomPlayerState(result.playerViews[player] as Record<string, unknown>, player, matchId), null);

  const idle = await server.tick({ tick: 1, elapsedSeconds: 0.5, inputs: [] }, state, [player]);
  assert.equal(idle.joinable, false);
  assert.equal(idle.state.phase, "betting");
  const attempted = await server.tick({
    tick: 2, elapsedSeconds: 1,
    inputs: [playerInput(idle.state, player, "unscoped-seat", { action: "join_seat", seatIndex: 0 })],
  }, idle.state, [player]);
  assert.deepEqual(attempted.actionResults, [
    { actionId: "unscoped-seat", status: "rejected", code: "WALLET_UNAVAILABLE" },
  ]);
  assert.equal(attempted.state.seats[0].playerId, null);
  assert.equal(data.attempts.length, 0);
  await assert.rejects(async () => server.onPlayerJoin(bob, idle.state, [player, bob]), {
    message: "GAME_DATA_SCOPE_UNAVAILABLE",
  });

  data.scopeUnavailable = false;
  const admitted = await createRoom(server, "admitted-room");
  assert.equal(admitted.walletCoins[alice], 1000);
  assert.equal(admitted.walletLedger.scopeUnavailable, undefined);
});

test("hosted wallet loading distinguishes legacy, missing, disabled, and deleted records", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  data.disabled = true;
  await assert.rejects(createRoom(server, "disabled"), { message: "GAME_DATA_DISABLED" });
  data.disabled = false;
  data.unavailableReads = true;
  await assert.rejects(createRoom(server, "unavailable"), { message: "GAME_DATA_UNAVAILABLE" });
  data.unavailableReads = false;

  data.rows.set("playerStandings:" + alice, {
    id: alice,
    revision: 4,
    deleted: false,
    value: { season: 1, netProfit: 250, handsPlayed: 12, handsWon: 5, blackjacks: 0, walletCoins: 1250, updatedAtMs: 12 },
  });
  const state = await createRoom(server, "legacy", [alice, bob]);
  assert.equal(data.schemas.get("playerStandings"), 3);
  assert.equal(state.walletCoins[alice], 1250);
  assert.equal(state.walletLedger.accounts[alice].revision, 4);
  assert.equal(state.walletCoins[bob], 1000);
  assert.equal(data.attempts.length, 0);
  const idle = await server.tick({ tick: 1, elapsedSeconds: 0.5, inputs: [] }, state, state.players);
  assert.equal((idle.playerViews as Record<string, any>)[alice].self.privateState.walletCoins, 1250);

  data.rows.set("playerStandings:" + alice, { id: alice, revision: 5, deleted: true, value: null });
  await assert.rejects(createRoom(server, "deleted"), { message: "WALLET_RETIRED" });
});

test("only one concurrent room can reserve the same player's Coins", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const first = await sit(server, await createRoom(server, "first"), 1, alice, 0);
  const second = await sit(server, await createRoom(server, "second"), 1, alice, 0);
  const [winning, losing] = await Promise.all([
    server.tick(dealStep(first, 2), first, first.players),
    server.tick(dealStep(second, 2), second, second.players),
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
});

test("hosted profile and reward inputs cannot restore or mint Coins", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  const state = await createRoom(server, "client-wallet-inputs");
  const oldProfile = {
    action: "sync_profile" as const, name: "Test player",
    restoredWalletCoins: 50_000, restoredDailyClaimDay: "2099-01-01",
  };
  const tick = await server.tick({
    tick: 1, elapsedSeconds: 0.5,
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

test("uncertain write repeats the identical batch and recovers a lost Room checkpoint after restart", async () => {
  const data = new WalletData();
  const server = createHostedRoomServer(data);
  let state = await createRoom(server, "replay", [alice, bob]);
  state = await sit(server, state, 1, alice, 0);
  state = await sit(server, state, 2, bob, 1);

  data.failWriteBeforeCommit = true;
  const dealt = await server.tick(dealStep(state, 3), state, state.players);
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
    tick: 4, elapsedSeconds: 4,
    inputs: [playerInput(inPlay, actor.playerId, "fold-4", { action: "fold", seatIndex: actor.seatIndex })],
  };
  data.loseResponseAfterCommit = true;
  data.loseReadbackAfterCommit = true;
  await assert.rejects(async () => server.tick(fold, inPlay, inPlay.players), { message: "GAME_DATA_UNAVAILABLE" });
  data.unavailableReads = false;
  const walletRevision = (await data.standing(alice)).revision;
  const attempts = data.attempts.length;
  const restarted = createHostedRoomServer(data);
  const replayed = await restarted.tick(fold, inPlay, inPlay.players);
  assert.equal(replayed.state.phase, "settled");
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
  const newRoom = await createRoom(restarted, "new-room", [alice, bob]);
  assert.deepEqual(newRoom.walletCoins, replayed.state.walletCoins);
  assert.equal((await data.standing(alice)).value.handsPlayed, 1);
});

test("Room and Agent views reveal only eligible hands at an actual showdown", async () => {
  const server = createHostedRoomServer(new WalletData());
  const charlie = "test-charlie";
  let state = await createRoom(server, "showdown", [alice, bob, charlie]);
  for (const [index, player] of state.players.entries()) {
    state = await sit(server, state, index + 1, player, index);
  }
  state = (await server.tick(dealStep(state, 4), state, state.players)).state;
  const foldedIndex = state.currentTurnSeatIndex;
  for (const [index, action] of (["fold", "all_in", "all_in"] as const).entries()) {
    const seat = state.seats[state.currentTurnSeatIndex];
    const result = await server.tick({
      tick: 5 + index,
      elapsedSeconds: 4 + index,
      inputs: [playerInput(state, seat.playerId, "turn-" + index, { action, seatIndex: seat.seatIndex })],
    }, state, state.players);
    assert.equal(result.actionResults?.[0].status, "applied");
    state = result.state;
  }
  assert.equal(state.phase, "dealer_turn");
  assert.ok((await server.tick({ tick: 8, elapsedSeconds: state.elapsedSeconds, inputs: [] }, state, state.players))
    .playerViews);
  const foldedPlayer = state.seats[foldedIndex].playerId;
  const request = (committedEvents: unknown[]) => ({
    context: {
      scope: { gameId, environment: "test", releaseVersion: "test-release" },
      roomId: "showdown-room", matchId: state.matchId, matchSeq: state.matchSeq,
      playerId: foldedPlayer, sequence: 1, tick: 7,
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
  for (let tick = 9; tick < 14 && state.phase === "dealer_turn"; tick++) {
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
