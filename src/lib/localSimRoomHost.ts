import {
  royalBlackjackGameServer,
  type RoyalBlackjackRoomState,
} from "@/backend/royalBlackjackRoomServer";
import { computeActionGuardFromNormalizedState } from "@/backend/room/actionGuardAll";
import { ROYAL_BLACKJACK_RULES_VERSION } from "@/backend/platformContract";
import type {
  ArchiveHistoryEntry,
  ArchiveHistoryPage,
  JsonValue,
  RoomActionReceipt,
  RoomMatch,
  RoomPlayer,
  RoomSnapshot,
} from "@randseed/game-sdk";
import {
  generateRandomHex,
  readPersistedDailyClaimDay,
  readPersistedSimArchive,
  readPersistedSimWallet,
  writePersistedDailyClaimDay,
  writePersistedSimArchive,
  writePersistedSimWallet,
} from "./localSimStorage";

const SIM_ROOM_ID = "room_preview_sim";
const SIM_GAME_ID = "royal-blackjack-preview";
const SIM_PLAYER_ID = "player_1";
const SIM_PLAYER_NAME = "Player";

export interface LocalSimSnapshotCallbacks {
  onSnapshot?: (
    state: Record<string, unknown>,
    allocation: RoomMatch,
    snapshot: RoomSnapshot,
    players: RoomPlayer[]
  ) => void;
  onPlayersChanged?: (players: RoomPlayer[]) => void;
}

class LocalSimRoomHost {
  private started = false;
  private initPromise: Promise<{
    allocation: RoomMatch;
    snapshot: RoomSnapshot;
    players: RoomPlayer[];
  }> | null = null;

  private matchId = "";
  private matchSeq = 1;
  private tick = 0;
  private startedAtMs = Date.now();
  private state: RoyalBlackjackRoomState | null = null;
  private playerViews: Record<string, Record<string, unknown>> | undefined = undefined;
  private broadcasts: unknown[] = [];
  private gameResult: unknown = { over: false };
  private recentActionReceipts: RoomActionReceipt[] = [];
  private joinedAtMs = Date.now();
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private actionQueue: Promise<unknown> = Promise.resolve();
  private archiveEntries: ArchiveHistoryEntry[] = [];
  private seenArchiveRoundIds = new Set<string>();
  private callbacks: LocalSimSnapshotCallbacks = {};

  private getScope() {
    return {
      gameId: SIM_GAME_ID,
      environment: "development",
      versionId: ROYAL_BLACKJACK_RULES_VERSION,
    };
  }

  public getAllocation(): RoomMatch {
    return {
      roomId: SIM_ROOM_ID,
      playerId: SIM_PLAYER_ID,
      ready: true,
      status: "ready",
      scope: this.getScope(),
    };
  }

  public getPlayers(): RoomPlayer[] {
    const name = this.state?.playerNames?.[SIM_PLAYER_ID]?.trim() || SIM_PLAYER_NAME;
    const avatar = this.state?.playerAvatars?.[SIM_PLAYER_ID];
    const isCreator = Boolean(
      Array.isArray(this.state?.ownerPlayerIds) &&
        this.state!.ownerPlayerIds.includes(SIM_PLAYER_ID)
    );
    return [
      {
        playerId: SIM_PLAYER_ID,
        joinedAt: this.joinedAtMs,
        displayName: name,
        ...(avatar ? { avatarUrl: avatar } : {}),
        isGameCreator: isCreator,
      },
    ];
  }

  private getElapsedSeconds(): number {
    return Math.max(0, (Date.now() - this.startedAtMs) / 1000);
  }

  private buildCurrentSnapshot(): RoomSnapshot {
    const rawView =
      (this.playerViews && this.playerViews[SIM_PLAYER_ID]) ||
      (this.state as unknown as Record<string, unknown>) ||
      {};

    const validReceipts = this.recentActionReceipts.filter(
      (r) => r.expectedTick < r.committedTick && r.committedTick <= this.tick
    );
    return {
      type: "snapshot",
      scope: this.getScope(),
      matchId: this.matchId || `sim_match_${this.matchSeq}`,
      matchSeq: this.matchSeq,
      tick: this.tick,
      state: rawView as unknown as JsonValue,
      broadcasts: (Array.isArray(this.broadcasts) ? this.broadcasts : []) as JsonValue[],
      gameResult: (this.gameResult ?? { over: false }) as JsonValue,
      players: this.getPlayers(),
      ...(validReceipts.length > 0 ? { actionReceipts: validReceipts } : {}),
    };
  }

  public getSnapshot(): RoomSnapshot | undefined {
    if (!this.started || !this.state) return undefined;
    return this.buildCurrentSnapshot();
  }

  private persistWalletAndArchive(): void {
    if (!this.state) return;
    const walletVal =
      this.state.walletCoins?.[SIM_PLAYER_ID] ?? this.state.balances?.[SIM_PLAYER_ID];
    if (typeof walletVal === "number" && Number.isFinite(walletVal)) {
      writePersistedSimWallet(walletVal);
    }
    const claimDay = this.state.lastDailyClaimDayByPlayer?.[SIM_PLAYER_ID];
    if (typeof claimDay === "string" && claimDay) {
      writePersistedDailyClaimDay(claimDay);
    }

    const settledRounds = Array.isArray(this.state.matchSettledRounds)
      ? this.state.matchSettledRounds
      : [];
    let archiveChanged = false;
    for (const round of settledRounds) {
      if (!round || typeof round.roundId !== "string" || !round.roundId) continue;
      if (this.seenArchiveRoundIds.has(round.roundId)) continue;
      this.seenArchiveRoundIds.add(round.roundId);
      const mySeats = Array.isArray(round.seatResults)
        ? round.seatResults.filter((sr) => sr?.userId === SIM_PLAYER_ID)
        : [];
      if (mySeats.length === 0) continue;

      const totalBet = mySeats.reduce((s, r) => s + (Number(r.bet) || 0), 0);
      const totalNet = mySeats.reduce((s, r) => s + (Number(r.net) || 0), 0);
      const handsWon = mySeats.filter((r) => (Number(r.net) || 0) > 0).length;
      const entry = {
        matchId: `${this.matchId}_${round.roundId}`,
        gameId: SIM_GAME_ID,
        versionId: ROYAL_BLACKJACK_RULES_VERSION,
        environment: "development",
        endedAt: new Date(round.timestamp || Date.now()).toISOString(),
        players: [SIM_PLAYER_ID],
        result: {
          over: true,
          summary: {
            playerStats: {
              [SIM_PLAYER_ID]: {
                roundsPlayed: 1,
                handsWon,
                totalBet,
                netCoins: totalNet,
              },
            },
            settledRounds: [round],
          },
        },
      } as unknown as ArchiveHistoryEntry;

      this.archiveEntries = [entry, ...this.archiveEntries].slice(0, 100);
      archiveChanged = true;
    }

    if (archiveChanged) {
      writePersistedSimArchive(this.archiveEntries);
    }
  }

  private emitSnapshot(): void {
    if (!this.state) return;
    const snapshot = this.buildCurrentSnapshot();
    const allocation = this.getAllocation();
    const players = this.getPlayers();
    const stateObj =
      snapshot.state && typeof snapshot.state === "object" && !Array.isArray(snapshot.state)
        ? (snapshot.state as Record<string, unknown>)
        : {};
    this.callbacks.onSnapshot?.(stateObj, allocation, snapshot, players);
  }

  private needsBackgroundTick(): boolean {
    if (!this.state) return false;
    if (
      this.state.phase === "playing" ||
      this.state.phase === "dealer_turn" ||
      (this.state.phase === "betting" &&
        this.state.seats.some((s) => s?.playerId && !s.isReady))
    ) {
      return true;
    }
    if (this.state.customTables && typeof this.state.customTables === "object") {
      for (const ct of Object.values(this.state.customTables)) {
        if (
          ct &&
          ct.status !== "closed" &&
          (ct.phase === "playing" ||
            ct.phase === "dealer_turn" ||
            Boolean(ct.emptySince) ||
            (ct.phase === "betting" && ct.seats.some((s) => s?.playerId && !s.isReady)))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private startBackgroundLoop(): void {
    if (this.tickInterval) return;
    this.tickInterval = setInterval(() => {
      if (!this.started || !this.state || !this.needsBackgroundTick()) return;
      void this.enqueue(async () => {
        if (!this.state || !this.needsBackgroundTick()) return;
        const prevRev = Number(this.state.viewRev || 0);
        const nextTick = this.tick + 1;
        const roster = Array.isArray(this.state.players) ? this.state.players : [SIM_PLAYER_ID];
        const tickRes = await royalBlackjackGameServer.tick(
          { tick: nextTick, elapsedSeconds: this.getElapsedSeconds(), inputs: [] },
          this.state,
          roster
        );
        this.state = tickRes.state;
        this.playerViews = tickRes.playerViews as Record<string, Record<string, unknown>> | undefined;
        this.broadcasts = tickRes.broadcasts || [];
        this.persistWalletAndArchive();

        const nextRev = Number(this.state.viewRev || 0);
        if (nextRev !== prevRev || (tickRes.broadcasts && tickRes.broadcasts.length > 0)) {
          this.tick = nextTick;
          this.emitSnapshot();
        }
      });
    }, 450);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.actionQueue.then(fn, fn);
    this.actionQueue = next.catch(() => {});
    return next;
  }

  public async connect(callbacks?: LocalSimSnapshotCallbacks): Promise<{
    allocation: RoomMatch;
    snapshot: RoomSnapshot;
    players: RoomPlayer[];
  }> {
    if (callbacks) {
      this.callbacks = { ...this.callbacks, ...callbacks };
    }

    if (this.started && this.state) {
      const snapshot = this.buildCurrentSnapshot();
      const allocation = this.getAllocation();
      const players = this.getPlayers();
      this.emitSnapshot();
      return { allocation, snapshot, players };
    }

    if (this.initPromise) {
      const res = await this.initPromise;
      this.emitSnapshot();
      return res;
    }

    this.initPromise = (async () => {
      this.archiveEntries = readPersistedSimArchive();
      for (const item of this.archiveEntries) {
        if (item?.matchId) this.seenArchiveRoundIds.add(item.matchId);
      }

      this.matchSeq = 1;
      this.matchId = `sim_${Date.now().toString(36)}_${generateRandomHex(4)}`;
      this.tick = 0;
      this.startedAtMs = Date.now();
      this.joinedAtMs = Date.now();

      const seedHex = generateRandomHex(32);
      const initRes = await royalBlackjackGameServer.init({
        matchId: this.matchId,
        gameId: SIM_GAME_ID,
        players: [SIM_PLAYER_ID],
        matchSeq: this.matchSeq,
        options: {
          randomSeed: seedHex,
          mode: "regular",
          minBet: 10,
          maxBet: 500,
          actionTimeLimitSec: 20,
        },
      });

      this.state = initRes.state;
      this.playerViews = initRes.playerViews as Record<string, Record<string, unknown>> | undefined;
      this.broadcasts = initRes.broadcasts || [];

      const joinRes = await royalBlackjackGameServer.onPlayerJoin(SIM_PLAYER_ID, this.state, [SIM_PLAYER_ID]);
      this.state = joinRes.state;
      this.playerViews = joinRes.playerViews as Record<string, Record<string, unknown>> | undefined;

      const savedWallet = readPersistedSimWallet();
      if (savedWallet !== null && this.state) {
        this.state.walletCoins = { ...(this.state.walletCoins || {}), [SIM_PLAYER_ID]: savedWallet };
        this.state.balances = { ...(this.state.balances || {}), [SIM_PLAYER_ID]: savedWallet };
        this.state.durableWalletLoadedByPlayer = { ...(this.state.durableWalletLoadedByPlayer || {}), [SIM_PLAYER_ID]: true };
      }
      const savedDailyClaimDay = readPersistedDailyClaimDay();
      if (savedDailyClaimDay && this.state) {
        this.state.lastDailyClaimDayByPlayer = { ...(this.state.lastDailyClaimDayByPlayer || {}), [SIM_PLAYER_ID]: savedDailyClaimDay };
      }

      const syncGuard = computeActionGuardFromNormalizedState(this.state, SIM_PLAYER_ID, { action: "sync_profile", name: SIM_PLAYER_NAME });
      const syncTick = await royalBlackjackGameServer.tick(
        {
          tick: ++this.tick,
          elapsedSeconds: this.getElapsedSeconds(),
          inputs: [{ playerId: SIM_PLAYER_ID, data: { action: "sync_profile", name: SIM_PLAYER_NAME, ...(syncGuard ? { actionGuard: syncGuard } : {}) } }],
        },
        this.state,
        [SIM_PLAYER_ID]
      );
      this.state = syncTick.state;
      this.playerViews = syncTick.playerViews as Record<string, Record<string, unknown>> | undefined;
      this.broadcasts = syncTick.broadcasts || [];
      this.persistWalletAndArchive();

      this.started = true;
      this.startBackgroundLoop();

      const snapshot = this.buildCurrentSnapshot();
      const allocation = this.getAllocation();
      const players = this.getPlayers();
      this.callbacks.onPlayersChanged?.(players);
      this.emitSnapshot();
      return { allocation, snapshot, players };
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  public async sendAction(
    action: Record<string, JsonValue>
  ): Promise<{ ok: boolean; code?: string; error?: string }> {
    if (!this.started || !this.state) await this.connect();

    return this.enqueue(async () => {
      if (!this.state) {
        return { ok: false, code: "NOT_CONNECTED", error: "Simulated room host is not initialized." };
      }

      const clientReqId =
        typeof action.clientReqId === "string" && action.clientReqId
          ? action.clientReqId
          : `sim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

      const actionId = `act_${clientReqId}`;
      const freshGuard = computeActionGuardFromNormalizedState(this.state, SIM_PLAYER_ID, action as Record<string, unknown>);
      if (!freshGuard) {
        return { ok: false, code: "ACTION_PRECONDITION_FAILED", error: "Action precondition is no longer valid on current room state." };
      }
      const payload: Record<string, JsonValue> = { ...action, clientReqId, actionGuard: freshGuard };

      const expectedTick = this.tick;
      this.tick += 1;
      const roster = Array.isArray(this.state.players) ? this.state.players : [SIM_PLAYER_ID];
      const tickRes = await royalBlackjackGameServer.tick(
        {
          tick: this.tick,
          elapsedSeconds: this.getElapsedSeconds(),
          inputs: [{ playerId: SIM_PLAYER_ID, data: payload as Parameters<typeof royalBlackjackGameServer.tick>[0]["inputs"][number]["data"], actionId, timestamp: Date.now() }],
        },
        this.state,
        roster
      );

      this.state = tickRes.state;
      this.playerViews = tickRes.playerViews as Record<string, Record<string, unknown>> | undefined;
      this.broadcasts = tickRes.broadcasts || [];
      const actionResult = tickRes.actionResults?.find((r) => r.actionId === actionId);
      if (actionResult) {
        this.recentActionReceipts = [
          ...this.recentActionReceipts.filter((r) => r.actionId !== actionId),
          {
            actionId,
            playerId: SIM_PLAYER_ID,
            expectedTick,
            committedTick: this.tick,
            status: actionResult.status,
            ...(actionResult.code ? { code: actionResult.code } : {}),
          },
        ].slice(-16);
      }

      this.persistWalletAndArchive();
      this.emitSnapshot();

      if (actionResult) {
        return actionResult.status === "applied"
          ? { ok: true }
          : {
              ok: false,
              code: actionResult.code,
              error: actionResult.code ? `Action rejected (${actionResult.code}).` : "Action was rejected.",
            };
      }

      const matched = (this.state.recentClientActionOutcomes?.[SIM_PLAYER_ID] || []).find(
        (o) => o.reqId === actionId
      );
      if (matched) {
        return matched.status === "applied"
          ? { ok: true }
          : {
              ok: false,
              code: matched.code,
              error: matched.code ? `Action rejected (${matched.code}).` : "Action was rejected.",
            };
      }

      return { ok: false, code: "ACTION_UNRESOLVED" };
    });
  }

  public getArchivePage(limit = 50, offset = 0): ArchiveHistoryPage {
    const safeLimit = Math.max(1, Math.trunc(limit));
    const safeOffset = Math.max(0, Math.trunc(offset));
    const slice = this.archiveEntries.slice(safeOffset, safeOffset + safeLimit);
    const total = this.archiveEntries.length;
    const page = Math.floor(safeOffset / safeLimit) + 1;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    return {
      items: slice,
      pagination: { page, pageSize: safeLimit, total, totalPages },
    } as unknown as ArchiveHistoryPage;
  }

  public disconnect(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    this.started = false;
  }
}

let singletonSimHost: LocalSimRoomHost | null = null;

export function getLocalSimRoomHost(): LocalSimRoomHost {
  if (!singletonSimHost) {
    singletonSimHost = new LocalSimRoomHost();
  }
  return singletonSimHost;
}
