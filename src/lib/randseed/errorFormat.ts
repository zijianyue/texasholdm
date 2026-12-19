import { RoomClientError } from "@randseed/game-sdk";

export function formatRoomErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof RoomClientError) {
    switch (err.code) {
      case "GAME_ID_UNAVAILABLE":
        return "Platform Game ID is unavailable. Launch through RandSeed or configure VITE_RANDSEED_GAME_ID.";
      case "ROOM_SDK_UPGRADE_REQUIRED":
        return "Room SDK update required. Please refresh to load the latest version.";
      case "GAME_SCOPE_MISMATCH":
        return "Game scope mismatch with platform room allocation.";
      case "ROOM_SCOPE_CHANGED":
        return "Room scope changed during connection. Please reconnect.";
      case "ROOM_START_TIMEOUT":
        return "The online room did not finish starting in time.";
      case "ACTION_RECEIPT_TIMEOUT":
        return "The action timed out waiting for confirmation.";
      case "CAPABILITY_UNAVAILABLE":
        return "Online room capability is unavailable on this host.";
      case "INVALID_GAME_STATE":
        return "Received an invalid game state from the room host.";
      case "INVALID_ROOM_RESPONSE":
        return "Received an invalid room protocol response.";
      case "ROOM_CONFLICT":
        return "Room state updated simultaneously. Retrying automatically — please try again if needed.";
      case "SECURE_RANDOM_UNAVAILABLE":
        return "Browser secure random generator is unavailable.";
      default:
        if (err.message) return err.message;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function formatActionRejectionCode(code?: string): string {
  switch (code) {
    case "ROOM_TABLE_LIMIT_REACHED":
      return "This room has reached the maximum number of active custom tables (15).";
    case "HOST_TABLE_LIMIT_REACHED":
      return "You already have 3 active custom tables open. Close an existing table first.";
    case "INVALID_TABLE_CODE":
      return "Incorrect 4-digit Table Code.";
    case "TABLE_NOT_FOUND":
      return "The requested table was not found or has already closed.";
    case "TABLE_UNAVAILABLE":
      return "This table is currently paused or closed.";
    case "UNAUTHORIZED":
      return "Only the table host can perform this action.";
    case "INSUFFICIENT_FUNDS":
      return "Insufficient Game Coins for this action.";
    case "INSUFFICIENT_LIQUIDITY":
      return "Amount exceeds available table liquidity.";
    case "HOUSE_INSUFFICIENT_LIQUIDITY":
      return "Host bankroll cannot cover this wager. Ask the host to add liquidity or lower your bet.";
    case "INVALID_LIQUIDITY":
      return "Host bankroll must meet the minimum requirement (Min Bet × 10 × Max Seats).";
    case "INVALID_BUY_IN":
      return "Buy-in amount must be at least the table minimum bet and within your wallet balance.";
    case "INVALID_AMOUNT":
      return "Please enter a valid positive amount.";
    case "SEAT_TAKEN":
      return "That seat has already been taken by another player.";
    case "ALREADY_SEATED":
      return "You already occupy a seat at this tournament table.";
    case "NOT_SEATED":
      return "You are not currently seated at this table.";
    case "TOURNAMENT_LOCKED":
      return "Tournament seats are locked until the tournament concludes.";
    case "NO_READY_PLAYERS":
      return "Not enough ready seats to start the hand yet.";
    case "NOT_YOUR_TURN":
      return "Please wait for your turn to act.";
    case "INVALID_PHASE":
      return "This action is not available during the current table phase.";
    case "CANNOT_DOUBLE":
      return "Double Down is only available on your initial two cards.";
    case "CANNOT_SPLIT":
      return "Split is only available on matching initial two-card pairs (up to 4 hands).";
    case "CANNOT_INSURE":
      return "Insurance is not available on this hand.";
    case "DAILY_ALREADY_CLAIMED":
      return "Today's free 1,000 Coins have already been claimed. Come back tomorrow!";
    case "DAILY_CLAIM_TIME_UNAVAILABLE":
      return "Daily Coins are unavailable in this room.";
    case "PURCHASE_UNAVAILABLE":
      return "Game Coins purchases are unavailable.";
    case "WALLET_IN_USE":
      return "Your Coins are reserved for play in another room.";
    case "GAME_DATA_DISABLED":
      return "Wallet storage is disabled on this host.";
    case "GAME_DATA_SCOPE_UNAVAILABLE":
    case "GAME_DATA_UNAVAILABLE":
    case "WALLET_DATA_UNAVAILABLE":
      return "Wallet storage is temporarily unavailable.";
    case "WALLET_RETIRED":
      return "This wallet is no longer available.";
    case "WALLET_CHECKPOINT_REQUIRED":
    case "WALLET_CHECKPOINT_MISMATCH":
      return "The room needs its saved state to load this wallet.";
    case "WALLET_UNAVAILABLE":
      return "The room could not load your wallet.";
    case "WALLET_CHANGED":
      return "Your wallet changed while this action was pending. Check the updated balance and try again.";
    case "WALLET_LOADING":
      return "Wait for your wallet to finish loading before trying again.";
    case "WALLET_SETTLEMENT_REQUIRED":
      return "Settle the table's chips and host funds before making this change.";
    case "WALLET_BATCH_TOO_LARGE":
      return "Too many Coin changes were requested at once. Try again.";
    case "REFILL_NOT_ELIGIBLE":
      return "Daily free 1,000 Coins can only be claimed once per day.";
    case "CANNOT_TIP_SELF":
      return "You cannot tip yourself.";
    case "ACTION_PRECONDITION_FAILED":
      return "Table state changed before your action was processed. Please try again on the updated table.";
    case "ACTION_UNRESOLVED":
      return "The room could not resolve this action. Please check the updated table and try again.";
    case "INVALID_TIP_TARGET":
      return "Selected player is no longer seated at this table.";
    default:
      return code
        ? `Action rejected by room server (${code}).`
        : "Action was rejected by the room server.";
  }
}
