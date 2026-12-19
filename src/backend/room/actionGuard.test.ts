import test from "node:test";
import assert from "node:assert/strict";
import { royalBlackjackGameServer } from "./roomServer";
import { validateGameManifest } from "../serverSdk/validators";
import {
  ACTION_GUARD_PATTERN,
  ACTION_PRECONDITION_FAILED_CODE,
  ALL_GUARDED_HUMAN_ACTIONS,
  computeActionGuardFromNormalizedState,
  isValidActionGuardFormat,
  normalizeActionResultCode,
} from "./actionGuard";
import { mapAllRoomTablesFromSnapshot, unwrapOnlineRoomState } from "../../store/game/snapshotMapper";
import type { RoyalBlackjackRoomState } from "./types";

function assertPlatformGuardFormat(guard: string | null | undefined, label: string): asserts guard is string {
  assert.ok(typeof guard === "string" && guard.length > 0, `${label} must be present`);
  const byteLen = Buffer.byteLength(guard, "utf8");
  assert.ok(byteLen >= 1 && byteLen <= 128, `${label} byte length (${byteLen}) must be 1..128`);
  assert.match(guard, ACTION_GUARD_PATTERN, `${label} must only contain ASCII [A-Za-z0-9._:-]`);
  assert.equal(isValidActionGuardFormat(guard), true);
}

const clone = <T>(val: T): T => JSON.parse(JSON.stringify(val));

function getMappedTable(playerViews: unknown, playerId: string, tableId = "table_1") {
  const view = (playerViews as Record<string, any> | undefined)?.[playerId];
  assert.ok(view, `Expected playerView for ${playerId}`);
  const tables = mapAllRoomTablesFromSnapshot(unwrapOnlineRoomState(view), {});
  assert.ok(tables[tableId], `Expected mapped table ${tableId}`);
  return tables[tableId];
}

function runTick(
  state: RoyalBlackjackRoomState,
  tickNum: number,
  players: string[],
  inputs: Array<{ playerId: string; actionId: string; data: Record<string, unknown> }>
) {
  return royalBlackjackGameServer.tick(
    { tick: tickNum, elapsedSeconds: tickNum, inputs: inputs as any, commands: [] },
    state,
    players
  );
}

function assertCoreTableUnchanged(
  before: RoyalBlackjackRoomState,
  after: RoyalBlackjackRoomState,
  tableId = "table_1"
) {
  if (tableId === "table_1") {
    assert.deepEqual(after.phase, before.phase);
    assert.deepEqual(after.roundsPlayed, before.roundsPlayed);
    assert.deepEqual(after.seats, before.seats);
    assert.deepEqual(after.balances, before.balances);
    assert.deepEqual(after.walletCoins, before.walletCoins);
    assert.deepEqual(after.players, before.players);
    assert.deepEqual(after.disconnectedAtElapsedSec, before.disconnectedAtElapsedSec);
    assert.deepEqual(after.visits, before.visits);
    assert.deepEqual(after.holdem, before.holdem);
    assert.deepEqual(after.dealerHand, before.dealerHand);
  } else {
    assert.deepEqual(after.customTables?.[tableId], before.customTables?.[tableId]);
    assert.deepEqual(after.walletCoins, before.walletCoins);
    assert.deepEqual(after.players, before.players);
    assert.deepEqual(after.disconnectedAtElapsedSec, before.disconnectedAtElapsedSec);
  }
}

test("manifest declares ALL human actions in guardedHumanActions and passes validator", async () => {
  const manifest = await royalBlackjackGameServer.manifest();
  assert.deepEqual(manifest.guardedHumanActions, [...ALL_GUARDED_HUMAN_ACTIONS]);
  assert.ok(manifest.guardedHumanActions?.includes("join_seat"));
  assert.ok(manifest.guardedHumanActions?.includes("place_bets"));
  assert.ok(manifest.guardedHumanActions?.includes("call"));
  assert.ok(manifest.guardedHumanActions?.includes("buy_coins"));
  assert.ok(manifest.guardedHumanActions?.includes("leave_seat"));
  assert.doesNotThrow(() => validateGameManifest(manifest));
  assert.throws(
    () => validateGameManifest({ ...manifest, guardedHumanActions: ["join_seat", "join_seat"] }),
    /unique/i
  );
  assert.throws(
    () => validateGameManifest({ ...manifest, guardedHumanActions: [""] }),
    /non-empty/i
  );
});

test("join_seat validates actionGuard before any state mutation and blocks stale or occupied seats", async () => {
  const [p1, p2] = ["player_guard_1", "player_guard_2"];
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match_guard_sit",
    gameId: "royal-blackjack-test",
    matchSeq: 1,
    players: [p1, p2],
    options: { seed: 101 },
  });
  let state = (await royalBlackjackGameServer.onPlayerJoin(p1, initRes.state, [p1, p2])).state;
  const join2 = await royalBlackjackGameServer.onPlayerJoin(p2, state, [p1, p2]);
  state = join2.state;

  const seat0Guard = getMappedTable(join2.playerViews, p1).actionGuards?.joinSeatBySeat?.["0"];
  const seat1Guard = getMappedTable(join2.playerViews, p1).actionGuards?.joinSeatBySeat?.["1"];
  assertPlatformGuardFormat(seat0Guard, "join_seat seat 0 guard");
  assertPlatformGuardFormat(seat1Guard, "join_seat seat 1 guard");
  assert.equal(getMappedTable(join2.playerViews, p2).actionGuards?.joinSeatBySeat?.["0"], seat0Guard);
  assert.equal(isValidActionGuardFormat("sit|v1|table_1|s0|mregular"), false);
  assert.equal(isValidActionGuardFormat("deal:v1:table_1:r0:pbetting:s0,1"), false);
  assert.equal(isValidActionGuardFormat("a".repeat(129)), false);

  // 1. Missing actionGuard -> ACTION_PRECONDITION_FAILED & zero state mutation
  state.disconnectedAtElapsedSec = { [p1]: 0 };
  const beforeMissing = clone(state);
  let res = await runTick(state, 1, [p1, p2], [
    { playerId: p1, actionId: "sit_missing", data: { action: "join_seat", tableId: "table_1", seatIndex: 0, playerName: "P1" } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeMissing, res.state);
  state = res.state;
  state.disconnectedAtElapsedSec = {};

  // 2. Wrong seat guard -> ACTION_PRECONDITION_FAILED & zero mutation
  const beforeMismatch = clone(state);
  res = await runTick(state, 2, [p1, p2], [
    {
      playerId: p1,
      actionId: "sit_wrong_seat",
      data: { action: "join_seat", tableId: "table_1", seatIndex: 0, playerName: "P1", actionGuard: seat1Guard },
    },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeMismatch, res.state);
  state = res.state;

  // 3. Same-tick race on seat 0 -> p1 succeeds, p2 rejected with ACTION_PRECONDITION_FAILED
  res = await runTick(state, 3, [p1, p2], [
    { playerId: p1, actionId: "sit_race_p1", data: { action: "join_seat", tableId: "table_1", seatIndex: 0, playerName: "P1", actionGuard: seat0Guard } },
    { playerId: p2, actionId: "sit_race_p2", data: { action: "join_seat", tableId: "table_1", seatIndex: 0, playerName: "P2", actionGuard: seat0Guard } },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(res.actionResults?.[1]?.status, "rejected");
  assert.equal(res.actionResults?.[1]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assert.equal(state.seats[0].playerId, p1);

  // 4. Already seated p1 tries empty seat 1 with earlier guard -> ACTION_PRECONDITION_FAILED & no mutation
  const beforeSecond = clone(state);
  res = await runTick(state, 4, [p1, p2], [
    { playerId: p1, actionId: "sit_already_seated", data: { action: "join_seat", tableId: "table_1", seatIndex: 1, playerName: "P1", actionGuard: seat1Guard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeSecond, res.state);
  state = res.state;

  // 5. After deal enters playing, regular table still lets p2 sit mid-hand with valid guard
  const dealGuard = getMappedTable(res.playerViews, p1).actionGuards?.placeBets;
  assert.ok(dealGuard);
  res = await runTick(state, 5, [p1, p2], [
    { playerId: p1, actionId: "deal_p1", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10, actionGuard: dealGuard } },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(state.phase, "playing");

  const p2PlayingGuard = getMappedTable(res.playerViews, p2).actionGuards?.joinSeatBySeat?.["1"];
  assert.ok(p2PlayingGuard, "Regular table in playing phase must still expose join_seat guard");
  res = await runTick(state, 6, [p1, p2], [
    { playerId: p2, actionId: "sit_mid_hand", data: { action: "join_seat", tableId: "table_1", seatIndex: 1, playerName: "P2", actionGuard: p2PlayingGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(res.state.seats[1].playerId, p2);
});

test("place_bets validates original round, phase, and seat before any mutation", async () => {
  const p1 = "player_deal_1";
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match_guard_deal",
    gameId: "royal-blackjack-test",
    matchSeq: 1,
    players: [p1],
    options: { seed: 202 },
  });
  const joinRes = await royalBlackjackGameServer.onPlayerJoin(p1, initRes.state, [p1]);
  let state = joinRes.state;
  const sitGuard = getMappedTable(joinRes.playerViews, p1).actionGuards?.joinSeatBySeat?.["0"];

  let res = await runTick(state, 1, [p1], [
    { playerId: p1, actionId: "sit_0", data: { action: "join_seat", tableId: "table_1", seatIndex: 0, playerName: "P1", actionGuard: sitGuard } },
  ]);
  state = res.state;
  const bettingDealGuard = getMappedTable(res.playerViews, p1).actionGuards?.placeBets;
  assertPlatformGuardFormat(bettingDealGuard, "place_bets betting guard");

  // 1. Missing actionGuard -> ACTION_PRECONDITION_FAILED & zero mutation
  const beforeMissing = clone(state);
  res = await runTick(state, 2, [p1], [
    { playerId: p1, actionId: "deal_missing", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10 } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeMissing, res.state);
  state = res.state;

  // 2. Payload seatIndices mismatch -> ACTION_PRECONDITION_FAILED & zero mutation
  const beforeSeatMismatch = clone(state);
  res = await runTick(state, 3, [p1], [
    { playerId: p1, actionId: "deal_wrong_seat", data: { action: "place_bets", tableId: "table_1", seatIndices: [1], amount: 10, actionGuard: bettingDealGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeSeatMismatch, res.state);
  state = res.state;

  // 3. Valid place_bets deals hand; stale place_bets in playing phase is rejected (not silently applied)
  res = await runTick(state, 4, [p1], [
    { playerId: p1, actionId: "deal_ok", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10, actionGuard: bettingDealGuard } },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(state.phase, "playing");

  const beforeStalePlaying = clone(state);
  res = await runTick(state, 5, [p1], [
    { playerId: p1, actionId: "deal_stale_playing", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10, actionGuard: bettingDealGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assert.equal(res.state.phase, "playing");
  assert.deepEqual(res.state.seats[0].hand, beforeStalePlaying.seats[0].hand);
  state = res.state;

  // 4. Round & phase changed to settled -> old bettingDealGuard MUST fail without flipping settled -> betting
  state.phase = "settled";
  state.roundsPlayed = 1;
  const beforeStaleSettled = clone(state);
  res = await runTick(state, 6, [p1], [
    { playerId: p1, actionId: "deal_stale_round_phase", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10, actionGuard: bettingDealGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assert.equal(res.state.phase, "settled");
  assertCoreTableUnchanged(beforeStaleSettled, res.state);
  state = res.state;

  // 5. Fresh settled guard succeeds and deals next round
  const settledDealGuard = getMappedTable(res.playerViews, p1).actionGuards?.placeBets;
  assertPlatformGuardFormat(settledDealGuard, "place_bets settled guard");
  assert.notEqual(settledDealGuard, bettingDealGuard);
  res = await runTick(state, 7, [p1], [
    { playerId: p1, actionId: "deal_fresh_settled", data: { action: "place_bets", tableId: "table_1", seatIndices: [0], amount: 10, actionGuard: settledDealGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(res.state.phase, "playing");
});

test("tournament table rejects late join_seat with ACTION_PRECONDITION_FAILED once playing begins", async () => {
  const players = ["tourney_p1", "tourney_p2", "tourney_p3"];
  const [p1, p2, p3] = players;
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match_guard_tourney",
    gameId: "royal-blackjack-test",
    matchSeq: 1,
    players,
    options: { seed: 303 },
  });
  let state = initRes.state;
  for (const pid of players) {
    state = (await royalBlackjackGameServer.onPlayerJoin(pid, state, players)).state;
  }

  const tourneyId = "table_tourney_guard";
  const createPayload = {
    action: "create_table" as const,
    tableId: tourneyId,
    liquidity: 0,
    playerName: "P1",
    settings: {
      name: "Guard Cup",
      mode: "tournament" as const,
      minBet: 10,
      maxBet: 100,
      seatsCount: 5,
      currency: "Gcoin",
      isPrivate: false,
      entryFee: 0,
      initialChips: 1000,
      maxRounds: 3,
      prizeDistribution: [100],
    },
  };
  const createGuard = computeActionGuardFromNormalizedState(state, p1, createPayload);
  assertPlatformGuardFormat(createGuard, "create_table guard");
  let res = await runTick(state, 1, players, [
    {
      playerId: p1,
      actionId: "create_tourney",
      data: { ...createPayload, actionGuard: createGuard },
    },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");

  const p1SitGuard = getMappedTable(res.playerViews, p1, tourneyId).actionGuards?.joinSeatBySeat?.["0"];
  const p2SitGuard = getMappedTable(res.playerViews, p2, tourneyId).actionGuards?.joinSeatBySeat?.["1"];
  const p3StaleSitGuard = getMappedTable(res.playerViews, p3, tourneyId).actionGuards?.joinSeatBySeat?.["2"];
  assert.ok(p1SitGuard && p2SitGuard && p3StaleSitGuard);

  // p1 and p2 sit down
  res = await runTick(state, 2, players, [
    { playerId: p1, actionId: "sit_t1", data: { action: "join_seat", tableId: tourneyId, seatIndex: 0, playerName: "P1", actionGuard: p1SitGuard } },
    { playerId: p2, actionId: "sit_t2", data: { action: "join_seat", tableId: tourneyId, seatIndex: 1, playerName: "P2", actionGuard: p2SitGuard } },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(res.actionResults?.[1]?.status, "applied");

  // p1 starts tournament hand -> enters playing
  const dealGuard = getMappedTable(res.playerViews, p1, tourneyId).actionGuards?.placeBets;
  assert.ok(dealGuard);
  res = await runTick(state, 3, players, [
    { playerId: p1, actionId: "deal_t1", data: { action: "place_bets", tableId: tourneyId, seatIndices: [0], amount: 10, actionGuard: dealGuard } },
  ]);
  state = res.state;
  assert.equal(res.actionResults?.[0]?.status, "applied");
  assert.equal(state.customTables?.[tourneyId]?.phase, "playing");

  // Late joiner p3 submits earlier sit guard -> ACTION_PRECONDITION_FAILED & zero mutation
  const beforeLateSit = clone(state);
  res = await runTick(state, 4, players, [
    { playerId: p3, actionId: "sit_t3_late", data: { action: "join_seat", tableId: tourneyId, seatIndex: 2, playerName: "P3", actionGuard: p3StaleSitGuard } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, ACTION_PRECONDITION_FAILED_CODE);
  assertCoreTableUnchanged(beforeLateSit, res.state, tourneyId);
});

test("normalizeActionResultCode enforces 1..128 byte [A-Za-z0-9._:-] format for rejected actionResults", async () => {
  assert.equal(normalizeActionResultCode("INVALID_AMOUNT"), "INVALID_AMOUNT");
  assert.equal(normalizeActionResultCode("ACTION_PRECONDITION_FAILED"), "ACTION_PRECONDITION_FAILED");
  assert.equal(normalizeActionResultCode(""), undefined);
  assert.equal(normalizeActionResultCode("   "), undefined);
  assert.equal(normalizeActionResultCode(undefined), undefined);

  const sanitizedExternal = normalizeActionResultCode("payment failed: card/declined! 支付失败");
  assert.ok(sanitizedExternal);
  assertPlatformGuardFormat(sanitizedExternal, "sanitized external payment code");
  assert.equal(sanitizedExternal, "payment_failed:_card_declined");

  const overlong = normalizeActionResultCode("ERR_" + "X".repeat(200));
  assert.ok(overlong);
  assertPlatformGuardFormat(overlong, "truncated overlong code");
  assert.equal(Buffer.byteLength(overlong, "utf8"), 128);

  assert.equal(normalizeActionResultCode("!!! 支付异常 ???"), "ACTION_REJECTED");

  // The legacy purchase input cannot credit coins.
  const p1 = "player_buy_coins_1";
  const initRes = await royalBlackjackGameServer.init({
    matchId: "match_buy_coins_code",
    gameId: "royal-blackjack-test",
    matchSeq: 1,
    players: [p1],
    options: { seed: 404 },
  });
  const joinRes = await royalBlackjackGameServer.onPlayerJoin(p1, initRes.state, [p1]);
  const buyGuard = computeActionGuardFromNormalizedState(joinRes.state, p1, { action: "buy_coins", usdAmount: -5 });
  assertPlatformGuardFormat(buyGuard, "buy_coins guard");
  const res = await runTick(joinRes.state, 1, [p1], [
    { playerId: p1, actionId: "buy_bad", data: { action: "buy_coins", usdAmount: -5, actionGuard: buyGuard } },
    { playerId: p1, actionId: "buy_no_guard", data: { action: "buy_coins", usdAmount: 10 } },
  ]);
  assert.equal(res.actionResults?.[0]?.status, "rejected");
  assert.equal(res.actionResults?.[0]?.code, "PURCHASE_UNAVAILABLE");
  assertPlatformGuardFormat(res.actionResults?.[0]?.code, "buy_coins rejected code");
  assert.equal(res.actionResults?.[1]?.status, "rejected");
  assert.equal(res.actionResults?.[1]?.code, ACTION_PRECONDITION_FAILED_CODE);
});
