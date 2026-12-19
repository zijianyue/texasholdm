import {
  fetchAllRandseedMatchHistory,
  formatOpaquePlayerId,
  getRandseedCurrentPlayerProfile,
  getRandseedOnlinePlayers,
  getRandseedRoomAllocation,
  getRandseedRoomError,
  getRandseedRoomSnapshot,
  getRandseedRoomStatus,
  initRandseedRuntime,
  isRandseedPlatformHosted,
  isRandseedRoomConnected,
  matchRandseedRoom,
  onRandseedRoomStatusChange,
  sendRandseedRoomAction,
  sendRandseedRoomActionConfirmed,
  type RoomPlayer,
  type RoomSnapshot,
} from '../../lib/randseedRuntime';
import { invalidateRandseedAgentObservation } from '../../lib/randseedAgentBridge';
import {
  appendMatchSettledRoundsIfNew,
  appendRoundRecordIfNew,
  buildPersonalArchiveFromEntries,
} from './archiveParser';
import {
  getClientPersistedAccount,
  saveClientPersistedAccount,
} from './localAccountFallback';
import { buildOnlinePlayersList } from './onlinePlayers';
import { buildRosterStorePatch, resolveGameOwnerStatus } from './roomRosterSync';
import { mapAllRoomTablesFromSnapshot, readRoomPlayerState } from './snapshotMapper';
import {
  DEFAULT_GAME_COINS,
  type GameStore,
  type PrivateSessionSettlement,
  type User,
} from './types';

type SetFn = (
  partial: Partial<GameStore> | ((state: GameStore) => Partial<GameStore>)
) => void;
type GetFn = () => GameStore;

export interface RoomSyncController {
  getLatestRoomState: () => Record<string, any> | null;
  fetchGameOwnerStatus: () => Promise<boolean>;
  fetchPersonalArchive: (force?: boolean) => Promise<void>;
  login: (
    name: string,
    overrideUserId?: string,
    avatar?: string,
    isCreator?: boolean
  ) => Promise<void>;
  reconnectRoom: () => Promise<void>;
  loadWallet: () => Promise<void>;
  syncStateFromServer: (pullRemote?: boolean) => Promise<void>;
}

export function createRoomSyncController(set: SetFn, get: GetFn): RoomSyncController {
  let latestOnlineRoomState: Record<string, any> | null = null;
  let roomListenersRegistered = false;
  let loginInFlight: Promise<void> | null = null;
  let ownerStatusInFlight: Promise<boolean> | null = null;
  let archiveFetchInFlight: Promise<void> | null = null;
  let archiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let archiveWarmupTimer: ReturnType<typeof setTimeout> | null = null;
  const seenSettledRoundIdsForArchive = new Set<string>();
  let lastAppliedRoomSnapshotSig = '';
  let walletScope = '';

  const loadWallet = async () => {
    const scope = walletScope;
    const { roomStatus, walletStatus, isWalletLoading, isMatchTransitioning } = get();
    if (!scope || roomStatus !== 'connected' || walletStatus === 'ready' || isWalletLoading || isMatchTransitioning) return;
    set({ isWalletLoading: true, walletLoadError: null });
    let error: string | null = null;
    try {
      const result = await sendRandseedRoomActionConfirmed({ action: 'load_wallet' });
      if (!result.ok) error = result.error || 'Could not load your wallet. Try again.';
    } catch {
      error = 'Could not load your wallet. Try again.';
    }
    if (scope === walletScope) {
      set((state) => ({
        isWalletLoading: false,
        walletLoadError: state.walletStatus === 'ready' ? null : error,
      }));
    }
  };

  const applyOnlineRoomSnapshot = (
    rawRoomState: Record<string, any>,
    allocation?: { roomId: string; playerId: string },
    roomPlayers?: RoomPlayer[],
    rawSnapshot?: RoomSnapshot
  ) => {
    if (!allocation?.playerId || !rawSnapshot) return;
    const roomState = readRoomPlayerState(rawRoomState, allocation.playerId, rawSnapshot.matchId);
    if (!roomState) return;
    const isMatchTransitioning = Boolean(
      rawSnapshot?.gameResult &&
        typeof rawSnapshot.gameResult === 'object' &&
        !Array.isArray(rawSnapshot.gameResult) &&
        (rawSnapshot.gameResult as Record<string, unknown>).over === true
    );

    const sdkPlayers = roomPlayers ?? getRandseedOnlinePlayers();
    roomState.playerNames =
      roomState.playerNames && typeof roomState.playerNames === 'object'
        ? { ...roomState.playerNames }
        : {};
    roomState.playerAvatars =
      roomState.playerAvatars && typeof roomState.playerAvatars === 'object'
        ? { ...roomState.playerAvatars }
        : {};

    const sdkRosterById = new Map<string, RoomPlayer>();
    if (Array.isArray(sdkPlayers)) {
      for (const rp of sdkPlayers) {
        if (!rp || typeof rp.playerId !== 'string' || !rp.playerId.trim()) continue;
        const pid = rp.playerId.trim();
        sdkRosterById.set(pid, rp);
        if (typeof rp.displayName === 'string' && rp.displayName.trim()) {
          roomState.playerNames[pid] = rp.displayName.trim();
        }
        if (typeof rp.avatarUrl === 'string' && rp.avatarUrl.trim()) {
          roomState.playerAvatars[pid] = rp.avatarUrl.trim();
        }
      }
    }

    const current = get().currentUser;
    const resolvedId = allocation.playerId;

    const myRosterProfile =
      sdkRosterById.get(resolvedId) || getRandseedCurrentPlayerProfile(resolvedId);
    const confirmedOwner = Boolean(
      get().isGameOwner ||
        myRosterProfile?.isGameCreator === true ||
        roomState._privateState?.isGameOwner === true
    );

    const viewRev = Number(roomState.viewRev || 0);
    if (viewRev > 0 && get().roomStatus === 'connected' && current?.id === resolvedId) {
      const rosterSig = Array.isArray(sdkPlayers)
        ? sdkPlayers.map((rp) => `${rp.playerId}:${rp.displayName ?? ''}:${rp.avatarUrl ?? ''}:${rp.isGameCreator === true ? '1' : '0'}`).join(',')
        : '';
      const disconnectedSig = Array.isArray(roomState.disconnectedPlayerIds)
        ? roomState.disconnectedPlayerIds.join(',')
        : '';
      const placeBetsGuardSig = typeof roomState.actionGuards?.placeBets === 'string' ? roomState.actionGuards.placeBets : '';
      const snapSig = `${roomState.matchId ?? ''}:${roomState.matchSeq ?? 0}:${viewRev}:${resolvedId}:${confirmedOwner ? '1' : '0'}:${isMatchTransitioning ? '1' : '0'}:${placeBetsGuardSig}:${rosterSig}:${disconnectedSig}`;
      if (snapSig === lastAppliedRoomSnapshotSig) return;
      lastAppliedRoomSnapshotSig = snapSig;
    } else {
      lastAppliedRoomSnapshotSig = '';
    }

    const sdkMyName =
      typeof myRosterProfile?.displayName === 'string' && myRosterProfile.displayName.trim()
        ? myRosterProfile.displayName.trim()
        : '';
    const sdkMyAvatar =
      typeof myRosterProfile?.avatarUrl === 'string' && myRosterProfile.avatarUrl.trim()
        ? myRosterProfile.avatarUrl.trim()
        : '';

    const resolvedName =
      sdkMyName ||
      (roomState.playerNames?.[resolvedId] && roomState.playerNames[resolvedId] !== resolvedId
        ? roomState.playerNames[resolvedId]
        : '') ||
      (current?.name && current.name !== 'Player' ? current.name : '') ||
      formatOpaquePlayerId(resolvedId);

    const resolvedAvatar =
      sdkMyAvatar || roomState.playerAvatars?.[resolvedId] || current?.avatar || undefined;

    roomState.playerNames[resolvedId] = resolvedName;
    if (resolvedAvatar) roomState.playerAvatars[resolvedId] = resolvedAvatar;

    const walletStatus: GameStore['walletStatus'] = roomState._privateState.walletStatus ?? 'ready';
    // The private snapshot has a numeric wallet only after the hosted read succeeds.
    const serverBalance = walletStatus === 'ready' ? roomState._privateState.walletCoins : 0;
    const scope = JSON.stringify([allocation.roomId, resolvedId, rawSnapshot.matchId]);
    const newWalletScope = scope !== walletScope;
    walletScope = scope;

    const durableLoaded = Boolean(roomState.durableWalletLoadedByPlayer?.[resolvedId]);
    const allowLocalFallback = roomState._privateState.walletStatus === undefined && !isRandseedPlatformHosted();
    const persistedClientAcct = allowLocalFallback ? getClientPersistedAccount(resolvedId) : null;
    const serverDailyClaimDay =
      typeof roomState.lastDailyClaimDayByPlayer?.[resolvedId] === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(roomState.lastDailyClaimDayByPlayer[resolvedId])
        ? (roomState.lastDailyClaimDayByPlayer[resolvedId] as string)
        : null;
    const syncedUser: User = {
      id: resolvedId,
      name: resolvedName,
      avatar: resolvedAvatar,
      balance: serverBalance,
      bonusBalance: current?.bonusBalance ?? 0,
      role: confirmedOwner ? 'creator' : 'player',
      isCreator: confirmedOwner,
    };

    const nextTables = mapAllRoomTablesFromSnapshot(roomState, get().tables);

    let updatedRecords = get().gameRecords;
    if (allowLocalFallback && persistedClientAcct?.records?.length) {
      const existingIds = new Set(updatedRecords.map((r) => r.id));
      for (const cachedRec of persistedClientAcct.records) {
        if (cachedRec?.id && !existingIds.has(cachedRec.id)) {
          existingIds.add(cachedRec.id);
          updatedRecords = [...updatedRecords, cachedRec];
        }
      }
    }
    for (const t of Object.values(nextTables)) {
      updatedRecords = appendRoundRecordIfNew(updatedRecords, t, resolvedId);
    }
    updatedRecords = appendMatchSettledRoundsIfNew(
      updatedRecords,
      roomState.matchSettledRounds,
      resolvedId
    );

    if (
      allowLocalFallback &&
      (durableLoaded ||
        serverBalance !== DEFAULT_GAME_COINS ||
        updatedRecords.length > 0 ||
        Boolean(serverDailyClaimDay))
    ) {
      saveClientPersistedAccount(syncedUser, updatedRecords, serverDailyClaimDay);
    }

    const hasAuthoritativeUnlocks = Array.isArray(roomState._privateState?.unlockedTableIds);
    const nextUnlocked: Record<string, boolean> = hasAuthoritativeUnlocks
      ? {}
      : { ...get().unlockedTableIds };
    if (hasAuthoritativeUnlocks) {
      for (const tid of roomState._privateState.unlockedTableIds as string[]) {
        if (typeof tid === 'string' && tid) nextUnlocked[tid] = true;
      }
    }
    for (const t of Object.values(nextTables)) {
      if (t.houseId === resolvedId) nextUnlocked[t.id] = true;
    }

    const onlinePlayers = buildOnlinePlayersList(nextTables, syncedUser, sdkPlayers, roomState);
    const curActive = get().activeTableId;
    const nextActiveId =
      curActive && (!nextTables[curActive] || nextTables[curActive].status === 'closed')
        ? null
        : curActive;

    const disconnectedPlayerIds: string[] = Array.isArray(roomState.disconnectedPlayerIds)
      ? roomState.disconnectedPlayerIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];

    let detectedNewSettledRound = false;
    for (const t of Object.values(nextTables)) {
      const roundId = t.lastRoundSummary?.roundId;
      if (roundId && !seenSettledRoundIdsForArchive.has(roundId)) {
        seenSettledRoundIdsForArchive.add(roundId);
        if (get().personalArchiveLastFetchedAt !== null) detectedNewSettledRound = true;
      }
    }

    const recentPrivateSettlements: PrivateSessionSettlement[] = Array.isArray(
      roomState._privateState?.recentPrivateSettlements
    )
      ? (roomState._privateState.recentPrivateSettlements as PrivateSessionSettlement[])
      : get().recentPrivateSettlements;

    latestOnlineRoomState = roomState;
    set({
      currentUser: syncedUser,
      isGameOwner: confirmedOwner,
      tables: nextTables,
      gameRecords: updatedRecords,
      onlinePlayers,
      disconnectedPlayerIds,
      unlockedTableIds: nextUnlocked,
      recentPrivateSettlements,
      lastDailyClaimDay: serverDailyClaimDay,
      activeTableId: nextActiveId,
      roomStatus: 'connected',
      roomError: null,
      hasReceivedRoomSnapshot: true,
      walletStatus,
      ...(newWalletScope ? { sandboxWalletReadback: null } : {}),
      ...(roomState._privateState.sandboxWalletReadback
        ? { sandboxWalletReadback: roomState._privateState.sandboxWalletReadback }
        : {}),
      ...(newWalletScope || walletStatus === 'ready' ? { walletLoadError: null, isWalletLoading: false } : {}),
      isMatchTransitioning,
    });
    if (newWalletScope && walletStatus !== 'ready') void loadWallet();
    invalidateRandseedAgentObservation();

    if (get().personalArchiveStatus === 'idle') {
      if (!archiveWarmupTimer) {
        archiveWarmupTimer = setTimeout(() => {
          archiveWarmupTimer = null;
          if (get().personalArchiveStatus === 'idle') {
            get().fetchPersonalArchive().catch(() => {});
          }
        }, 1000);
      }
    } else if (detectedNewSettledRound) {
      if (archiveRefreshTimer) clearTimeout(archiveRefreshTimer);
      archiveRefreshTimer = setTimeout(() => {
        archiveRefreshTimer = null;
        get().fetchPersonalArchive(true).catch(() => {});
      }, 600);
    }
  };

  const connectAndSyncRoom = async (fallbackName = 'Player', fallbackAvatar?: string) => {
    const res = await matchRandseedRoom(
      (roomState, allocation, snapshot, players) => {
        applyOnlineRoomSnapshot(roomState, allocation, players, snapshot);
      },
      (players) => {
        set((state) => buildRosterStorePatch(state, players, latestOnlineRoomState));
      }
    );

    if (
      res?.snapshot?.state &&
      typeof res.snapshot.state === 'object' &&
      !Array.isArray(res.snapshot.state)
    ) {
      applyOnlineRoomSnapshot(
        res.snapshot.state as Record<string, any>,
        res.allocation,
        res.players,
        res.snapshot
      );
    }

    const syncedSelf = get().currentUser;
    const syncedName =
      (syncedSelf?.name && syncedSelf.name !== 'Player' ? syncedSelf.name : '') ||
      (fallbackName && fallbackName !== 'Player' ? fallbackName : '') ||
      syncedSelf?.name ||
      'Player';
    const syncedAvatar = syncedSelf?.avatar || fallbackAvatar;
    void sendRandseedRoomAction({
      action: 'sync_profile',
      name: syncedName,
      ...(syncedAvatar && syncedAvatar.length <= 4096 ? { avatar: syncedAvatar } : {}),
    }).catch(() => false);
  };

  return {
    getLatestRoomState: () => latestOnlineRoomState,
    loadWallet,

    fetchGameOwnerStatus: async () => {
      if (ownerStatusInFlight) return ownerStatusInFlight;
      ownerStatusInFlight = resolveGameOwnerStatus(get, set, () => latestOnlineRoomState).finally(
        () => {
          ownerStatusInFlight = null;
        }
      );
      return ownerStatusInFlight;
    },

    fetchPersonalArchive: async (force = false) => {
      const state = get();
      if (archiveFetchInFlight) return archiveFetchInFlight;
      if (
        !force &&
        state.personalArchiveStatus === 'loaded' &&
        state.personalArchiveLastFetchedAt &&
        Date.now() - state.personalArchiveLastFetchedAt < 5000
      ) {
        return;
      }

      archiveFetchInFlight = (async () => {
        set({ personalArchiveStatus: 'loading', personalArchiveError: null });
        const res = await fetchAllRandseedMatchHistory({
          pageSize: force ? 100 : 50,
          maxPages: force ? 10 : 2,
        });
        if (res.error) {
          set({ personalArchiveStatus: 'error', personalArchiveError: res.error });
          return;
        }
        const parsed = buildPersonalArchiveFromEntries(res.items, get().currentUser?.id);
        set({
          personalArchive: parsed,
          personalArchiveStatus: 'loaded',
          personalArchiveError: null,
          personalArchiveLastFetchedAt: Date.now(),
        });
      })().finally(() => {
        archiveFetchInFlight = null;
      });
      return archiveFetchInFlight;
    },

    login: async (name: string, _overrideUserId?: string, avatar?: string) => {
      if (loginInFlight) return loginInFlight;
      loginInFlight = (async () => {
        if (!roomListenersRegistered) {
          roomListenersRegistered = true;
          onRandseedRoomStatusChange((status, error) => {
            set({ roomStatus: status, roomError: error });
          });
        }
        void initRandseedRuntime().catch(() => null);
        void get().fetchGameOwnerStatus().catch(() => false);
        await connectAndSyncRoom(
          (name && name !== 'Player' ? name : '') || 'Player',
          avatar || undefined
        );
      })().finally(() => {
        loginInFlight = null;
      });
      return loginInFlight;
    },

    reconnectRoom: async () => {
      const cur = get().currentUser;
      await connectAndSyncRoom(cur?.name || 'Player', cur?.avatar);
    },

    syncStateFromServer: async (_pullRemote = false) => {
      const status = getRandseedRoomStatus();
      const error = getRandseedRoomError();
      const allocation = getRandseedRoomAllocation();
      const snapshot = getRandseedRoomSnapshot();

      if (status !== get().roomStatus || error !== get().roomError) {
        set({ roomStatus: status, roomError: error });
      }
      if (
        !isRandseedRoomConnected() ||
        !allocation?.roomId ||
        !allocation?.playerId ||
        !snapshot?.state ||
        typeof snapshot.state !== 'object' ||
        Array.isArray(snapshot.state)
      ) {
        return;
      }
      applyOnlineRoomSnapshot(
        snapshot.state as Record<string, any>,
        allocation,
        getRandseedOnlinePlayers(),
        snapshot
      );
    },
  };
}
