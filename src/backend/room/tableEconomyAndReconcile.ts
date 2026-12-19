import { ChaCha20Rng } from "../serverSdk/core";
import { gameRules } from "../../config/gameRules";
import { resolveStateRootSeed, shuffleShoeWithVrfRng } from "./deckAndVrf";
import { prepareNextBettingPhaseIfSettled } from "./holdemHelpers";
import {
  settleAndClosePrivateRegularTable,
  syncPlayerRegularBalanceAcrossTables,
  walletBlockReason,
} from "./walletAndPrivate";
import {
  DAILY_FREE_COINS,
  DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
  deterministicTimestampMs,
  formatDefaultOpaquePlayerName,
  getTargetTableId,
  isPrivateBankrollRegularTable,
  isSubTable,
  type BlackjackPlayerInput,
  type InputApplyOutcome,
  type RoyalBlackjackRoomState,
  type TableExecutionTarget,
  type TipEventRecord,
} from "./types";

export function reconcileOnlineRoomTables(state: RoyalBlackjackRoomState): void {
  if (!state.customTables) state.customTables = {};
  const nowMs = Math.max(1000, Math.round(state.elapsedSeconds * 1000));

  for (const ct of Object.values(state.customTables)) {
    if (ct.houseId === "system" || ct.status === "closed") continue;
    const hasSeatedPlayer = ct.seats.some((s) => s.playerId !== null);
    const maxHostingMs = ct.maxHostingTimeMs || DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS;
    ct.maxHostingTimeMs = maxHostingMs;

    if (hasSeatedPlayer || ct.phase === "playing" || ct.phase === "dealer_turn") {
      ct.emptySince = null;
      ct.expiresAt = null;
    } else {
      if (ct.emptySince === null || ct.emptySince === undefined) {
        ct.emptySince = nowMs;
      }
      ct.expiresAt = ct.emptySince + maxHostingMs;
      if (nowMs >= ct.expiresAt && ct.emptySince > 0 && nowMs > ct.emptySince) {
        if (isPrivateBankrollRegularTable(ct)) {
          settleAndClosePrivateRegularTable(state, ct, "table_closed");
        } else {
          if (ct.mode === "tournament" && ct.roundsPlayed === 0 && ct.prizePoolCoins > 0) {
            for (const [uid] of Object.entries(ct.balances)) {
              const refund = ct.tournament?.ticketPrice || 0;
              if (refund > 0) {
                syncPlayerRegularBalanceAcrossTables(
                  state,
                  uid,
                  (state.walletCoins[uid] || 0) + refund
                );
              }
            }
            ct.balances = {};
            ct.prizePoolCoins = 0;
          }
          if (ct.liquidity > 0 && ct.houseId !== "system") {
            const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
            const redeemable = Math.max(0, ct.liquidity - unbackedBase);
            ct.liquidity = 0;
            ct.stakedFromWallet = 0;
            if (redeemable > 0) {
              syncPlayerRegularBalanceAcrossTables(
                state,
                ct.houseId,
                (state.walletCoins[ct.houseId] || 0) + redeemable
              );
            }
          }
          ct.seats = ct.seats.map((s) => ({ ...s, playerId: null, hand: null, isReady: false }));
          ct.deck = [];
          ct.roundHistory = [];
          ct.status = "closed";
        }
      }
    }
  }

  const extraSysTables = Object.values(state.customTables)
    .filter((ct) => ct.houseId === "system" && ct.status !== "closed")
    .sort((a, b) => a.createdAt - b.createdAt);

  const primaryHasOpenSeat = state.seats.some((s) => !s.playerId);
  const extraHasOpenSeat = extraSysTables.some((ct) => ct.seats.some((s) => !s.playerId));

  if (!primaryHasOpenSeat && !extraHasOpenSeat) {
    let nextNum = 2;
    while (state.customTables[`table_${nextNum}`]) nextNum++;
    const newId = `table_${nextNum}`;
    const subRng = ChaCha20Rng.fromDerived(
      resolveStateRootSeed(state),
      "overflow_system_table",
      newId,
      String(state.roundsPlayed || 0),
      String(nowMs)
    );
    const shoeDeck = shuffleShoeWithVrfRng(subRng, gameRules.deckCount);
    state.customTables[newId] = {
      id: newId,
      name: `Table #${nextNum}`,
      description: "",
      houseId: "system",
      createdAt: nowMs,
      visits: 0,
      liquidity: 100000,
      initialLiquidity: 100000,
      status: "waiting",
      isPublic: true,
      rngState: subRng.getState(),
      mode: "regular",
      winningRule: "standard",
      order: "sequential",
      minBet: 10,
      maxBet: 500,
      actionTimeLimitSec: state.actionTimeLimitSec || 20,
      phase: "betting",
      balances: { ...state.walletCoins },
      prizePoolCoins: 0,
      tournamentHistory: [],
      seats: Array.from({ length: 7 }, (_, idx) => ({
        seatIndex: idx,
        playerId: null,
        isReady: false,
        hand: null,
      })),
      dealerHand: null,
      deck: shoeDeck,
      discardCount: 0,
      turnOrder: Array.from({ length: 7 }, (_, i) => 6 - i),
      currentTurnSeatIndex: -1,
      phaseStartElapsedSec: state.elapsedSeconds,
      roundsPlayed: 0,
      lastSettlementUnit: null,
      lastRoundSummary: null,
      roundHistory: [],
    };
  } else if (extraSysTables.length > 0) {
    const emptyExtraSys = extraSysTables.filter(
      (ct) =>
        (ct.phase === "betting" || ct.phase === "settled") &&
        ct.seats.every((s) => !s.playerId)
    );
    const nonEmptyCount =
      (primaryHasOpenSeat ? 1 : 0) + (extraSysTables.length - emptyExtraSys.length);
    const removable = nonEmptyCount >= 1 ? emptyExtraSys : emptyExtraSys.slice(1);
    for (const rem of removable) {
      delete state.customTables[rem.id];
    }
  }
}

export function applyEconomyTargetAction(
  state: RoyalBlackjackRoomState,
  target: TableExecutionTarget,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[],
  receivedAtMs?: number
): InputApplyOutcome | null {
  if (data.action === "table_buy_in") {
    if (!isSubTable(target) || !isPrivateBankrollRegularTable(target)) {
      return { status: "rejected", code: "UNSUPPORTED_TABLE" };
    }
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase !== "betting") return { status: "rejected", code: "INVALID_PHASE" };
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt < target.minBet) return { status: "rejected", code: "INVALID_AMOUNT" };
    const walletBal = state.walletCoins[playerId] ?? 0;
    if (walletBal < amt) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
    syncPlayerRegularBalanceAcrossTables(state, playerId, walletBal - amt);
    target.balances[playerId] = (target.balances[playerId] || 0) + amt;
    if (!target.buyInsByPlayer) target.buyInsByPlayer = {};
    target.buyInsByPlayer[playerId] = (target.buyInsByPlayer[playerId] || 0) + amt;
    return { status: "applied" };
  }

  if (data.action === "claim_refill") {
    if (state.walletLedger || typeof receivedAtMs !== "number" || !Number.isSafeInteger(receivedAtMs) ||
        receivedAtMs <= 0 || receivedAtMs >= Date.UTC(10000, 0, 1)) {
      return { status: "rejected", code: "DAILY_CLAIM_TIME_UNAVAILABLE" };
    }
    if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};
    const dayKey = new Date(receivedAtMs).toISOString().slice(0, 10);

    if ((state.lastDailyClaimDayByPlayer[playerId] || "") >= dayKey) {
      return { status: "rejected", code: "DAILY_ALREADY_CLAIMED" };
    }

    const currentCoins = Math.max(0, Math.floor(state.walletCoins[playerId] ?? state.balances[playerId] ?? 0));
    const nextCoins = Math.min(100_000_000, currentCoins + DAILY_FREE_COINS);
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextCoins);
    state.lastDailyClaimDayByPlayer[playerId] = dayKey;
    state.totalTokensIssued = (state.totalTokensIssued || 0) + DAILY_FREE_COINS;
    state.totalRefillsCount = (state.totalRefillsCount || 0) + 1;
    return { status: "applied" };
  }

  if (data.action === "tip_player") {
    const amount = Math.floor(Number(data.amount));
    if (!Number.isFinite(amount) || amount < 1 || amount > 100_000) {
      return { status: "rejected", code: "INVALID_AMOUNT" };
    }
    const requestedPid = typeof data.toPlayerId === "string" ? data.toPlayerId.trim() : "";
    const requestedSeatIdx =
      typeof data.seatIndex === "number" && Number.isInteger(data.seatIndex) ? data.seatIndex : -1;

    const recipientSeat =
      requestedSeatIdx >= 0 &&
      requestedSeatIdx < target.seats.length &&
      target.seats[requestedSeatIdx]?.playerId
        ? target.seats[requestedSeatIdx]
        : target.seats.find((s) => s.playerId && s.playerId === requestedPid);

    if (!recipientSeat || !recipientSeat.playerId) {
      return { status: "rejected", code: "RECIPIENT_NOT_FOUND" };
    }
    const toPlayerId = recipientSeat.playerId;
    if (toPlayerId === playerId) return { status: "rejected", code: "CANNOT_TIP_SELF" };
    const toBot = toPlayerId.startsWith("bot_");
    const recipientWalletBlock = toBot ? undefined : walletBlockReason(state, toPlayerId);
    if (recipientWalletBlock) return { status: "rejected", code: recipientWalletBlock };

    const senderWallet = Math.max(0, Math.floor(state.walletCoins[playerId] ?? state.balances[playerId] ?? 0));
    if (senderWallet < amount) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };

    syncPlayerRegularBalanceAcrossTables(state, playerId, senderWallet - amount);

    if (toBot) {
      if (target.mode !== "tournament") {
        target.balances[toPlayerId] = Math.max(0, Math.floor(target.balances[toPlayerId] || 0)) + amount;
      }
    } else {
      const recipientWallet = Math.max(0, Math.floor(state.walletCoins[toPlayerId] ?? state.balances[toPlayerId] ?? 0));
      syncPlayerRegularBalanceAcrossTables(state, toPlayerId, recipientWallet + amount);
    }


    const fromSeatIdx = target.seats.findIndex((s) => s.playerId === playerId);
    state.tipSeq = (state.tipSeq || 0) + 1;
    const tipEvent: TipEventRecord = {
      id: `tip_${state.matchSeq}_${state.tipSeq}_${recipientSeat.seatIndex}`,
      fromPlayerId: playerId,
      fromName: state.playerNames?.[playerId] || formatDefaultOpaquePlayerName(playerId),
      toPlayerId,
      toName: state.playerNames?.[toPlayerId] || formatDefaultOpaquePlayerName(toPlayerId),
      fromSeatIndex: fromSeatIdx,
      toSeatIndex: recipientSeat.seatIndex,
      amount,
      timestamp: deterministicTimestampMs(state, state.tipSeq),
    };
    target.lastTipEvent = tipEvent;
    broadcasts.push({ type: "player:tipped", tableId: getTargetTableId(target), ...tipEvent });
    return { status: "applied" };
  }

  return null;
}
