import {
  ArchiveClientError,
  RuntimeClientError,
  isOwnerReportPage,
  type AgentPlayerTransition,
  type AgentPlayerView,
  type AgentPlayerViewUpdate,
  type ArchiveHistoryEntry,
  type ArchiveHistoryPage,
  type MatchReplayResult,
  type OwnerReportPage,
  type OwnerReportPageRequest,
  type RoomActionReceipt,
  type RoomConnectionStatus,
  type RoomMatch,
  type RoomPlayer,
  type RoomSnapshot,
  type RoomWarmReceipt,
  type RuntimeLoadingProgress,
  type RuntimeViewportDeclaration,
} from "@randseed/game-sdk";

export { ArchiveClientError, RuntimeClientError, isOwnerReportPage };

export type {
  AgentPlayerTransition,
  AgentPlayerView,
  AgentPlayerViewUpdate,
  OwnerReportPage,
  OwnerReportPageRequest,
  RoomActionReceipt,
  RoomConnectionStatus,
  RoomMatch,
  RoomPlayer,
  RoomSnapshot,
  RoomWarmReceipt,
  RuntimeLoadingProgress,
  RuntimeViewportDeclaration,
  ArchiveHistoryEntry,
  ArchiveHistoryPage,
  MatchReplayResult,
};

export {
  DESIGN_VIEWPORT_WIDTH,
  DESIGN_VIEWPORT_HEIGHT,
  DEFAULT_RUNTIME_VIEWPORT,
  RANDSEED_GAME_ID,
  RANDSEED_HOST_ORIGIN,
  GAME_SLUG,
  formatOpaquePlayerId,
  isRandseedPlatformHosted,
  isPreviewSandboxAllowed,
} from "./randseed/env";

export {
  initRandseedRuntime,
  markRandseedGameReady,
  requestRandseedFullscreen,
  reportRandseedLoadingProgress,
  fetchRandseedOwnerReportPage,
  setRandseedMuted,
  readRandseedProgress,
  saveRandseedProgress,
} from "./randseed/runtimeClient";

export {
  type RoomAgentProof,
  type AgentPlayerViewStatus,
  getLatestRandseedAgentPlayerView,
  getRandseedAgentPlayerViewStatus,
  onRandseedAgentPlayerViewUpdate,
  onRandseedRoomStatusChange,
  getRandseedOnlinePlayers,
  getRandseedCurrentPlayerProfile,
  isRandseedRoomConnected,
  getRandseedRoomStatus,
  getRandseedRoomError,
  getRandseedRoomAllocation,
  getRandseedRoomSnapshot,
  disconnectRandseedRoom,
  matchRandseedRoom,
  sendRandseedRoomActionConfirmed,
  sendRandseedRoomAction,
  readyRandseedRoom,
  warmRandseedRoom,
  measureRandseedRoomRtt,
  refreshRandseedRoomState,
} from "./randseed/roomClientManager";

export {
  type PersonalArchiveFetchResult,
  fetchAllRandseedMatchHistory,
  fetchRandseedMatchHistory,
  fetchRandseedMatchReplay,
} from "./randseed/archiveApi";
