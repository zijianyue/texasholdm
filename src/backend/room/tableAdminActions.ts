import { ChaCha20Rng, type TickContext } from "../serverSdk/core";
import type { TableSettings } from "../../store/gameStore";
import { gameRules } from "../../config/gameRules";
import {
  reshuffleTargetShoeWithVrf,
  resolveStateRootSeed,
  shuffleShoeWithVrfRng,
} from "./deckAndVrf";
import {
  settleAndClosePrivateRegularTable,
  syncPlayerRegularBalanceAcrossTables,
} from "./walletAndPrivate";
import {
  DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
  DEFAULT_GAME_COINS,
  MAX_ACTIVE_CUSTOM_TABLES_PER_HOST,
  MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM,
  countActiveCustomTables,
  isPrivateBankrollRegularTable,
  isSubTable,
  resolveTableTarget,
  sanitizeAvatarForState,
  type BlackjackHostCommand,
  type BlackjackPlayerInput,
  type InputApplyOutcome,
  type OnlineSubTableState,
  type RoyalBlackjackRoomState,
} from "./types";

export {
  applyEconomyTargetAction,
  reconcileOnlineRoomTables,
} from "./tableEconomyAndReconcile";

export function applyRoomLevelAction(
  state: RoyalBlackjackRoomState,
  ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
  playerId: string,
  data: BlackjackPlayerInput,
  broadcasts: unknown[]
): InputApplyOutcome | null {
  if (data.action === "sync_profile") {
    if (typeof data.name === "string" && data.name.trim()) {
      state.playerNames![playerId] = data.name.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.avatar);
    if (cleanAvatar) state.playerAvatars![playerId] = cleanAvatar;
    for (const ct of Object.values(state.customTables!)) {
      if (ct.houseId === playerId) {
        if (state.playerNames![playerId]) ct.houseName = state.playerNames![playerId];
        if (state.playerAvatars![playerId]) ct.houseAvatar = state.playerAvatars![playerId];
      }
    }
    return { status: "applied" };
  }

  if (data.action === "buy_coins") {
    return { status: "rejected", code: "PURCHASE_UNAVAILABLE" };
  }

  if (data.action === "create_table") {
    if (typeof data.playerName === "string" && data.playerName.trim()) {
      state.playerNames![playerId] = data.playerName.trim().slice(0, 120);
    }
    const cleanAvatar = sanitizeAvatarForState(data.playerAvatar);
    if (cleanAvatar) state.playerAvatars![playerId] = cleanAvatar;

    const requestedTableId = typeof data.tableId === "string" ? data.tableId.trim() : "";
    if (
      requestedTableId &&
      requestedTableId !== "table_1" &&
      state.customTables![requestedTableId] &&
      state.customTables![requestedTableId].houseId === playerId &&
      state.customTables![requestedTableId].status !== "closed"
    ) {
      if (!state.unlockedTablesByPlayer![playerId]) state.unlockedTablesByPlayer![playerId] = [];
      if (!state.unlockedTablesByPlayer![playerId].includes(requestedTableId)) {
        state.unlockedTablesByPlayer![playerId].push(requestedTableId);
      }
      broadcasts.push({ type: "table:created", tableId: requestedTableId, houseId: playerId });
      return { status: "applied" };
    }

    if (countActiveCustomTables(state) >= MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM) {
      return { status: "rejected", code: "ROOM_TABLE_LIMIT_REACHED" };
    }
    if (countActiveCustomTables(state, playerId) >= MAX_ACTIVE_CUSTOM_TABLES_PER_HOST) {
      return { status: "rejected", code: "HOST_TABLE_LIMIT_REACHED" };
    }

    const s = data.settings || ({} as TableSettings);
    const rawCode = typeof s.tableCode === "string" ? s.tableCode.trim() : "";
    if (rawCode.length > 0 && !/^\d{4}$/.test(rawCode)) {
      return { status: "rejected", code: "INVALID_TABLE_CODE" };
    }

    const trimmedName =
      (typeof s.name === "string" && s.name.trim().slice(0, 60)) ||
      `${state.playerNames![playerId] || "Creator"}'s Table`;
    const hasCode = /^\d{4}$/.test(rawCode);
    const mode = s.mode === "tournament" ? "tournament" : "regular";
    const maxSeats = Math.min(mode === "tournament" ? 15 : 7, Math.max(1, Number(s.maxSeats) || 5));
    const minBet = Math.max(1, Number(mode === "tournament" ? s.tournament?.minBetChips || s.minBet : s.minBet) || 10);
    const maxBet = Math.max(minBet, Number(mode === "tournament" ? s.tournament?.startingChips || s.maxBet : s.maxBet) || 200);
    const actionTimeLimitSec = Math.max(5, Number(s.actionTimeLimit) || 20);
    const winningRule = s.winningRule === "dealer_wins_ties" ? "dealer_wins_ties" : "standard";
    const order = s.order === "random" ? "random" : "sequential";
    const requestedLiq = mode === "tournament" ? 0 : Math.max(0, Math.round(Number(data.liquidity) || 0));
    const isPrivateBankroll = hasCode && mode === "regular";
    let actualLiquidity = requestedLiq;
    let stakedFromWallet = 0;

    const minHostDeposit = minBet * 10 * maxSeats;
    if (isPrivateBankroll) {
      const hostWallet = state.walletCoins[playerId] ?? DEFAULT_GAME_COINS;
      if (requestedLiq < minHostDeposit) return { status: "rejected", code: "INVALID_LIQUIDITY" };
      if (requestedLiq > hostWallet) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
      syncPlayerRegularBalanceAcrossTables(state, playerId, hostWallet - requestedLiq);
      actualLiquidity = requestedLiq;
      stakedFromWallet = requestedLiq;
    } else if (mode === "regular") {
      actualLiquidity = Math.max(minHostDeposit, requestedLiq);
    }

    const customTableRng = ChaCha20Rng.fromDerived(
      resolveStateRootSeed(state),
      "custom_table",
      playerId,
      String(Object.keys(state.customTables!).length),
      String(ctx.tick)
    );
    let newTableId =
      requestedTableId && requestedTableId !== "table_1" && !state.customTables![requestedTableId]
        ? requestedTableId
        : `table_${customTableRng.nextU32().toString(36)}${customTableRng.nextBounded(1296).toString(36)}`;
    while (state.customTables![newTableId]) {
      newTableId = `table_${customTableRng.nextU32().toString(36)}${customTableRng.nextBounded(1296).toString(36)}`;
    }

    const shoeDeck = shuffleShoeWithVrfRng(customTableRng, gameRules.deckCount);
    const nowMs = Math.max(1000, Math.round(state.elapsedSeconds * 1000));

    const subTable: OnlineSubTableState = {
      id: newTableId,
      name: trimmedName,
      description: typeof s.description === "string" ? s.description.slice(0, 240) : "",
      houseId: playerId,
      houseName: state.playerNames![playerId] || playerId,
      houseAvatar: sanitizeAvatarForState(state.playerAvatars![playerId]),
      createdAt: nowMs,
      visits: 1,
      liquidity: actualLiquidity,
      initialLiquidity: actualLiquidity,
      stakedFromWallet,
      status: "waiting",
      tableCode: hasCode ? rawCode : undefined,
      hasTableCode: hasCode,
      isPublic: hasCode ? false : Boolean(s.isPublic ?? true),
      emptySince: nowMs,
      maxHostingTimeMs: DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
      expiresAt: nowMs + DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS,
      rngState: customTableRng.getState(),
      mode,
      winningRule,
      order,
      minBet,
      maxBet,
      actionTimeLimitSec,
      phase: "betting",
      balances:
        mode === "regular" && !isPrivateBankroll
          ? { [playerId]: state.walletCoins[playerId] ?? DEFAULT_GAME_COINS }
          : {},
      buyInsByPlayer: {},
      prizePoolCoins: 0,
      ...(s.tournament ? { tournament: s.tournament } : {}),
      tournamentHistory: [],
      seats: Array.from({ length: maxSeats }, (_, idx) => ({
        seatIndex: idx,
        playerId: null,
        isReady: false,
        hand: null,
      })),
      dealerHand: null,
      deck: shoeDeck,
      discardCount: 0,
      turnOrder: Array.from({ length: maxSeats }, (_, i) => maxSeats - 1 - i),
      currentTurnSeatIndex: -1,
      phaseStartElapsedSec: state.elapsedSeconds,
      roundsPlayed: 0,
      lastSettlementUnit: null,
      lastRoundSummary: null,
      roundHistory: [],
    };

    state.customTables![newTableId] = subTable;
    if (!state.unlockedTablesByPlayer![playerId]) state.unlockedTablesByPlayer![playerId] = [];
    if (!state.unlockedTablesByPlayer![playerId].includes(newTableId)) {
      state.unlockedTablesByPlayer![playerId].push(newTableId);
    }
    broadcasts.push({ type: "table:created", tableId: newTableId, houseId: playerId });
    return { status: "applied" };
  }

  if (data.action === "verify_table_code") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    const submitted = typeof data.tableCode === "string" ? data.tableCode.trim() : "";
    if (!ct.tableCode || ct.houseId === playerId || submitted === ct.tableCode.trim()) {
      if (!state.unlockedTablesByPlayer![playerId]) state.unlockedTablesByPlayer![playerId] = [];
      if (!state.unlockedTablesByPlayer![playerId].includes(ct.id)) {
        state.unlockedTablesByPlayer![playerId].push(ct.id);
      }
      return { status: "applied" };
    }
    return { status: "rejected", code: "INVALID_TABLE_CODE" };
  }

  if (data.action === "update_table_settings") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    const s = data.settings || {};
    if (typeof s.tableCode === "string") {
      const rawCode = s.tableCode.trim();
      if (rawCode.length > 0 && !/^\d{4}$/.test(rawCode)) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      const prevCode = typeof ct.tableCode === "string" ? ct.tableCode.trim() : "";
      if (state.walletLedger && ct.mode === "regular" && Boolean(rawCode) !== Boolean(prevCode) &&
          (ct.seats.some((seat) => seat.playerId) || (ct.stakedFromWallet ?? 0) > 0 ||
           Object.values(ct.buyInsByPlayer ?? {}).some((amount) => amount > 0))) {
        return { status: "rejected", code: "WALLET_SETTLEMENT_REQUIRED" };
      }
      if (/^\d{4}$/.test(rawCode)) {
        ct.tableCode = rawCode;
        ct.hasTableCode = true;
        ct.isPublic = false;
        if (rawCode !== prevCode && state.unlockedTablesByPlayer) {
          const seatedSet = new Set(
            ct.seats.map((seat) => seat.playerId).filter((pid): pid is string => Boolean(pid))
          );
          for (const [pid, list] of Object.entries(state.unlockedTablesByPlayer)) {
            if (pid === ct.houseId || seatedSet.has(pid) || !Array.isArray(list)) continue;
            state.unlockedTablesByPlayer[pid] = list.filter((tid) => tid !== ct.id);
          }
        }
      } else {
        delete ct.tableCode;
        ct.hasTableCode = false;
        ct.isPublic = true;
      }
    }
    if (typeof s.name === "string" && s.name.trim()) ct.name = s.name.trim().slice(0, 60);
    if (typeof s.description === "string") ct.description = s.description.slice(0, 240);
    if (typeof s.minBet === "number" && s.minBet >= 1) ct.minBet = s.minBet;
    if (typeof s.maxBet === "number" && s.maxBet >= ct.minBet) ct.maxBet = s.maxBet;
    if (typeof s.actionTimeLimit === "number" && s.actionTimeLimit >= 5) {
      ct.actionTimeLimitSec = s.actionTimeLimit;
    }
    if (s.winningRule === "dealer_wins_ties" || s.winningRule === "standard") {
      ct.winningRule = s.winningRule;
    }
    if (s.order === "random") ct.order = "random";
    else if (s.order === "seat") ct.order = "sequential";
    if (s.tournament) ct.tournament = { ...ct.tournament, ...s.tournament };
    return { status: "applied" };
  }

  if (data.action === "deposit_liquidity") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt <= 0) return { status: "rejected", code: "INVALID_AMOUNT" };
    const availWallet = state.walletCoins[playerId] || 0;
    if (isPrivateBankrollRegularTable(ct)) {
      if (availWallet < amt) return { status: "rejected", code: "INSUFFICIENT_FUNDS" };
      syncPlayerRegularBalanceAcrossTables(state, playerId, availWallet - amt);
      ct.stakedFromWallet = (ct.stakedFromWallet || 0) + amt;
      ct.initialLiquidity += amt;
      ct.liquidity += amt;
      if (ct.liquidity >= ct.minBet && ct.status === "paused") {
        if (!Array.isArray(ct.deck) || ct.deck.length === 0) {
          reshuffleTargetShoeWithVrf(ct, resolveStateRootSeed(state));
        }
        ct.status = "waiting";
      }
      return { status: "applied" };
    }
    const walletDeducted = Math.min(availWallet, amt);
    if (walletDeducted > 0) {
      syncPlayerRegularBalanceAcrossTables(state, playerId, availWallet - walletDeducted);
      ct.stakedFromWallet = (ct.stakedFromWallet || 0) + walletDeducted;
    } else {
      ct.initialLiquidity += amt;
    }
    ct.liquidity += amt;
    if (ct.liquidity >= ct.maxBet * ct.seats.length && ct.status === "paused") {
      if (!Array.isArray(ct.deck) || ct.deck.length === 0) {
        reshuffleTargetShoeWithVrf(ct, resolveStateRootSeed(state));
      }
      ct.status = "waiting";
    }
    return { status: "applied" };
  }

  if (data.action === "withdraw_liquidity") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (ct.phase === "playing" || ct.phase === "dealer_turn") {
      return { status: "rejected", code: "INVALID_PHASE" };
    }
    const amt = Math.max(0, Math.round(Number(data.amount) || 0));
    if (amt <= 0 || amt > ct.liquidity) return { status: "rejected", code: "INSUFFICIENT_LIQUIDITY" };
    if (isPrivateBankrollRegularTable(ct)) {
      ct.liquidity -= amt;
      ct.stakedFromWallet = Math.max(0, (ct.stakedFromWallet || 0) - amt);
      ct.initialLiquidity = Math.max(0, ct.initialLiquidity - amt);
      syncPlayerRegularBalanceAcrossTables(state, playerId, (state.walletCoins[playerId] || 0) + amt);
      if (ct.liquidity <= 0) ct.status = "paused";
      return { status: "applied" };
    }
    const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
    const walletCredit = Math.min(amt, Math.max(0, ct.liquidity - unbackedBase));
    ct.liquidity -= amt;
    if (walletCredit > 0) {
      ct.stakedFromWallet = Math.max(0, (ct.stakedFromWallet || 0) - walletCredit);
      syncPlayerRegularBalanceAcrossTables(state, playerId, (state.walletCoins[playerId] || 0) + walletCredit);
    }
    const unbackedReduction = amt - walletCredit;
    if (unbackedReduction > 0) ct.initialLiquidity = Math.max(0, ct.initialLiquidity - unbackedReduction);
    if (ct.liquidity <= 0 && ct.mode === "regular") ct.status = "paused";
    return { status: "applied" };
  }

  if (data.action === "pause_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    ct.status = "paused";
    return { status: "applied" };
  }

  if (data.action === "resume_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (ct.status === "paused") ct.status = "waiting";
    return { status: "applied" };
  }

  if (data.action === "close_table") {
    const ct = state.customTables![data.tableId];
    if (!ct || ct.status === "closed") return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (ct.houseId !== playerId) return { status: "rejected", code: "UNAUTHORIZED" };
    if (state.walletLedger && ct.mode === "tournament" && ct.prizePoolCoins > 0 &&
        (ct.roundsPlayed > 0 || ct.phase === "playing" || ct.phase === "dealer_turn")) {
      return { status: "rejected", code: "TOURNAMENT_LOCKED" };
    }
    if (ct.phase === "playing" || ct.phase === "dealer_turn") {
      ct.status = "closing";
    } else if (isPrivateBankrollRegularTable(ct)) {
      settleAndClosePrivateRegularTable(state, ct, "table_closed");
    } else {
      if (ct.mode === "tournament" && ct.roundsPlayed === 0) {
        for (const [uid] of Object.entries(ct.balances)) {
          const refund = ct.tournament?.ticketPrice || 0;
          if (refund > 0) {
            syncPlayerRegularBalanceAcrossTables(state, uid, (state.walletCoins[uid] || 0) + refund);
          }
        }
        ct.balances = {};
        ct.prizePoolCoins = 0;
      }
      if (ct.liquidity > 0) {
        const unbackedBase = Math.max(0, ct.initialLiquidity - (ct.stakedFromWallet || 0));
        const redeemable = Math.max(0, ct.liquidity - unbackedBase);
        ct.liquidity = 0;
        ct.stakedFromWallet = 0;
        if (redeemable > 0) {
          syncPlayerRegularBalanceAcrossTables(state, playerId, (state.walletCoins[playerId] || 0) + redeemable);
        }
      }
      ct.seats = ct.seats.map((s) => ({ ...s, playerId: null, hand: null, isReady: false }));
      ct.deck = [];
      ct.roundHistory = [];
      ct.status = "closed";
    }
    return { status: "applied" };
  }

  if (data.action === "record_visit") {
    const target = resolveTableTarget(state, data.tableId);
    if (!target) return { status: "rejected", code: "TABLE_NOT_FOUND" };
    if (isSubTable(target)) {
      if (
        target.tableCode &&
        target.houseId !== playerId &&
        !state.unlockedTablesByPlayer?.[playerId]?.includes(target.id) &&
        !target.seats.some((s) => s.playerId === playerId)
      ) {
        return { status: "rejected", code: "INVALID_TABLE_CODE" };
      }
      target.visits = (target.visits || 0) + 1;
    } else {
      state.visits = (state.visits || 0) + 1;
    }
    return { status: "applied" };
  }

  return null;
}

