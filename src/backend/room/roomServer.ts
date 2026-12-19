import type {
  AgentGameCapabilities,
  AgentPlayerContract,
  AgentPlayerViewProjection,
  AgentPlayerViewRequest,
  CommandResult,
  GameActionResult,
  GameCommand,
  GameManifest,
  GameResult,
  GameResultEvent,
  GameServer,
  InitResult,
  MatchConfig,
  PlayerEventResult,
  TickContext,
  TickResult,
} from "../serverSdk/core";
import { ALL_GUARDED_HUMAN_ACTIONS, normalizeActionResultCode } from "./actionGuard";
import { buildCompactServerAgentPlayerViewProjection } from "./agentView";
import { syncPlatformPlayerProfilesIntoState } from "./platformSync";
import { projectArchivedRounds } from "../platform/projections";
import { prepareNextBettingPhaseIfSettled } from "./holdemHelpers";
import { dealInitialCards } from "./holdemRound";
import {
  ROYAL_BLACKJACK_RESULT_DEFINITION,
  buildResultUnitEventsFromSettlement,
} from "./holdemSettle";
import { initializeRoyalBlackjackRoom } from "./roomInit";
import { applyAuthoritativePlayerInput } from "./seatAndPlayActions";
import { reconcileOnlineRoomTables } from "./tableAdminActions";
import {
  canFastPathIdleTick,
  processExpiredDisconnectedPlayers,
  processRoomTickTimeoutsAndBots,
} from "./tickLoop";
import {
  buildCachedRoomPlayerViews,
  extendActiveTurnGraceForPlayer,
  syncPlayerRegularBalanceAcrossTables,
} from "./walletAndPrivate";
import {
  DEFAULT_GAME_COINS,
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  computeRoomJoinable,
  formatDefaultOpaquePlayerName,
  isSubTable,
  resolveConfiguredOwnerPlayerIds,
  resolveRoomMaxPlayers,
  resolveTableTarget,
  sanitizeJson,
  type BlackjackHostCommand,
  type BlackjackPlayerInput,
  type RoyalBlackjackRoomState,
} from "./types";

export function recordRoomActionOutcome(
  state: RoyalBlackjackRoomState,
  playerId: string,
  actionId: string,
  outcome: Pick<GameActionResult, "status" | "code">,
): GameActionResult {
  const history = state.recentClientActionOutcomes ??= {};
  const outcomes = history[playerId] ?? [];
  const recorded = outcomes.find((item) => item.reqId === actionId);
  if (recorded) {
    return { actionId, status: recorded.status, ...(recorded.code ? { code: recorded.code } : {}) };
  }

  const code = normalizeActionResultCode(outcome.code);
  const result = { status: outcome.status, ...(code ? { code } : {}) };
  history[playerId] = [...outcomes, { reqId: actionId, ...result }].slice(-32);
  return { actionId, ...result };
}

function applyHostCommand(
  state: RoyalBlackjackRoomState,
  cmd: GameCommand<BlackjackHostCommand>,
  broadcasts: unknown[],
) {
  const target = resolveTableTarget(state, cmd.data?.tableId);
  if (cmd.type === "close_table" || cmd.data?.action === "close_table") {
    if (target && isSubTable(target)) target.status = "closed";
    else state.forceClose = true;
  } else if ((cmd.type === "force_deal" || cmd.data?.action === "force_deal") && target) {
    prepareNextBettingPhaseIfSettled(state, target);
    if (target.phase === "betting") dealInitialCards(state, target, broadcasts);
  } else if (cmd.type === "update_stakes" && cmd.data?.action === "update_stakes" && target) {
    target.minBet = Math.max(1, Number(cmd.data.minBet) || target.minBet);
    target.maxBet = Math.max(target.minBet, Number(cmd.data.maxBet) || target.maxBet);
  }
}

export const royalBlackjackGameServer: GameServer<
  RoyalBlackjackRoomState,
  BlackjackPlayerInput,
  BlackjackHostCommand
> = {
  durability: "checkpoint",

  manifest(): GameManifest {
    return {
      title: "Royal Hold'em",
      version: "1.2.0",
      minPlayers: 1,
      maxPlayers: resolveRoomMaxPlayers(),
      tickRateHz: 2,
      persistentTable: true,
      playerViewMode: "private",
      playerViewSchemaVersion: 1,
      activeRosterVersion: 1,
      guardedHumanActions: [...ALL_GUARDED_HUMAN_ACTIONS],
      resultDefinition: ROYAL_BLACKJACK_RESULT_DEFINITION,
      optionsSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["regular", "tournament"] },
          minBet: { type: "number" },
          maxBet: { type: "number" },
          maxSeats: { type: "number" },
          actionTimeLimitSec: { type: "number" },
          disconnectGraceSec: { type: "number" },
          lagGraceSec: { type: "number" },
          winningRule: { type: "string", enum: ["standard", "dealer_wins_ties"] },
          order: { type: "string", enum: ["sequential", "random"] },
          initialWalletCoins: { type: "object" },
        },
      },
    };
  },

  agentCapabilities(): AgentGameCapabilities {
    return {
      observationProtocolVersion: 1,
      actionProtocolVersion: 1,
      modes: ["copilot", "autoplay", "follow"],
      maxDecisionHz: 2,
      backgroundAutoplay: false,
    };
  },

  agentPlayerContract(): AgentPlayerContract {
    return {
      playerViewProtocolVersion: 1,
      actionProtocolVersion: 1,
      playerViewSchemaId: "royal-blackjack.player-view.v1",
      actionSchemaId: "royal-blackjack.action.v1",
      modes: ["follow", "autoplay"],
      maxDecisionHz: 2,
      independentSeats: true,
      backgroundAutoplay: false,
    };
  },

  projectAgentPlayerView(request: AgentPlayerViewRequest): AgentPlayerViewProjection {
    return buildCompactServerAgentPlayerViewProjection(request);
  },

  init(config: MatchConfig): Promise<InitResult<RoyalBlackjackRoomState>> {
    return initializeRoyalBlackjackRoom(config);
  },

  tick(
    ctx: TickContext<BlackjackPlayerInput, BlackjackHostCommand>,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): TickResult<RoyalBlackjackRoomState> {
    if (canFastPathIdleTick(ctx, prevState, players)) {
      const idleState: RoyalBlackjackRoomState = { ...prevState, elapsedSeconds: ctx.elapsedSeconds };
      return {
        state: idleState,
        joinable: computeRoomJoinable(idleState, players),
        playerViews: buildCachedRoomPlayerViews(idleState, players) as any,
        broadcasts: [],
        persist: true,
      };
    }

    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    state.elapsedSeconds = ctx.elapsedSeconds;
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    if (!state.customTables) state.customTables = {};
    if (!state.unlockedTablesByPlayer) state.unlockedTablesByPlayer = {};
    if (!state.disconnectedAtElapsedSec) state.disconnectedAtElapsedSec = {};
    if (!state.recentClientActionOutcomes) state.recentClientActionOutcomes = {};
    if (!Array.isArray(state.ownerPlayerIds)) state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
    if (typeof state.disconnectGraceSec !== "number") state.disconnectGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;
    if (typeof state.lagGraceSec !== "number") state.lagGraceSec = DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC;

    const broadcasts: unknown[] = [];
    const actionResults: GameActionResult[] = [];
    const prevSettlementIdByTable = new Map<string, string>();
    prevSettlementIdByTable.set("table_1", state.lastSettlementUnit?.settlementUnitId || "");
    for (const [tid, ct] of Object.entries(state.customTables)) {
      prevSettlementIdByTable.set(tid, ct.lastSettlementUnit?.settlementUnitId || "");
    }

    for (const cmd of ctx.commands ?? []) applyHostCommand(state, cmd, broadcasts);

    for (const input of ctx.inputs) {
      const rawData =
        input.data && typeof input.data === "object" && !Array.isArray(input.data)
          ? (input.data as unknown as Record<string, unknown>)
          : null;
      const clientReqId = input.actionId ||
        (!state.walletLedger && rawData && typeof rawData.clientReqId === "string"
          ? rawData.clientReqId.trim().slice(0, 96)
          : "");
      const playerHistory = state.recentClientActionOutcomes[input.playerId] || [];
      const duplicateOutcome = clientReqId ? playerHistory.find((e) => e.reqId === clientReqId) : undefined;

      const isServerAgent =
        typeof input.actionSchemaId === "string" && input.actionSchemaId.trim().length > 0;
      const outcome = duplicateOutcome
        ? { status: duplicateOutcome.status, code: duplicateOutcome.code }
        : applyAuthoritativePlayerInput(
            state,
            ctx,
            input.playerId,
            input.data,
            broadcasts,
            isServerAgent,
            input.timestamp
          );
      if (clientReqId) {
        const receipt = recordRoomActionOutcome(state, input.playerId, clientReqId, outcome);
        if (typeof input.actionId === "string" && input.actionId.trim().length > 0) {
          actionResults.push(receipt);
        }
      }
    }

    processRoomTickTimeoutsAndBots(state, ctx.elapsedSeconds, state.disconnectGraceSec, state.lagGraceSec, broadcasts);
    processExpiredDisconnectedPlayers(state, ctx.elapsedSeconds, state.disconnectGraceSec, broadcasts);
    reconcileOnlineRoomTables(state);

    const resultUnits: GameResultEvent[] = [];
    const curPrimaryUnitId = state.lastSettlementUnit?.settlementUnitId || "";
    if (curPrimaryUnitId && curPrimaryUnitId !== (prevSettlementIdByTable.get("table_1") ?? "")) {
      resultUnits.push(...buildResultUnitEventsFromSettlement(state, state.matchId));
    }
    for (const [tid, ct] of Object.entries(state.customTables)) {
      const curSubUnitId = ct.lastSettlementUnit?.settlementUnitId || "";
      if (curSubUnitId && curSubUnitId !== (prevSettlementIdByTable.get(tid) ?? "")) {
        resultUnits.push(...buildResultUnitEventsFromSettlement(ct, state.matchId));
      }
    }

    if (players !== undefined) state.players = [...players];
    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, players),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, players) as any,
      broadcasts: sanitizeJson(broadcasts),
      persist: true,
      ...(resultUnits.length > 0 ? { resultUnits: sanitizeJson(resultUnits) } : {}),
      ...(actionResults.length > 0 ? { actionResults: sanitizeJson(actionResults) } : {}),
    };
  },

  async onPlayerJoin(
    playerId: string,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): Promise<PlayerEventResult<RoyalBlackjackRoomState>> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (state.disconnectedAtElapsedSec?.[playerId] !== undefined) {
      delete state.disconnectedAtElapsedSec[playerId];
    }
    extendActiveTurnGraceForPlayer(state, playerId);
    if (players !== undefined) {
      state.players = [...players];
      if (!state.players.includes(playerId)) state.players.push(playerId);
    } else if (!state.players.includes(playerId)) {
      state.players.push(playerId);
    }
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    if (!state.durableWalletLoadedByPlayer) state.durableWalletLoadedByPlayer = {};
    if (!Array.isArray(state.ownerPlayerIds)) state.ownerPlayerIds = resolveConfiguredOwnerPlayerIds();
    if (!state.playerNames[playerId] || state.playerNames[playerId] === playerId) {
      state.playerNames[playerId] = formatDefaultOpaquePlayerName(playerId);
    }
    await syncPlatformPlayerProfilesIntoState(state);
    if (!state.lastDailyClaimDayByPlayer) state.lastDailyClaimDayByPlayer = {};

    if (!state.walletLedger && typeof state.walletCoins[playerId] !== "number") {
      state.durableWalletLoadedByPlayer[playerId] = false;
      state.totalTokensIssued = (state.totalTokensIssued || 0) + DEFAULT_GAME_COINS;
      syncPlayerRegularBalanceAcrossTables(state, playerId, DEFAULT_GAME_COINS);
    } else if (state.mode === "regular" && typeof state.balances[playerId] !== "number" &&
        typeof state.walletCoins[playerId] === "number") {
      state.balances[playerId] = state.walletCoins[playerId];
    }

    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, sanitizedState.players),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, sanitizedState.players) as any,
      broadcasts: [{ type: "player:joined", playerId }],
    };
  },

  onPlayerLeave(
    playerId: string,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): PlayerEventResult<RoyalBlackjackRoomState> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (!state.disconnectedAtElapsedSec) state.disconnectedAtElapsedSec = {};
    state.players =
      players !== undefined
        ? players.filter((p) => p !== playerId)
        : (state.players || []).filter((p) => p !== playerId);
    if (state.disconnectedAtElapsedSec[playerId] === undefined) {
      state.disconnectedAtElapsedSec[playerId] = state.elapsedSeconds;
    }
    if (!state.walletLedger) reconcileOnlineRoomTables(state);
    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, players),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, players) as any,
      broadcasts: [
        {
          type: "player:disconnected_wait",
          playerId,
          waitSeconds:
            typeof sanitizedState.disconnectGraceSec === "number"
              ? sanitizedState.disconnectGraceSec
              : DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
        },
      ],
    };
  },

  isGameOver(state: RoyalBlackjackRoomState): GameResult {
    if (state.forceClose) {
      const settledRounds = Array.isArray(state.matchSettledRounds) ? state.matchSettledRounds : [];
      const tournamentResults = Array.isArray(state.matchTournamentResults) ? state.matchTournamentResults : [];
      const matchNetByPlayer: Record<string, number> = {};
      for (const r of settledRounds) {
        for (const sr of r.seatResults || []) {
          if (!sr.userId) continue;
          matchNetByPlayer[sr.userId] = (matchNetByPlayer[sr.userId] || 0) + (sr.net || 0);
        }
      }
      let winnerPlayerId: string | undefined;
      let bestMatchNet = 0;
      for (const [pid, net] of Object.entries(matchNetByPlayer)) {
        if (net > bestMatchNet) {
          bestMatchNet = net;
          winnerPlayerId = pid;
        }
      }

      return sanitizeJson({
        over: true,
        summary: {
          ...(winnerPlayerId ? { winnerPlayerId } : {}),
          durationSeconds: state.elapsedSeconds,
          customMetrics: {
            roundsPlayed: state.roundsPlayed,
            ...(typeof state.randomSeedIndex === "number" ? { randomSeedIndex: state.randomSeedIndex } : {}),
            settledRounds: projectArchivedRounds(settledRounds),
            tournamentResults,
          },
        },
        nextMatchPolicy: { mode: "close_room", timeoutMs: 0 },
      });
    }
    return { over: false };
  },

  onCommand(
    cmd: GameCommand<BlackjackHostCommand>,
    prevState: RoyalBlackjackRoomState,
    players?: readonly string[]
  ): CommandResult<RoyalBlackjackRoomState> {
    const state: RoyalBlackjackRoomState = structuredClone(prevState);
    if (players !== undefined) state.players = [...players];
    const broadcasts: unknown[] = [];
    applyHostCommand(state, cmd, broadcasts);

    state.viewRev = (state.viewRev || 0) + 1;
    const sanitizedState = sanitizeJson(state);
    return {
      state: sanitizedState,
      joinable: computeRoomJoinable(sanitizedState, players),
      playerViews: buildCachedRoomPlayerViews(sanitizedState, players) as any,
      broadcasts: sanitizeJson(broadcasts),
    };
  },

  derivePlayerViews(state: RoyalBlackjackRoomState, players?: readonly string[]): Record<string, any> {
    return buildCachedRoomPlayerViews(state, players);
  },
};
