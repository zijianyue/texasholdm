import { buildShuffledHoldemDeck } from "../texasHoldemEngine";
import { drawCardFromShoe, resolveStateRootSeed, restoreTargetRng } from "./deckAndVrf";
import {
  deductHoldemChips,
  ensureSoloHoldemOpponent,
  findNextHoldemTurnSeat,
  getActiveHoldemSeats,
  getCanActHoldemSeats,
  getSeatClockwiseOrder,
  rebuildHoldemSidePots,
  syncHoldemDealerHandMirror,
  updateHoldemLiveEvaluations,
} from "./holdemHelpers";
import { runDealerAndSettle } from "./holdemSettle";
import { walletBlockReason } from "./walletAndPrivate";
import {
  DEFAULT_GAME_COINS,
  getTargetTableId,
  isPrivateBankrollRegularTable,
  isSubTable,
  type RoomSeatState,
  type RoyalBlackjackRoomState,
  type TableExecutionTarget,
} from "./types";

export function enterHoldemRunoutPhase(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[],
  isAllInRunout: boolean,
  initialDelaySec: number
): void {
  const holdem = target.holdem;
  if (!holdem) {
    runDealerAndSettle(rootState, target, broadcasts);
    return;
  }

  target.phase = "dealer_turn";
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;

  holdem.currentBet = 0;
  holdem.minRaise = holdem.bigBlind;
  holdem.lastAggressorSeatIndex = -1;
  holdem.actedThisStreet = [];
  for (const seat of target.seats) {
    if (!seat.playerId || !seat.hand) continue;
    seat.hand.streetBet = 0;
  }

  holdem.isAllInRunout = isAllInRunout;
  holdem.nextRunoutAtElapsedSec = rootState.elapsedSeconds + Math.max(0.5, initialDelaySec);

  rebuildHoldemSidePots(target);
  updateHoldemLiveEvaluations(target);
  syncHoldemDealerHandMirror(target);

  broadcasts.push({
    type: "holdem:showdown_reveal",
    tableId: getTargetTableId(target),
    street: holdem.street,
    isAllInRunout,
    pot: holdem.pot,
  });
}

export function stepHoldemRunoutOrSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  elapsedSeconds: number,
  broadcasts: unknown[]
): void {
  const holdem = target.holdem;
  if (!holdem) {
    runDealerAndSettle(rootState, target, broadcasts);
    return;
  }

  const nonFoldedSeats = getActiveHoldemSeats(target);
  if (nonFoldedSeats.length <= 1 || holdem.communityCards.length >= 5) {
    holdem.isAllInRunout = false;
    delete holdem.nextRunoutAtElapsedSec;
    runDealerAndSettle(rootState, target, broadcasts);
    return;
  }

  const rootSeedHex = resolveStateRootSeed(rootState);
  if (target.deck.length > 1) {
    drawCardFromShoe(target, rootSeedHex);
  }

  if (holdem.communityCards.length === 0) {
    holdem.street = "flop";
    for (let i = 0; i < 3; i++) {
      holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    }
    holdem.nextRunoutAtElapsedSec = elapsedSeconds + 2.85;
  } else if (holdem.communityCards.length === 3) {
    holdem.street = "turn";
    holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    holdem.nextRunoutAtElapsedSec = elapsedSeconds + 2.05;
  } else {
    holdem.street = "river";
    holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    holdem.nextRunoutAtElapsedSec = elapsedSeconds + 2.15;
  }

  updateHoldemLiveEvaluations(target);
  syncHoldemDealerHandMirror(target);

  broadcasts.push({
    type: "holdem:street_advanced",
    tableId: getTargetTableId(target),
    street: holdem.street,
    communityCards: holdem.communityCards,
    pot: holdem.pot,
    currentTurnSeatIndex: -1,
    isAllInRunout: true,
  });
}

export function dealInitialCards(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  if (target.seats.some((s) => s.isSplitHand || s.originalSeatIndex !== undefined)) {
    target.seats = target.seats
      .filter((s) => !s.isSplitHand)
      .map((s, idx) => {
        const nextSeat: RoomSeatState = { ...s, seatIndex: idx };
        delete nextSeat.isSplitHand;
        delete nextSeat.originalSeatIndex;
        return nextSeat;
      });
  }

  ensureSoloHoldemOpponent(rootState, target);

  const isPrivateSession = isPrivateBankrollRegularTable(target);
  for (const seat of target.seats) {
    if (!seat.playerId || seat.playerId.startsWith("bot_") || walletBlockReason(rootState, seat.playerId)) continue;
    if (target.mode === "regular" && !isPrivateSession) {
      target.balances[seat.playerId] =
        rootState.walletCoins[seat.playerId] ?? target.balances[seat.playerId] ?? DEFAULT_GAME_COINS;
    }
  }

  const eligibleSeatIndices = target.seats
    .filter((s) => s.playerId !== null &&
      (s.playerId.startsWith("bot_") || !walletBlockReason(rootState, s.playerId)) &&
      (target.balances[s.playerId] || 0) > 0)
    .map((s) => s.seatIndex);

  if (eligibleSeatIndices.length < 2) {
    target.phase = "betting";
    return;
  }

  const rootSeedHex = resolveStateRootSeed(rootState);
  const rng = restoreTargetRng(target, rootSeedHex);
  target.deck = buildShuffledHoldemDeck(rng);
  target.rngState = rng.getState();
  target.discardCount = 0;
  target.shuffleSeq = (target.shuffleSeq || 0) + 1;

  const prevButton =
    typeof target.dealerButtonSeatIndex === "number" ? target.dealerButtonSeatIndex : -1;
  const clockwiseFromPrev = getSeatClockwiseOrder(target.seats.length, prevButton);
  const dealerSeatIndex =
    clockwiseFromPrev.find((idx) => eligibleSeatIndices.includes(idx)) ?? eligibleSeatIndices[0];
  target.dealerButtonSeatIndex = dealerSeatIndex;

  const activeOrderAfterDealer = getSeatClockwiseOrder(target.seats.length, dealerSeatIndex).filter(
    (idx) => eligibleSeatIndices.includes(idx)
  );

  const isHeadsUp = activeOrderAfterDealer.length === 2;
  const smallBlindSeatIndex = isHeadsUp ? dealerSeatIndex : activeOrderAfterDealer[0];
  const bigBlindSeatIndex = isHeadsUp ? activeOrderAfterDealer[0] : activeOrderAfterDealer[1];

  const bigBlind = Math.max(
    2,
    Math.round(
      target.mode === "tournament"
        ? target.tournament?.minBetChips || target.minBet || 50
        : target.minBet || 10
    )
  );
  const smallBlind = Math.max(1, Math.floor(bigBlind / 2));

  let anteAmt = 0;
  if (target.mode === "tournament" && target.tournament?.isForcedAnte) {
    anteAmt = Math.max(
      1,
      Math.round(
        ((target.tournament.startingChips || DEFAULT_GAME_COINS) *
          (target.tournament.antePct || 1)) /
          100
      )
    );
  }

  for (const seat of target.seats) {
    if (!seat.playerId || !eligibleSeatIndices.includes(seat.seatIndex)) {
      seat.hand = null;
      seat.isReady = false;
      continue;
    }
    seat.isReady = true;
    seat.hand = {
      cards: [],
      bet: 0,
      streetBet: 0,
      totalCommitted: 0,
      folded: false,
      allIn: false,
      lastAction: undefined,
      handRankLabel: "",
      bestFiveKeys: [],
      insuranceBet: 0,
      sideBets: { pair: 0, twentyOnePlusThree: 0 },
      sideBetPairWon: 0,
      sideBetPlus3Won: 0,
      status: "playing",
      score: 0,
    };
  }

  if (anteAmt > 0) {
    for (const idx of eligibleSeatIndices) {
      const seat = target.seats[idx];
      if (!seat?.playerId || !seat.hand) continue;
      const { deducted, stackAfter } = deductHoldemChips(rootState, target, seat.playerId, anteAmt);
      seat.hand.totalCommitted = (seat.hand.totalCommitted || 0) + deducted;
      seat.hand.bet = seat.hand.totalCommitted;
      if (stackAfter === 0) {
        seat.hand.allIn = true;
        seat.hand.lastAction = "ALL-IN";
      }
    }
  }

  const sbSeat = target.seats[smallBlindSeatIndex];
  let sbPosted = 0;
  if (sbSeat?.playerId && sbSeat.hand) {
    const { deducted, stackAfter } = deductHoldemChips(rootState, target, sbSeat.playerId, smallBlind);
    sbPosted = deducted;
    sbSeat.hand.streetBet = deducted;
    sbSeat.hand.totalCommitted = (sbSeat.hand.totalCommitted || 0) + deducted;
    sbSeat.hand.bet = sbSeat.hand.totalCommitted;
    sbSeat.hand.lastAction = stackAfter === 0 ? "ALL-IN" : "SB";
    if (stackAfter === 0) sbSeat.hand.allIn = true;
  }

  const bbSeat = target.seats[bigBlindSeatIndex];
  let bbPosted = 0;
  if (bbSeat?.playerId && bbSeat.hand) {
    const { deducted, stackAfter } = deductHoldemChips(rootState, target, bbSeat.playerId, bigBlind);
    bbPosted = deducted;
    bbSeat.hand.streetBet = deducted;
    bbSeat.hand.totalCommitted = (bbSeat.hand.totalCommitted || 0) + deducted;
    bbSeat.hand.bet = bbSeat.hand.totalCommitted;
    bbSeat.hand.lastAction = stackAfter === 0 ? "ALL-IN" : "BB";
    if (stackAfter === 0) bbSeat.hand.allIn = true;
  }

  const dealOrder = getSeatClockwiseOrder(target.seats.length, dealerSeatIndex).filter((idx) =>
    eligibleSeatIndices.includes(idx)
  );
  for (let round = 0; round < 2; round++) {
    for (const idx of dealOrder) {
      const seat = target.seats[idx];
      if (seat?.hand) {
        seat.hand.cards.push(drawCardFromShoe(target, rootSeedHex));
      }
    }
  }

  target.handSeq = (target.handSeq || 0) + 1;
  const holeDealDurationSec = 0.58 + 2 * dealOrder.length * 0.58 + 0.34 + 0.64;

  target.turnOrder = dealOrder;
  target.holdem = {
    street: "preflop",
    communityCards: [],
    pot: 0,
    sidePots: [],
    smallBlind,
    bigBlind,
    ante: anteAmt,
    dealerSeatIndex,
    smallBlindSeatIndex,
    bigBlindSeatIndex,
    currentBet: Math.max(sbPosted, bbPosted, bigBlind),
    minRaise: bigBlind,
    lastAggressorSeatIndex: bigBlindSeatIndex,
    actedThisStreet: [],
    activeSeatIndices: eligibleSeatIndices,
    winners: [],
    winningCardKeys: [],
    handId: target.handSeq,
    isAllInRunout: false,
    dealReadyAtElapsedSec: rootState.elapsedSeconds + holeDealDurationSec,
  };

  rebuildHoldemSidePots(target);
  updateHoldemLiveEvaluations(target);

  if (isSubTable(target) && target.status !== "closing") {
    target.status = "playing";
  }

  const canActSeats = getCanActHoldemSeats(target);
  if (canActSeats.length < 2) {
    enterHoldemRunoutPhase(rootState, target, broadcasts, true, holeDealDurationSec + 0.85);
  } else {
    const firstPreFlopSeat = findNextHoldemTurnSeat(target, bigBlindSeatIndex);
    if (firstPreFlopSeat === -1) {
      enterHoldemRunoutPhase(rootState, target, broadcasts, true, holeDealDurationSec + 0.85);
    } else {
      target.phase = "playing";
      target.currentTurnSeatIndex = firstPreFlopSeat;
      target.phaseStartElapsedSec = rootState.elapsedSeconds;
      syncHoldemDealerHandMirror(target);
    }
  }

  broadcasts.push({
    type: "round:dealt",
    tableId: getTargetTableId(target),
    handId: target.handSeq,
    dealerSeatIndex,
    smallBlindSeatIndex,
    bigBlindSeatIndex,
    smallBlind,
    bigBlind,
    pot: target.holdem?.pot || 0,
    currentTurnSeatIndex: target.currentTurnSeatIndex,
  });
}

export function advanceTurnOrSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  const holdem = target.holdem;
  if (!holdem) {
    runDealerAndSettle(rootState, target, broadcasts);
    return;
  }

  const activeNonFolded = getActiveHoldemSeats(target);
  if (activeNonFolded.length <= 1) {
    runDealerAndSettle(rootState, target, broadcasts);
    return;
  }

  const nextSeat = findNextHoldemTurnSeat(target, target.currentTurnSeatIndex);
  if (nextSeat !== -1) {
    target.currentTurnSeatIndex = nextSeat;
    target.phaseStartElapsedSec = rootState.elapsedSeconds;
    rebuildHoldemSidePots(target);
    syncHoldemDealerHandMirror(target);
    return;
  }

  const canActSeats = getCanActHoldemSeats(target);
  if (canActSeats.length <= 1 || holdem.street === "river") {
    const needsBoardRunout = holdem.communityCards.length < 5;
    enterHoldemRunoutPhase(
      rootState,
      target,
      broadcasts,
      needsBoardRunout,
      needsBoardRunout ? 1.45 : 1.05
    );
    return;
  }

  const rootSeedHex = resolveStateRootSeed(rootState);
  if (target.deck.length > 1) {
    drawCardFromShoe(target, rootSeedHex);
  }
  if (holdem.street === "preflop") {
    holdem.street = "flop";
    for (let i = 0; i < 3; i++) {
      holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    }
    holdem.dealReadyAtElapsedSec = rootState.elapsedSeconds + 2.55;
  } else if (holdem.street === "flop") {
    holdem.street = "turn";
    holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    holdem.dealReadyAtElapsedSec = rootState.elapsedSeconds + 1.65;
  } else if (holdem.street === "turn") {
    holdem.street = "river";
    holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
    holdem.dealReadyAtElapsedSec = rootState.elapsedSeconds + 1.75;
  }

  holdem.currentBet = 0;
  holdem.minRaise = holdem.bigBlind;
  holdem.lastAggressorSeatIndex = -1;
  holdem.actedThisStreet = [];
  for (const seat of target.seats) {
    if (!seat.playerId || !seat.hand) continue;
    seat.hand.streetBet = 0;
    if (!seat.hand.folded && !seat.hand.allIn) {
      seat.hand.lastAction = undefined;
    }
  }

  rebuildHoldemSidePots(target);
  updateHoldemLiveEvaluations(target);
  syncHoldemDealerHandMirror(target);

  const firstPostFlopSeat = findNextHoldemTurnSeat(target, holdem.dealerSeatIndex);
  if (firstPostFlopSeat === -1) {
    enterHoldemRunoutPhase(
      rootState,
      target,
      broadcasts,
      holdem.communityCards.length < 5,
      1.45
    );
  } else {
    target.currentTurnSeatIndex = firstPostFlopSeat;
    target.phaseStartElapsedSec = rootState.elapsedSeconds;
    broadcasts.push({
      type: "holdem:street_advanced",
      tableId: getTargetTableId(target),
      street: holdem.street,
      communityCards: holdem.communityCards,
      pot: holdem.pot,
      currentTurnSeatIndex: firstPostFlopSeat,
    });
  }
}

export { applyHoldemPlayerAction } from "./holdemPlayerAction";
