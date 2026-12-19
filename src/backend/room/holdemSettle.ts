import type { SeatResult } from "../../store/gameStore";
import {
  evaluateBestHoldemHand,
  settleHoldemPots,
  type PotContribution,
} from "../texasHoldemEngine";
import { drawCardFromShoe, resolveStateRootSeed } from "./deckAndVrf";
import {
  HOLDEM_HOUSE_BOT_ID,
  HOLDEM_HOUSE_BOT_NAME,
  creditHoldemChips,
  getActiveHoldemSeats,
  syncHoldemDealerHandMirror,
  updateHoldemLiveEvaluations,
} from "./holdemHelpers";
import {
  ROYAL_BLACKJACK_RESULT_DEFINITION,
  buildResultUnitEventsFromSettlement,
  buildSettlementUnit,
  resolveTournamentPostRound,
} from "./settlementEnvelope";
import { isPublicHoldemHand } from "./handVisibility";
import {
  settleAndClosePrivateRegularTable,
  syncPlayerRegularBalanceAcrossTables,
} from "./walletAndPrivate";
import {
  deterministicTimestampMs,
  getTargetTableId,
  isPrivateBankrollRegularTable,
  isSubTable,
  type PerPlayerRoundStat,
  type RoomRoundSummary,
  type RoyalBlackjackRoomState,
  type TableExecutionTarget,
} from "./types";

export {
  ROYAL_BLACKJACK_RESULT_DEFINITION,
  buildResultUnitEventsFromSettlement,
  buildSettlementUnit,
};

export function runDealerAndSettle(
  rootState: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  broadcasts: unknown[]
): void {
  const holdem = target.holdem;
  if (!holdem) return;

  target.phase = "dealer_turn";
  const rootSeedHex = resolveStateRootSeed(rootState);
  const nonFoldedSeats = getActiveHoldemSeats(target);
  const endedByFold = nonFoldedSeats.length <= 1;

  if (!endedByFold) {
    while (holdem.communityCards.length < 5) {
      if (target.deck.length > 1) {
        drawCardFromShoe(target, rootSeedHex);
      }
      if (holdem.communityCards.length === 0) {
        for (let i = 0; i < 3; i++) {
          holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
        }
      } else {
        holdem.communityCards.push({ ...drawCardFromShoe(target, rootSeedHex), isHidden: false });
      }
    }
  }

  holdem.street = "showdown";
  holdem.showdownReason = endedByFold ? "fold" : "showdown";
  updateHoldemLiveEvaluations(target);

  const contributions: PotContribution[] = [];
  const evaluations = new Map<number, ReturnType<typeof evaluateBestHoldemHand>>();

  for (const seat of target.seats) {
    if (!seat.playerId || !seat.hand) continue;
    const committed = Math.max(0, Math.round(seat.hand.totalCommitted ?? seat.hand.bet ?? 0));
    contributions.push({
      seatIndex: seat.seatIndex,
      playerId: seat.playerId,
      committed,
      folded: Boolean(seat.hand.folded),
    });
    if (!seat.hand.folded) {
      const ev = evaluateBestHoldemHand([...seat.hand.cards, ...holdem.communityCards]);
      evaluations.set(seat.seatIndex, ev);
      seat.hand.handRankLabel = endedByFold ? "Won by Fold" : ev.rankName;
      seat.hand.bestFiveKeys = endedByFold ? [] : ev.bestFiveKeys;
      seat.hand.score = ev.score;
    }
  }

  const settled = settleHoldemPots({
    contributions,
    evaluations,
    dealerSeatIndex: holdem.dealerSeatIndex,
    totalSeats: target.seats.length,
  });

  holdem.sidePots = settled.sidePots;
  holdem.winners = settled.winners.map((w) => ({
    ...w,
    handName: endedByFold ? "Won Uncontested" : w.handName,
    bestFiveKeys: endedByFold ? [] : w.bestFiveKeys,
  }));
  holdem.winningCardKeys = endedByFold ? [] : settled.winningCardKeys;
  const totalPotPaid = settled.winners.reduce((sum, w) => sum + w.amount, 0);
  holdem.pot = Math.max(holdem.pot, totalPotPaid);

  const perPlayerStats = new Map<string, PerPlayerRoundStat>();
  const winnings: Record<string, number> = {};
  const seatResults: Array<SeatResult & { isDouble?: boolean }> = [];
  const dScore = holdem.pot;

  for (const seat of target.seats) {
    if (!seat.playerId || !seat.hand) continue;
    const h = seat.hand;
    const pid = seat.playerId;
    const isBot = pid.startsWith("bot_");

    const totalWager = Math.max(0, Math.round(h.totalCommitted ?? h.bet ?? 0));
    const totalPayout = Math.max(0, Math.round(settled.payoutsBySeat.get(seat.seatIndex) || 0));

    if (totalPayout > 0) {
      creditHoldemChips(rootState, target, pid, totalPayout);
    }

    const netDelta = totalPayout - totalWager;
    if (totalPayout > 0 && netDelta > 0) {
      h.status = "won";
      h.lastAction = settled.winners.length > 1 ? "SPLIT" : "WIN";
    } else if (totalPayout > 0 && netDelta === 0) {
      h.status = "push";
      h.lastAction = "SPLIT";
    } else {
      h.status = "lost";
    }

    if (!isBot && target.mode === "regular" && totalPayout > totalWager) {
      rootState.totalTokensPaidOut =
        (rootState.totalTokensPaidOut || 0) + (totalPayout - totalWager);
    }

    winnings[pid] = (winnings[pid] || 0) + totalPayout;
    const cardsRevealed = isPublicHoldemHand(holdem, h.folded);
    seatResults.push({
      seatIndex: seat.seatIndex,
      originalSeatIndex: seat.seatIndex,
      userId: pid,
      playerName:
        rootState.playerNames?.[pid] ||
        (pid === HOLDEM_HOUSE_BOT_ID ? HOLDEM_HOUSE_BOT_NAME : pid),
      playerAvatar: rootState.playerAvatars?.[pid],
      bet: totalWager,
      sideBet: 0,
      sideBetWin: 0,
      pairBet: 0,
      pairWin: 0,
      plus3Bet: 0,
      plus3Win: 0,
      insuranceBet: 0,
      insuranceWin: 0,
      isSplit: false,
      isDouble: false,
      win: totalPayout,
      net: netDelta,
      action: h.status,
      cardsRevealed,
      ...(cardsRevealed ? { score: h.score, handRankLabel: h.handRankLabel } : {}),
    });

    if (!isBot) {
      const pStat = perPlayerStats.get(pid) || {
        handsPlayed: 0,
        handsWon: 0,
        handsLost: 0,
        handsPushed: 0,
        blackjackCount: 0,
        doubleCount: 0,
        splitCount: 0,
        sideBetHands: 0,
        sideBetWins: 0,
        sideBetNet: 0,
        sideBetGrossWin: 0,
        pairWins: 0,
        plus3Wins: 0,
        bestSingleWin: 0,
        netCoinsDelta: 0,
        grossWager: 0,
        grossPayout: 0,
      };
      pStat.handsPlayed += 1;
      if (h.status === "won") {
        pStat.handsWon += 1;
        const ev = evaluations.get(seat.seatIndex);
        if (ev && ev.category >= 6) pStat.blackjackCount += 1;
      } else if (h.status === "push") {
        pStat.handsPushed += 1;
      } else {
        pStat.handsLost += 1;
      }
      if (netDelta > pStat.bestSingleWin) pStat.bestSingleWin = netDelta;
      pStat.grossWager += totalWager;
      pStat.grossPayout += totalPayout;
      pStat.netCoinsDelta += netDelta;
      perPlayerStats.set(pid, pStat);
    }
  }

  target.seats = target.seats.map((s, idx) => ({
    ...s,
    seatIndex: idx,
    isReady: false,
  }));

  syncHoldemDealerHandMirror(target);
  target.roundsPlayed += 1;
  resolveTournamentPostRound(rootState, target);

  target.phase = "settled";
  target.currentTurnSeatIndex = -1;
  target.phaseStartElapsedSec = rootState.elapsedSeconds;
  target.lastSettlementUnit = buildSettlementUnit(rootState, target, perPlayerStats);
  const nowTimestamp = deterministicTimestampMs(rootState);
  const summaryObj: RoomRoundSummary = {
    roundId: target.lastSettlementUnit.settlementUnitId,
    timestamp: nowTimestamp,
    winnings,
    seatResults,
    dealerScore: dScore,
  };
  target.lastRoundSummary = summaryObj;
  target.roundHistory = [summaryObj, ...(target.roundHistory || [])].slice(0, 50);

  if (!Array.isArray(rootState.matchSettledRounds)) {
    rootState.matchSettledRounds = [];
  }
  const compactSeatResults = seatResults.map(({ playerAvatar: _avatar, ...rest }) => rest);
  rootState.matchSettledRounds = [
    ...rootState.matchSettledRounds,
    {
      roundId: summaryObj.roundId,
      tableId: getTargetTableId(target),
      tableName: isSubTable(target) ? target.name : "Table #1",
      tableMode: target.mode,
      tableMinBet: target.minBet,
      timestamp: nowTimestamp,
      dealerScore: dScore,
      winnings,
      seatResults: compactSeatResults,
      settlementUnit: target.lastSettlementUnit,
    },
  ].slice(-100);

  if (isSubTable(target)) {
    if (target.status === "closing") {
      if (isPrivateBankrollRegularTable(target)) {
        settleAndClosePrivateRegularTable(rootState, target, "table_closed");
      } else {
        if (target.houseId !== "system" && target.liquidity > 0) {
          const unbackedBase = Math.max(0, target.initialLiquidity - (target.stakedFromWallet || 0));
          const redeemable = Math.max(0, target.liquidity - unbackedBase);
          target.liquidity = 0;
          target.stakedFromWallet = 0;
          if (redeemable > 0) {
            syncPlayerRegularBalanceAcrossTables(
              rootState,
              target.houseId,
              (rootState.walletCoins[target.houseId] || 0) + redeemable
            );
          }
        }
        target.seats = target.seats.map((s) => ({
          ...s,
          playerId: null,
          hand: null,
          isReady: false,
        }));
        target.status = "closed";
      }
    } else if (target.houseId !== "system" && target.mode === "regular" && target.liquidity <= 0) {
      target.status = "paused";
    } else {
      target.status = "waiting";
    }
  }

  broadcasts.push({
    type: "round:settled",
    tableId: getTargetTableId(target),
    roundId: summaryObj.roundId,
    pot: dScore,
  });
}
