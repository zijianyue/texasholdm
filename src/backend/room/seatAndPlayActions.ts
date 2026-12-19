import type { TickContext } from "../serverSdk/core";
import {
  ACTION_PRECONDITION_FAILED_CODE,
  validateGuardedActionPrecondition,
} from "./actionGuard";
import {
  ensureSoloHoldemOpponent,
  mapSeatIndexBeforePreparingSettledTable,
  prepareNextBettingPhaseIfSettled,
} from "./holdemHelpers";
import { applyHoldemPlayerAction, dealInitialCards } from "./holdemRound";
import { applyEconomyTargetAction, applyRoomLevelAction } from "./tableAdminActions";
import {
  extendActiveTurnGraceForPlayer,
  settleAndCashOutPrivatePlayer,
  syncPlayerRegularBalanceAcrossTables,
} from "./walletAndPrivate";
import {
  DEFAULT_GAME_COINS,
  getTargetTableId,
  isPrivateBankrollRegularTable,
  isSubTable,
  resolveTableTarget,
  sanitizeAvatarForState,
  type BlackjackHostCommand,
  type BlackjackPlayerInput,
  type InputApplyOutcome,
  type RoyalBlackjackRoomState,
} from "./types";

export function applyAuthoritativePlayerInput(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[],
  isServerAgent = false,
  receivedAtMs?: number
): InputApplyOutcome {
  if (!data || typeof data !== "object" || typeof data.action !== "string") {
    return { status: "rejected", code: "INVALID_INPUT" };
  }

  if (state.walletLedger?.joinedPlayers?.includes(playerId) && data.action !== "sync_profile") {
    return { status: "rejected", code: "WALLET_LOADING" };
  }
  const reservation = state.walletLedger?.accounts[playerId]?.standing?.reservedByMatch;
  if (reservation && reservation !== state.matchId &&
      data.action !== "sync_profile" && data.action !== "record_visit" && data.action !== "verify_table_code") {
    return { status: "rejected", code: "WALLET_IN_USE" };
  }

  // Validate guarded human action preconditions BEFORE any room/table state mutation.
  const guardCheck = validateGuardedActionPrecondition(state, playerId, data, isServerAgent);
  if (!guardCheck.ok) {
    return {
      status: "rejected",
      code: "code" in guardCheck ? guardCheck.code : ACTION_PRECONDITION_FAILED_CODE,
    };
  }

  if (state.disconnectedAtElapsedSec![playerId] !== undefined) {
    delete state.disconnectedAtElapsedSec![playerId];
    extendActiveTurnGraceForPlayer(state, playerId);
  }
  if (!state.players.includes(playerId)) {
    state.players.push(playerId);
  }
  if (!state.durableWalletLoadedByPlayer) {
    state.durableWalletLoadedByPlayer = {};
  }
  if (typeof state.walletCoins[playerId] !== "number") {
    if (state.walletLedger) return { status: "rejected", code: "WALLET_UNAVAILABLE" };
    state.walletCoins[playerId] = DEFAULT_GAME_COINS;
    state.durableWalletLoadedByPlayer[playerId] = false;
    state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
  }
  if (state.mode === "regular" && typeof state.balances[playerId] !== "number") {
    state.balances[playerId] = state.walletCoins[playerId];
  }

  const roomOutcome = applyRoomLevelAction(state, ctx, playerId, data, broadcasts);
  if (roomOutcome) return roomOutcome;

  const target = resolveTableTarget(state, "tableId" in data ? data.tableId : undefined);
  if (!target) return { status: "rejected", code: "TABLE_NOT_FOUND" };
  if (isSubTable(target) && (target.status === "closed" || target.status === "paused")) {
    return { status: "rejected", code: "TABLE_UNAVAILABLE" };
  }
  if (
    isSubTable(target) &&
    target.tableCode &&
    target.houseId !== playerId &&
    data.action !== "join_seat" &&
    data.action !== "leave_seat" &&
    data.action !== "claim_refill" &&
    data.action !== "tip_player"
  ) {
    const isUnlocked = Boolean(state.unlockedTablesByPlayer?.[playerId]?.includes(target.id));
    const isSeated = target.seats.some((s) => s.playerId === playerId);
    if (!isUnlocked && !isSeated) {
      return { status: "rejected", code: "INVALID_TABLE_CODE" };
    }
  }

  if (data.action === "ready_next" || data.action === "unlock_table_balance") {
    prepareNextBettingPhaseIfSettled(state, target);
    if (data.action === "unlock_table_balance" && isSubTable(target) && isPrivateBankrollRegularTable(target)) {
      if (target.phase === "betting" && !target.seats.some((s) => s.playerId === playerId)) {
        settleAndCashOutPrivatePlayer(state, target, playerId, "leave_table");
      }
    }
    return { status: "applied" };
  }

  const economyOutcome = applyEconomyTargetAction(state, target, playerId, data, broadcasts, receivedAtMs);
  if (economyOutcome) return economyOutcome;

  if (data.action === "join_seat") {
    const mappedJoinSeatIndex = mapSeatIndexBeforePreparingSettledTable(target, data.seatIndex);
    prepareNextBettingPhaseIfSettled(state, target);
    if (
      typeof data.playerName === "string" &&
      data.playerName.trim() &&
      data.playerName.trim() !== "Player"
    ) {
      state.playerNames![playerId] = data.playerName.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.playerAvatar);
    if (cleanAvatar) state.playerAvatars![playerId] = cleanAvatar;

    if (isSubTable(target) && target.tableCode && target.houseId !== playerId) {
      const isUnlocked = state.unlockedTablesByPlayer![playerId]?.includes(target.id);
      const submitted = typeof data.tableCode === "string" ? data.tableCode.trim() : "";
      if (!isUnlocked && submitted !== target.tableCode.trim()) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      if (!isUnlocked) {
        if (!state.unlockedTablesByPlayer![playerId]) state.unlockedTablesByPlayer![playerId] = [];
        state.unlockedTablesByPlayer![playerId].push(target.id);
      }
    }

    const isMidHandRegularSit =
      target.mode === "regular" &&
      (target.phase === "playing" || target.phase === "dealer_turn");

    if (target.phase !== "betting" && !isMidHandRegularSit) {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const seat = target.seats[mappedJoinSeatIndex];
    if (!seat) return { status: "rejected", code: "INVALID_SEAT" };
    if (seat.playerId === playerId) return { status: "applied" };
    if (seat.playerId !== null) return { status: "rejected", code: "SEAT_TAKEN" };

    const alreadySeatedAtTarget = target.seats.some((s) => s.playerId === playerId);
    if (alreadySeatedAtTarget) return { status: "rejected", code: "ALREADY_SEATED" };

    if (target.mode === "tournament" && target.tournament) {
      const ticketPriceCoins = Math.max(0, target.tournament.ticketPrice || 100);
      const lockedAllowance = Math.max(100, target.tournament.startingChips || DEFAULT_GAME_COINS);
      const playerWallet = state.walletCoins[playerId] ?? DEFAULT_GAME_COINS;
      if ((target.balances[playerId] || 0) <= 0) {
        if (playerWallet < ticketPriceCoins) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
        syncPlayerRegularBalanceAcrossTables(state, playerId, playerWallet - ticketPriceCoins);
        target.prizePoolCoins += ticketPriceCoins;
        target.balances[playerId] = lockedAllowance;
      }
      if (!Array.isArray(target.tournamentParticipants)) target.tournamentParticipants = [];
      if (!target.tournamentParticipants.includes(playerId)) {
        target.tournamentParticipants.push(playerId);
      }
      seat.playerId = playerId;
      seat.isReady = false;
      seat.hand = null;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
    } else if (isSubTable(target) && isPrivateBankrollRegularTable(target)) {
      const hasActiveStack =
        typeof target.balances[playerId] === "number" && target.balances[playerId] > 0;
      if (!hasActiveStack) {
        const playerWallet = state.walletCoins[playerId] ?? 0;
        const defaultBuyIn = Math.min(playerWallet, Math.max(target.minBet * 10, target.minBet));
        const requestedBuyIn =
          typeof data.buyInAmount === "number" && Number.isFinite(data.buyInAmount)
            ? Math.round(data.buyInAmount)
            : defaultBuyIn;
        if (requestedBuyIn < target.minBet) return { status: "rejected", code: "INVALID_BUY_IN" };
        if (playerWallet < requestedBuyIn) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
        syncPlayerRegularBalanceAcrossTables(state, playerId, playerWallet - requestedBuyIn);
        target.balances[playerId] = requestedBuyIn;
        if (!target.buyInsByPlayer) target.buyInsByPlayer = {};
        target.buyInsByPlayer[playerId] = (target.buyInsByPlayer[playerId] || 0) + requestedBuyIn;
      }
      seat.playerId = playerId;
      seat.isReady = false;
      seat.hand = null;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
    } else {
      seat.playerId = playerId;
      seat.isReady = false;
      seat.hand = null;
      seat.seatedAtElapsedSec = state.elapsedSeconds;
      if (typeof target.balances[playerId] !== "number") {
        target.balances[playerId] = state.walletCoins[playerId] ?? DEFAULT_GAME_COINS;
      }
    }

    if (target.phase === "betting") {
      ensureSoloHoldemOpponent(state, target);
    } else if (isMidHandRegularSit) {
      broadcasts.push({
        type: "seat:joined_next_round",
        tableId: getTargetTableId(target),
        seatIndex: mappedJoinSeatIndex,
        playerId,
      });
    }
    if (!alreadySeatedAtTarget) {
      target.visits = (target.visits ?? 1) + 1;
    }
    return { status: "applied" };
  }

  if (data.action === "leave_seat") {
    const rawLeaveIndices: number[] | null =
      Array.isArray(data.seatIndices) && data.seatIndices.length > 0
        ? data.seatIndices.map((idx) => mapSeatIndexBeforePreparingSettledTable(target, idx))
        : typeof data.seatIndex === "number"
        ? [mapSeatIndexBeforePreparingSettledTable(target, data.seatIndex)]
        : null;
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.mode === "tournament") return { status: "rejected", code: "TOURNAMENT_LOCKED" };

    const indicesToLeave = rawLeaveIndices
      ? Array.from(new Set(rawLeaveIndices.filter((idx) => idx >= 0)))
      : target.seats
          .map((s, idx) => (s.playerId === playerId ? idx : -1))
          .filter((idx) => idx >= 0);

    const isMidHand = target.phase === "playing" || target.phase === "dealer_turn";
    if (target.phase !== "betting") {
      if (!isMidHand) return { status: "rejected", code: "INVALID_PHASE" };
      const hasAnyActiveHand = indicesToLeave.some((idx) => {
        const s = target.seats[idx];
        return s && s.playerId === playerId && s.hand !== null;
      });
      if (hasAnyActiveHand) return { status: "rejected", code: "INVALID_PHASE" };
    }

    const isPrivateSession = isPrivateBankrollRegularTable(target);
    let leftAny = false;
    for (const sIdx of indicesToLeave) {
      const seat = target.seats[sIdx];
      if (seat && seat.playerId === playerId) {
        if (target.phase === "betting" && seat.hand && seat.hand.bet > 0) {
          const refund =
            seat.hand.bet +
            (seat.hand.sideBets?.pair || 0) +
            (seat.hand.sideBets?.twentyOnePlusThree || 0);
          target.balances[playerId] = (target.balances[playerId] || 0) + refund;
          if (isSubTable(target) && target.houseId !== "system" && target.mode === "regular") {
            target.liquidity = Math.max(0, target.liquidity - refund);
          }
          if (target.mode === "regular" && !isPrivateSession) {
            syncPlayerRegularBalanceAcrossTables(state, playerId, target.balances[playerId]);
          }
        }
        seat.playerId = null;
        seat.isReady = false;
        seat.hand = null;
        delete seat.seatedAtElapsedSec;
        leftAny = true;
      }
    }
    if (isSubTable(target) && isPrivateSession) {
      const settled = settleAndCashOutPrivatePlayer(state, target, playerId, "leave_table");
      if (settled) leftAny = true;
    }
    if (leftAny && target.phase === "betting") {
      ensureSoloHoldemOpponent(state, target);
    }
    return leftAny ? { status: "applied" } : { status: "rejected", code: "NOT_SEATED" };
  }

  if (data.action === "place_bet" || data.action === "place_bets" || data.action === "start_game") {
    if (target.phase === "playing") return { status: "applied" };
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase !== "betting") return { status: "rejected", code: "INVALID_PHASE" };

    let mySeat = target.seats.find((s) => s.playerId === playerId);
    if (!mySeat && (data.action === "place_bet" || data.action === "place_bets") && target.mode === "regular") {
      const reqIdx =
        data.action === "place_bets"
          ? data.seatIndices?.[0]
          : typeof data.seatIndex === "number"
          ? data.seatIndex
          : data.seatIndices?.[0];
      if (typeof reqIdx === "number" && target.seats[reqIdx] && !target.seats[reqIdx].playerId) {
        target.seats[reqIdx].playerId = playerId;
        target.seats[reqIdx].seatedAtElapsedSec = state.elapsedSeconds;
        if (typeof target.balances[playerId] !== "number") {
          target.balances[playerId] = state.walletCoins[playerId] ?? DEFAULT_GAME_COINS;
        }
        mySeat = target.seats[reqIdx];
      }
    }

    if (mySeat) mySeat.isReady = true;

    const humanSeated = target.seats.filter(
      (s) => s.playerId !== null && !s.playerId.startsWith("bot_")
    );
    const minHumansToStart =
      target.mode === "tournament" ? Math.max(2, target.tournament?.minSeats || 2) : 1;

    if (humanSeated.length < minHumansToStart) {
      return { status: "rejected", code: "NO_READY_PLAYERS" };
    }

    dealInitialCards(state, target, broadcasts);
    const postDealPhase: string = target.phase;
    if (postDealPhase !== "playing" && postDealPhase !== "dealer_turn") {
      if (mySeat) mySeat.isReady = false;
      const myBal = target.balances[playerId] ?? 0;
      return {
        status: "rejected",
        code: myBal <= 0 ? "INSUFFICIENT_FUNDS" : "NO_READY_PLAYERS",
      };
    }
    return { status: "applied" };
  }

  if (
    data.action === "fold" ||
    data.action === "check" ||
    data.action === "call" ||
    data.action === "raise" ||
    data.action === "all_in"
  ) {
    const resolvedSeatIndex =
      typeof data.seatIndex === "number" ? data.seatIndex : target.currentTurnSeatIndex;
    return applyHoldemPlayerAction(
      state,
      target,
      resolvedSeatIndex,
      playerId,
      data.action,
      data.action === "raise" ? data.amount : undefined,
      broadcasts
    );
  }

  if (
    data.action === "hit" ||
    data.action === "stand" ||
    data.action === "double_down" ||
    data.action === "split" ||
    data.action === "buy_insurance"
  ) {
    if (target.phase !== "playing" || !target.holdem) {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const seatIdx = typeof data.seatIndex === "number" ? data.seatIndex : target.currentTurnSeatIndex;
    const seat = target.seats[seatIdx];
    const toCall = Math.max(0, (target.holdem.currentBet || 0) - (seat?.hand?.streetBet || 0));
    if (data.action === "hit") {
      return applyHoldemPlayerAction(state, target, seatIdx, playerId, toCall === 0 ? "check" : "call", undefined, broadcasts);
    }
    if (data.action === "stand") {
      return applyHoldemPlayerAction(state, target, seatIdx, playerId, toCall === 0 ? "check" : "fold", undefined, broadcasts);
    }
    if (data.action === "double_down") {
      const minRaiseTarget =
        (target.holdem.currentBet || 0) + Math.max(target.holdem.bigBlind, target.holdem.minRaise);
      return applyHoldemPlayerAction(state, target, seatIdx, playerId, "raise", minRaiseTarget, broadcasts);
    }
    return applyHoldemPlayerAction(state, target, seatIdx, playerId, "check", undefined, broadcasts);
  }

  return { status: "rejected", code: "UNKNOWN_ACTION" };
}
