import { create } from 'zustand';
import { getRandseedRoomError, getRandseedRoomStatus, isRandseedPlatformHosted } from '../lib/randseedRuntime';
import { createEmptyPersonalArchive } from './game/archiveParser';
import { getLastClientPersistedAccount } from './game/localAccountFallback';
import { computeRuntimeGameStats } from './game/onlinePlayers';
import { createRoomSyncController, type RoomSyncController } from './game/roomSync';
import { createInitialBootstrapTable1 } from './game/snapshotMapper';
import { createTableActions } from './game/tableActions';
import {
  DEFAULT_GAME_COINS,
  isPrivateSessionRegularTable,
  isPrivateTableLockedForUser,
  type ActionOutcome,
  type CardSuit,
  type CardValue,
  type GameRecord,
  type GameStore,
  type Hand,
  type HandStatus,
  type OnlinePlayerEntry,
  type PersonalArchiveData,
  type PersonalArchiveLegacyAggregates,
  type PlayerSeat,
  type PlayingCard,
  type PrivateSessionSettlement,
  type SeatResult,
  type SideBets,
  type Table,
  type TableMode,
  type TableSettings,
  type TournamentRecord,
  type TournamentSettings,
  type User,
  type WinningRule,
} from './game/types';

export {
  DEFAULT_GAME_COINS,
  isPrivateSessionRegularTable,
  isPrivateTableLockedForUser,
  type ActionOutcome,
  type CardSuit,
  type CardValue,
  type GameRecord,
  type GameStore,
  type Hand,
  type HandStatus,
  type OnlinePlayerEntry,
  type PersonalArchiveData,
  type PersonalArchiveLegacyAggregates,
  type PlayerSeat,
  type PlayingCard,
  type PrivateSessionSettlement,
  type SeatResult,
  type SideBets,
  type Table,
  type TableMode,
  type TableSettings,
  type TournamentRecord,
  type TournamentSettings,
  type User,
  type WinningRule,
};

let activeRoomSyncController: RoomSyncController | null = null;

export function getRuntimeGameStats() {
  const storeState = useGameStore.getState();
  return computeRuntimeGameStats(
    storeState.tables,
    storeState.onlinePlayers,
    storeState.isGameOwner,
    activeRoomSyncController?.getLatestRoomState() ?? null
  );
}

export const useGameStore = create<GameStore>((set, get) => {
  const roomSync = createRoomSyncController(set, get);
  activeRoomSyncController = roomSync;
  const tableActions = createTableActions(set, get);

  const hosted = isRandseedPlatformHosted();
  const lastCachedAccount = hosted ? null : getLastClientPersistedAccount();

  const initialBootstrapUser: User = {
    id: lastCachedAccount?.userId || 'connecting_player',
    name: lastCachedAccount?.name || 'Player',
    avatar: lastCachedAccount?.avatar,
    balance: hosted ? 0 :
      typeof lastCachedAccount?.balance === 'number' && lastCachedAccount.balance > 0
        ? lastCachedAccount.balance
        : DEFAULT_GAME_COINS,
    bonusBalance: 0,
    role: lastCachedAccount?.isCreator ? 'creator' : 'player',
    isCreator: Boolean(lastCachedAccount?.isCreator),
  };

  return {
    currentUser: initialBootstrapUser,
    isGameOwner: Boolean(lastCachedAccount?.isCreator),
    tables: { table_1: createInitialBootstrapTable1() },
    activeTableId: null,
    gameRecords: lastCachedAccount?.records || [],
    onlinePlayers: [],
    disconnectedPlayerIds: [],
    unlockedTableIds: {},
    recentPrivateSettlements: [],
    lastDailyClaimDay: null,
    roomStatus: getRandseedRoomStatus(),
    roomError: getRandseedRoomError(),
    hasReceivedRoomSnapshot: false,
    walletStatus: hosted ? 'pending' : 'ready',
    isWalletLoading: false,
    walletLoadError: null,
    sandboxWalletReadback: null,
    isMatchTransitioning: false,
    isActionPending: false,
    personalArchive: createEmptyPersonalArchive(),
    personalArchiveStatus: 'idle',
    personalArchiveError: null,
    personalArchiveLastFetchedAt: null,

    fetchPersonalArchive: roomSync.fetchPersonalArchive,
    fetchGameOwnerStatus: roomSync.fetchGameOwnerStatus,
    login: roomSync.login,
    reconnectRoom: roomSync.reconnectRoom,
    loadWallet: roomSync.loadWallet,
    syncStateFromServer: roomSync.syncStateFromServer,

    ...tableActions,
  };
});

if (typeof window !== 'undefined') {
  queueMicrotask(() => {
    useGameStore.getState().login('Player').catch(() => {});
  });
}
