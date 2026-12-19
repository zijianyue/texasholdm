import { projectBlackjackRoomState } from "../platformContract";
import { buildPlayerRoomActionGuards } from "./actionGuard";
import {
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  deterministicTimestampMs,
  isPrivateBankrollRegularTable,
  sanitizeJson,
  type OnlineSubTableState,
  type PrivateSessionSettlement,
  type RoyalBlackjackRoomState,
  type TableExecutionTarget,
} from "./types";

export function walletBlockReason(
  state: Partial<Pick<RoyalBlackjackRoomState, "walletLedger" | "walletCoins" | "matchId">>,
  playerId: string,
): "WALLET_LOADING" | "WALLET_IN_USE" | undefined {
  const ledger = state.walletLedger;
  if (!ledger) return;
  if (!Object.hasOwn(ledger.accounts, playerId) || !Number.isFinite(state.walletCoins?.[playerId])) {
    return "WALLET_LOADING";
  }
  const match = ledger.accounts[playerId].standing?.reservedByMatch;
  if (match && match !== state.matchId) return "WALLET_IN_USE";
}

export function syncPlayerRegularBalanceAcrossTables(
  state: RoyalBlackjackRoomState,
  playerId: string,
  newBalance: number
): void {
  const clamped = Math.max(0, Math.round(newBalance * 100) / 100);
  state.walletCoins[playerId] = clamped;
  if (state.mode === "regular") {
    state.balances[playerId] = clamped;
  }
  if (state.customTables) {
    for (const ct of Object.values(state.customTables)) {
      if (ct.mode === "regular" && !isPrivateBankrollRegularTable(ct)) {
        const hasJoinedTable =
          ct.houseId === playerId ||
          Object.prototype.hasOwnProperty.call(ct.balances, playerId) ||
          ct.seats.some((s) => s.playerId === playerId);
        if (hasJoinedTable) {
          ct.balances[playerId] = clamped;
        }
      }
    }
  }
}

export function recordPrivateSettlement(
  state: RoyalBlackjackRoomState,
  playerId: string,
  settlement: PrivateSessionSettlement
): void {
  if (!state.recentPrivateSettlements) {
    state.recentPrivateSettlements = {};
  }
  const existing = state.recentPrivateSettlements[playerId] || [];
  state.recentPrivateSettlements[playerId] = [settlement, ...existing].slice(0, 10);
}

export function settleAndCashOutPrivatePlayer(
  state: RoyalBlackjackRoomState,
  target: OnlineSubTableState,
  playerId: string,
  reason: PrivateSessionSettlement["reason"] = "leave_table",
  forceEvenIfSeated = false
): PrivateSessionSettlement | null {
  if (!isPrivateBankrollRegularTable(target)) return null;
  if (!forceEvenIfSeated && target.seats.some((s) => s.playerId === playerId)) {
    return null;
  }
  const hasBalanceEntry = Object.prototype.hasOwnProperty.call(target.balances, playerId);
  const remainingChips = Math.max(0, Math.round((target.balances[playerId] || 0) * 100) / 100);
  const totalBuyIn = Math.max(
    0,
    Math.round((target.buyInsByPlayer?.[playerId] || 0) * 100) / 100
  );
  if (!hasBalanceEntry && remainingChips === 0 && totalBuyIn === 0) {
    return null;
  }

  delete target.balances[playerId];
  if (target.buyInsByPlayer) {
    delete target.buyInsByPlayer[playerId];
  }

  if (remainingChips > 0) {
    const nextWallet = (state.walletCoins[playerId] ?? 0) + remainingChips;
    syncPlayerRegularBalanceAcrossTables(state, playerId, nextWallet);
  }

  const net = Math.round((remainingChips - totalBuyIn) * 100) / 100;
  const settlement: PrivateSessionSettlement = {
    id: `ps_${target.id}_${playerId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
    tableId: target.id,
    tableName: target.name,
    role: "player",
    buyIn: totalBuyIn,
    cashOut: remainingChips,
    net,
    reason,
    timestamp: deterministicTimestampMs(state),
  };
  recordPrivateSettlement(state, playerId, settlement);
  return settlement;
}

export function settleAndClosePrivateRegularTable(
  state: RoyalBlackjackRoomState,
  ct: OnlineSubTableState,
  reason: PrivateSessionSettlement["reason"] = "table_closed"
): void {
  if (ct.phase === "betting") {
    for (const seat of ct.seats) {
      if (seat.playerId && seat.hand && seat.hand.bet > 0) {
        const refund =
          seat.hand.bet +
          (seat.hand.sideBets?.pair || 0) +
          (seat.hand.sideBets?.twentyOnePlusThree || 0);
        ct.balances[seat.playerId] = (ct.balances[seat.playerId] || 0) + refund;
        ct.liquidity = Math.max(0, ct.liquidity - refund);
      }
    }
  }

  ct.seats = ct.seats.map((s) => ({
    ...s,
    playerId: null,
    hand: null,
    isReady: false,
  }));

  const participantIds = Array.from(
    new Set<string>([
      ...Object.keys(ct.balances || {}),
      ...Object.keys(ct.buyInsByPlayer || {}),
    ])
  );
  for (const pid of participantIds) {
    settleAndCashOutPrivatePlayer(state, ct, pid, reason, true);
  }

  if (ct.houseId && ct.houseId !== "system") {
    const staked = Math.max(0, Math.round((ct.stakedFromWallet || 0) * 100) / 100);
    const unbackedBase = Math.max(0, ct.initialLiquidity - staked);
    const redeemable = Math.max(0, Math.round((ct.liquidity - unbackedBase) * 100) / 100);
    ct.liquidity = 0;
    ct.stakedFromWallet = 0;
    if (redeemable > 0) {
      syncPlayerRegularBalanceAcrossTables(
        state,
        ct.houseId,
        (state.walletCoins[ct.houseId] || 0) + redeemable
      );
    }
    if (staked > 0 || redeemable > 0) {
      const hostSettlement: PrivateSessionSettlement = {
        id: `hs_${ct.id}_${ct.houseId}_${state.matchSeq}_${Math.round(state.elapsedSeconds * 1000)}`,
        tableId: ct.id,
        tableName: ct.name,
        role: "host",
        buyIn: staked,
        cashOut: redeemable,
        net: Math.round((redeemable - staked) * 100) / 100,
        reason,
        timestamp: deterministicTimestampMs(state),
      };
      recordPrivateSettlement(state, ct.houseId, hostSettlement);
    }
  }

  ct.balances = {};
  ct.buyInsByPlayer = {};
  ct.deck = [];
  ct.roundHistory = [];
  ct.status = "closed";
}

export function extendActiveTurnGraceForPlayer(
  state: RoyalBlackjackRoomState,
  playerId: string
): void {
  const lagGraceSec =
    typeof state.lagGraceSec === "number"
      ? state.lagGraceSec
      : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
  const targets: TableExecutionTarget[] = [
    state,
    ...Object.values(state.customTables || {}).filter((ct) => ct && ct.status !== "closed"),
  ];
  for (const target of targets) {
    if (target.phase !== "playing" || target.currentTurnSeatIndex < 0) continue;
    const activeSeat = target.seats[target.currentTurnSeatIndex];
    if (activeSeat?.playerId === playerId && activeSeat.hand?.status === "playing") {
      const minStartForFullGrace =
        (state.elapsedSeconds || 0) - Math.max(0, target.actionTimeLimitSec || 20);
      if (target.phaseStartElapsedSec < minStartForFullGrace) {
        target.phaseStartElapsedSec = minStartForFullGrace;
      }
      void lagGraceSec;
    }
  }
}

export function buildRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[]
): Record<string, Record<string, unknown>> {
  const projection = projectBlackjackRoomState(state);
  const ownerSet = new Set<string>(
    Array.isArray(state.ownerPlayerIds) ? state.ownerPlayerIds : []
  );
  const views: Record<string, Record<string, unknown>> = {};
  const targetRoster = rosterPlayers !== undefined ? rosterPlayers : state.players || [];
  for (const pid of targetRoster) {
    if (!pid) continue;
    const basePriv = (projection.privateStates[pid] as Record<string, unknown> | undefined) || {
      playerId: pid,
      isGameOwner: ownerSet.has(pid),
      balance: state.balances?.[pid] || 0,
      walletCoins: state.walletCoins?.[pid] || 0,
      durableWalletLoaded: state.durableWalletLoadedByPlayer?.[pid] ?? false,
      lastDailyClaimDay: state.lastDailyClaimDayByPlayer?.[pid] ?? null,
      mySeats: [],
      actionGuardsByTable: buildPlayerRoomActionGuards(state, pid),
      unlockedTableIds: state.unlockedTablesByPlayer?.[pid] || [],
      ownedTableCodes: {},
      recentActionOutcomes: state.recentClientActionOutcomes?.[pid] || [],
      recentPrivateSettlements: state.recentPrivateSettlements?.[pid] || [],
    };
    const recentOutcomes =
      Array.isArray(basePriv.recentActionOutcomes) && basePriv.recentActionOutcomes.length > 0
        ? basePriv.recentActionOutcomes
        : state.recentClientActionOutcomes?.[pid] || [];
    const recentSettlements =
      Array.isArray(basePriv.recentPrivateSettlements) && basePriv.recentPrivateSettlements.length > 0
        ? basePriv.recentPrivateSettlements
        : state.recentPrivateSettlements?.[pid] || [];
    const walletBlock = walletBlockReason(state, pid);
    const walletStatus = walletBlock === "WALLET_IN_USE" ? "in_use" : walletBlock ? "pending" : "ready";
    views[pid] = {
      ...(projection.publicState as Record<string, unknown>),
      self: {
        playerId: pid,
        privateState: {
          ...basePriv,
          ...(state.walletLedger ? { walletStatus } : {}),
          ...(walletBlock ? { walletCoins: null, balance: null } : {}),
          recentActionOutcomes: recentOutcomes,
          recentPrivateSettlements: recentSettlements,
        },
      },
    };
  }
  return views;
}

const MAX_VIEW_CACHE_ROOMS = 24;
const roomPlayerViewsCache = new Map<
  string,
  {
    matchSeq: number;
    viewRev: number;
    rosterKey: string;
    views: Record<string, Record<string, unknown>>;
  }
>();

export function buildCachedRoomPlayerViews(
  state: RoyalBlackjackRoomState,
  rosterPlayers?: readonly string[],
  refresh = false,
): Record<string, Record<string, unknown>> {
  const targetRoster = rosterPlayers !== undefined ? rosterPlayers : state.players || [];
  const rosterKey = targetRoster.join(",");
  const rev = typeof state.viewRev === "number" ? state.viewRev : 0;
  const cacheKey = state.matchId || "default";

  if (rev > 0 && !refresh) {
    const cached = roomPlayerViewsCache.get(cacheKey);
    if (
      cached &&
      cached.matchSeq === state.matchSeq &&
      cached.viewRev === rev &&
      cached.rosterKey === rosterKey
    ) {
      return cached.views;
    }
  }

  const sanitizedViews = sanitizeJson(buildRoomPlayerViews(state, targetRoster));
  if (rev > 0) {
    if (!roomPlayerViewsCache.has(cacheKey) && roomPlayerViewsCache.size >= MAX_VIEW_CACHE_ROOMS) {
      const oldestKey = roomPlayerViewsCache.keys().next().value;
      if (oldestKey !== undefined) {
        roomPlayerViewsCache.delete(oldestKey);
      }
    }
    roomPlayerViewsCache.set(cacheKey, {
      matchSeq: state.matchSeq,
      viewRev: rev,
      rosterKey,
      views: sanitizedViews,
    });
  }
  return sanitizedViews;
}
