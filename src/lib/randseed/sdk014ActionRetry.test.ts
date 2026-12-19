import test from "node:test";
import assert from "node:assert/strict";
import { RoomClientError, type JsonValue, type RoomActionReceipt, type RoomSnapshot } from "@randseed/game-sdk";
import { executeConfirmedRoomAction, type ConfirmedActionContext } from "./roomClientActions";
import { createRoomActionReconciler } from "./roomActionReconciliation";

function makeSnapshot(tick: number, state: Record<string, JsonValue>): RoomSnapshot {
  return {
    type: "snapshot",
    scope: { gameId: "royal-blackjack-test", environment: "test", versionId: "1.2.0" },
    matchId: "room_1_m1",
    matchSeq: 1,
    tick,
    state,
    broadcasts: [],
    gameResult: { over: false },
  };
}

function createHarness(
  initialSnapshot: RoomSnapshot,
  onSendAction: (
    data: JsonValue,
    attempt: number,
    setSnapshot: (next: RoomSnapshot) => void,
    actionId: string,
  ) => Promise<RoomActionReceipt>,
  storage?: Pick<Storage, "getItem" | "setItem">,
) {
  let snapshot = initialSnapshot;
  let attempts = 0;

  const client = {
    status: "connected" as const,
    allocation: {
      roomId: "room_1",
      playerId: "p_human",
      ready: true,
      scope: initialSnapshot.scope,
    },
    get snapshot() {
      return snapshot;
    },
    async sendAction(data: JsonValue, actionId: string): Promise<RoomActionReceipt> {
      attempts += 1;
      return onSendAction(data, attempts, (next) => {
        snapshot = next;
      }, actionId);
    },
    async readyForNextMatch() {
      return { ready: true as const, readyCount: 1, totalCount: 1, allReady: true };
    },
  };

  const ctx: ConfirmedActionContext = {
    actionReconciler: createRoomActionReconciler(storage),
    getRoomClient: () => client as any,
    getLatestSnapshot: () => snapshot,
    getLocalSimHost: () => null,
    getRoomStatus: () => "connected",
    getRoomError: () => null,
    activateLocalSimFallback: async () => null,
  };

  return { ctx, getAttempts: () => attempts };
}

test("SDK 0.14.0 stale_tick 409 retries up to TWICE (3 total attempts) with fresh send-instant guards", async () => {
  const expectedGuard = "sit:v1:table_1:s1:mregular";
  const makeState = () => ({
    mode: "regular",
    phase: "playing",
    roundsPlayed: 3,
    seats: [{ playerId: "p_other" }, { playerId: null }],
    self: { playerId: "p_human", privateState: { playerId: "p_human" } },
  });

  // Two stale_tick conflicts -> 2nd retry (3rd attempt) succeeds with synchronously generated guard
  const successOnSecondRetry = createHarness(makeSnapshot(10, makeState()), async (data, attempt, setSnap, actionId) => {
    assert.equal((data as Record<string, unknown>).actionGuard, expectedGuard);
    if (attempt <= 2) {
      setSnap(makeSnapshot(10 + attempt, makeState()));
      throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
    }
    return {
      actionId,
      playerId: "p_human",
      expectedTick: 12,
      committedTick: 13,
      status: "applied",
    };
  });

  const okRes = await executeConfirmedRoomAction(successOnSecondRetry.ctx, {
    action: "join_seat",
    tableId: "table_1",
    seatIndex: 1,
  });
  assert.equal(okRes.ok, true);
  assert.equal(successOnSecondRetry.getAttempts(), 3);

  // Three consecutive stale_tick responses MUST stop after 2 retries (3 total attempts)
  const cappedRetry = createHarness(makeSnapshot(10, makeState()), async (data, attempt, setSnap) => {
    assert.equal((data as Record<string, unknown>).actionGuard, expectedGuard);
    setSnap(makeSnapshot(10 + attempt, makeState()));
    throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
  });

  const failRes = await executeConfirmedRoomAction(cappedRetry.ctx, {
    action: "join_seat",
    tableId: "table_1",
    seatIndex: 1,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, "ROOM_CONFLICT");
  assert.equal(cappedRetry.getAttempts(), 3, "Must auto-retry stale_tick at most TWICE");
});

test("SDK 0.14.0 regenerates a NEW actionGuard on stale_tick when settled flips to betting in same round", async () => {
  const settledState = {
    mode: "regular",
    phase: "settled",
    roundsPlayed: 2,
    seats: [{ playerId: "p_human" }],
    self: { playerId: "p_human", privateState: { playerId: "p_human" } },
  };
  const bettingState = {
    mode: "regular",
    phase: "betting",
    roundsPlayed: 2,
    seats: [{ playerId: "p_human" }],
    self: { playerId: "p_human", privateState: { playerId: "p_human" } },
  };

  const seenGuards: string[] = [];
  const harness = createHarness(makeSnapshot(20, settledState), async (data, attempt, setSnap, actionId) => {
    seenGuards.push(String((data as Record<string, unknown>).actionGuard || ""));
    if (attempt === 1) {
      setSnap(makeSnapshot(21, bettingState));
      throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
    }
    return {
      actionId,
      playerId: "p_human",
      expectedTick: 21,
      committedTick: 22,
      status: "applied",
    };
  });

  const res = await executeConfirmedRoomAction(harness.ctx, {
    action: "place_bets",
    tableId: "table_1",
    seatIndices: [0],
    amount: 10,
  });
  assert.equal(res.ok, true);
  assert.equal(harness.getAttempts(), 2);
  assert.deepEqual(seenGuards, [
    "deal:v1:table_1:r2:psettled:s0",
    "deal:v1:table_1:r2:pbetting:s0",
  ]);
});

test("SDK 0.14.0 stale_tick 409 aborts immediately when seat is taken, phase starts playing, or turn bet changes", async () => {
  // 1. Seat taken on newer snapshot
  const openState = {
    mode: "regular",
    phase: "betting",
    roundsPlayed: 0,
    seats: [{ playerId: null }, { playerId: null }],
  };
  const takenState = {
    mode: "regular",
    phase: "betting",
    roundsPlayed: 0,
    seats: [{ playerId: null }, { playerId: "p_rival" }],
  };
  const sitHarness = createHarness(makeSnapshot(20, openState), async (_data, _attempt, setSnap) => {
    setSnap(makeSnapshot(21, takenState));
    throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
  });
  const sitRes = await executeConfirmedRoomAction(sitHarness.ctx, {
    action: "join_seat",
    tableId: "table_1",
    seatIndex: 1,
  });
  assert.equal(sitRes.ok, false);
  assert.equal(sitRes.code, "ACTION_PRECONDITION_FAILED");
  assert.equal(sitHarness.getAttempts(), 1);

  // 2. Phase moved to playing on newer snapshot during place_bets
  const bettingState = { mode: "regular", phase: "betting", roundsPlayed: 0, seats: [{ playerId: "p_human" }] };
  const playingState = { mode: "regular", phase: "playing", roundsPlayed: 0, seats: [{ playerId: "p_human" }] };
  const dealHarness = createHarness(makeSnapshot(30, bettingState), async (_data, _attempt, setSnap) => {
    setSnap(makeSnapshot(31, playingState));
    throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
  });
  const dealRes = await executeConfirmedRoomAction(dealHarness.ctx, {
    action: "place_bets",
    tableId: "table_1",
    seatIndices: [0],
    amount: 10,
  });
  assert.equal(dealRes.ok, false);
  assert.equal(dealRes.code, "ACTION_PRECONDITION_FAILED");
  assert.equal(dealHarness.getAttempts(), 1);

  // 3. Turn action synchronously attaches turn guard and aborts if currentBet changes on stale_tick
  const turnState1 = {
    mode: "regular",
    phase: "playing",
    roundsPlayed: 4,
    currentTurnSeatIndex: 0,
    seats: [{ playerId: "p_human", hand: { status: "playing" } }],
    holdem: { street: "flop", currentBet: 20, actedThisStreet: [1] },
  };
  const turnState2 = {
    mode: "regular",
    phase: "playing",
    roundsPlayed: 4,
    currentTurnSeatIndex: 0,
    seats: [{ playerId: "p_human", hand: { status: "playing" } }],
    holdem: { street: "flop", currentBet: 60, actedThisStreet: [1, 2] },
  };
  const turnHarness = createHarness(makeSnapshot(40, turnState1), async (data, _attempt, setSnap) => {
    assert.equal(
      (data as Record<string, unknown>).actionGuard,
      "turn:v1:table_1:r4:stflop:s0:b20:a1"
    );
    setSnap(makeSnapshot(41, turnState2));
    throw new RoomClientError("ROOM_CONFLICT", "Stale tick", 409, undefined, undefined, "stale_tick");
  });
  const turnRes = await executeConfirmedRoomAction(turnHarness.ctx, {
    action: "call",
    tableId: "table_1",
    seatIndex: 0,
  });
  assert.equal(turnRes.ok, false);
  assert.equal(turnHarness.getAttempts(), 1);
});

test("SDK 0.14.0 confirms strictly by receipt and never auto-retries ordinary 409, timeout, or unresolved", async () => {
  const baseState = {
    mode: "regular",
    phase: "betting",
    roundsPlayed: 0,
    seats: [{ playerId: "p_human" }],
  };

  const conflictNoMarker = createHarness(makeSnapshot(40, baseState), async (_data, _attempt, setSnap) => {
    setSnap(makeSnapshot(41, baseState));
    throw new RoomClientError("ROOM_CONFLICT", "Generic conflict", 409);
  });
  const res1 = await executeConfirmedRoomAction(conflictNoMarker.ctx, {
    action: "place_bets",
    tableId: "table_1",
    seatIndices: [0],
    amount: 10,
  });
  assert.equal(res1.ok, false);
  assert.equal(res1.code, "ROOM_CONFLICT");
  assert.equal(conflictNoMarker.getAttempts(), 1);

  const timeoutHarness = createHarness(makeSnapshot(50, baseState), async () => {
    throw new RoomClientError("ACTION_RECEIPT_TIMEOUT", "Timed out", 0);
  });
  const res2 = await executeConfirmedRoomAction(timeoutHarness.ctx, {
    action: "place_bets",
    tableId: "table_1",
    seatIndices: [0],
    amount: 10,
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.code, "ACTION_RECEIPT_TIMEOUT");
  assert.equal(timeoutHarness.getAttempts(), 1);

  const unresolvedHarness = createHarness(makeSnapshot(60, baseState), async (_data, _attempt, _setSnapshot, actionId) => ({
    actionId,
    playerId: "p_human",
    expectedTick: 60,
    committedTick: 60,
    status: "unresolved",
  }));
  const res3 = await executeConfirmedRoomAction(unresolvedHarness.ctx, {
    action: "place_bets",
    tableId: "table_1",
    seatIndices: [0],
    amount: 10,
  });
  assert.equal(res3.ok, false);
  assert.equal(res3.code, "ACTION_UNRESOLVED");
  assert.equal(unresolvedHarness.getAttempts(), 1);
});

test("a late recipient outcome remains available after reload and prevents a second submission", async () => {
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
  };
  const action = { action: "join_seat", tableId: "table_1", seatIndex: 1 };
  const state = {
    mode: "regular", phase: "betting", roundsPlayed: 0,
    seats: [{ playerId: "p_other" }, { playerId: null }],
  };
  let actionId: string;
  const original = createHarness(makeSnapshot(10, state), async (_data, _attempt, _setSnapshot, id) => {
    actionId = id;
    throw new RoomClientError("ACTION_RECEIPT_TIMEOUT", "Timed out", 0);
  }, storage);
  assert.equal((await executeConfirmedRoomAction(original.ctx, action)).code, "ACTION_RECEIPT_TIMEOUT");
  assert.equal(original.getAttempts(), 1);
  assert.ok(actionId);

  const wrongSeat = makeSnapshot(11, {
    ...state,
    recentClientActionOutcomes: { p_other: [{ reqId: actionId, status: "applied" }] },
  });
  wrongSeat.actionReceipts = [{
    actionId, playerId: "p_other", expectedTick: 10, committedTick: 11, status: "applied",
  }];
  const incorrect = createHarness(wrongSeat, async () => assert.fail("Original action is unresolved"), storage);
  assert.equal((await executeConfirmedRoomAction(incorrect.ctx, action)).code, "ACTION_UNRESOLVED");

  const ownView = makeSnapshot(12, {
    ...state,
    seats: [{ playerId: "p_other" }, { playerId: "p_human" }],
    self: { playerId: "p_human", privateState: {
      playerId: "p_human", recentActionOutcomes: [{ reqId: actionId, status: "applied" }],
    } },
  });
  const afterReload = createHarness(ownView, async () => assert.fail("Original action was already applied"), storage);
  assert.equal((await executeConfirmedRoomAction(afterReload.ctx, action)).code, "PRIOR_ACTION_CONFIRMED");
  assert.equal(afterReload.getAttempts(), 0);
});
