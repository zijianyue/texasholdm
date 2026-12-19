import { PlatformClient } from "../serverSdk/core";
import type { RoyalBlackjackRoomState } from "./types";

export const randseedPlatformClient = new PlatformClient({
  fetch: (input, init) => {
    const signal = init?.signal ?? AbortSignal.timeout(300);
    return globalThis.fetch(input, { ...init, signal });
  },
});

let platformPlayersBackoffUntilMs = 0;

export async function syncPlatformPlayerProfilesIntoState(
  state: RoyalBlackjackRoomState
): Promise<boolean> {
  if (typeof process === "undefined" || !process.env?.PLATFORM_PLAYERS_URL) {
    return false;
  }
  if (Date.now() < platformPlayersBackoffUntilMs) {
    return false;
  }
  try {
    const roster = await randseedPlatformClient.getPlayers();
    if (!state.playerNames) state.playerNames = {};
    if (!state.playerAvatars) state.playerAvatars = {};
    const ownerSet = new Set<string>(
      Array.isArray(state.ownerPlayerIds) ? state.ownerPlayerIds : []
    );
    let mutated = false;

    for (const p of roster) {
      if (!p || typeof p.playerId !== "string" || !p.playerId.trim()) continue;
      const pid = p.playerId.trim();

      if (typeof p.displayName === "string" && p.displayName.trim().length > 0) {
        const strippedName = p.displayName.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
        const cleanName = Array.from(strippedName).slice(0, 60).join("").trim();
        if (cleanName && state.playerNames[pid] !== cleanName) {
          state.playerNames[pid] = cleanName;
          mutated = true;
        }
        if (cleanName && state.customTables) {
          for (const ct of Object.values(state.customTables)) {
            if (ct && ct.houseId === pid && ct.houseName !== cleanName) {
              ct.houseName = cleanName;
              mutated = true;
            }
          }
        }
      }

      if (typeof p.avatarUrl === "string" && p.avatarUrl.trim().length > 0) {
        const trimmedAvatar = p.avatarUrl.trim();
        const isSafeAvatar =
          trimmedAvatar.length <= 4096 &&
          !/[\u0000-\u001f\u007f-\u009f]/.test(trimmedAvatar) &&
          (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedAvatar) ||
            (() => {
              try {
                const parsed = new URL(trimmedAvatar);
                return (
                  parsed.protocol === "https:" &&
                  !parsed.username &&
                  !parsed.password &&
                  !parsed.hash
                );
              } catch {
                return false;
              }
            })());
        if (isSafeAvatar && state.playerAvatars[pid] !== trimmedAvatar) {
          state.playerAvatars[pid] = trimmedAvatar;
          mutated = true;
        }
        if (isSafeAvatar && state.customTables) {
          for (const ct of Object.values(state.customTables)) {
            if (ct && ct.houseId === pid && ct.houseAvatar !== trimmedAvatar) {
              ct.houseAvatar = trimmedAvatar;
              mutated = true;
            }
          }
        }
      }

      if (p.isGameCreator === true && !ownerSet.has(pid)) {
        ownerSet.add(pid);
        mutated = true;
      }
    }

    state.ownerPlayerIds = Array.from(ownerSet);
    return mutated;
  } catch {
    platformPlayersBackoffUntilMs = Date.now() + 5000;
    return false;
  }
}
