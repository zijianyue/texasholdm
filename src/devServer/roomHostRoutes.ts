import type express from "express";
import { getOrCreateUser } from "../backend/db";
import { royalBlackjackGameServer } from "../backend/royalBlackjackRoomServer";
import {
  buildRoomScope,
  resolveAuthenticatedPlatformPlayer,
  resolveServerGameId,
} from "./authAndScope";
import { persistedMatchArchive } from "./persistence";
import {
  broadcastRoomSnapshot,
  buildRoomSnapshotFrame,
  getElapsedSeconds,
  getOrCreateHostedRoom,
  hostedRoomInstances,
  processRoomTickOutcome,
  rolloverToNextMatchIfNeeded,
} from "./roomHostGateway";
import { registerRoomSdkEndpoints } from "./roomSdkEndpoints";

export function registerRoomHostRoutes(app: express.Express) {
  registerRoomSdkEndpoints(app);

  app.post("/api/warm", (req, res) => {
    const gameId = resolveServerGameId(req);
    if (!gameId) {
      res.status(400).json({
        success: false,
        code: "MISSING_GAME_ID",
        error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
      });
      return;
    }
    res.json({
      success: true,
      data: {
        scope: buildRoomScope(gameId),
        status: "ready",
        readiness: "container",
      },
    });
  });

  app.post("/api/match", async (req, res) => {
    try {
      const gameId = resolveServerGameId(req);
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const roomId =
        typeof req.body?.roomId === "string" && req.body.roomId ? req.body.roomId : "room_main";
      const resolved = resolveAuthenticatedPlatformPlayer(req, hostedRoomInstances, roomId);
      const playerId = resolved.playerId;
      const isHttps =
        req.secure ||
        (typeof req.headers["x-forwarded-proto"] === "string" &&
          req.headers["x-forwarded-proto"].includes("https"));
      res.setHeader(
        "Set-Cookie",
        `rs_player_id=${encodeURIComponent(playerId)}; Path=/; ${
          isHttps ? "SameSite=None; Secure" : "SameSite=Lax"
        }`
      );
      getOrCreateUser(
        playerId,
        resolved.name || "Player",
        Boolean(resolved.isCreator),
        resolved.avatar
      );
      const inst = await getOrCreateHostedRoom(
        roomId,
        playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      inst.nextGenerationSeq = (inst.nextGenerationSeq || 0) + 1;
      const nextGeneration = inst.nextGenerationSeq;
      inst.observationGenerations.set(playerId, nextGeneration);
      inst.generationToPlayer.set(nextGeneration, resolved);
      inst.lastMatchedPlayer = resolved;
      const wantsObservationAck = req.headers["x-randseed-room-protocol"] === "observation-ack-v1";
      res.json({
        success: true,
        data: {
          roomId,
          playerId,
          ready: true,
          status: "ready" as const,
          scope: inst.scope,
          ...(wantsObservationAck ? { observationGeneration: nextGeneration } : {}),
        },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "MATCH_FAILED", error: err?.message });
    }
  });

  app.post("/api/match/observed", (req, res) => {
    const roomId = typeof req.body?.roomId === "string" ? req.body.roomId : "";
    const observationGeneration =
      req.body?.observationGeneration ?? req.body?.startupGeneration;
    if (!roomId || !hostedRoomInstances.has(roomId)) {
      res.status(404).json({ success: false, code: "ROOM_NOT_FOUND", error: "Room not found." });
      return;
    }
    if (
      typeof observationGeneration !== "number" ||
      !Number.isSafeInteger(observationGeneration) ||
      observationGeneration < 1
    ) {
      res.status(400).json({
        success: false,
        code: "INVALID_OBSERVATION",
        error: "Invalid observationGeneration.",
      });
      return;
    }
    res.json({ success: true, data: { acknowledged: true } });
  });

  app.get("/api/room/:roomId/state", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) || hostedRoomInstances.get(req.params.roomId)?.scope.gameId || "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolveAuthenticatedPlatformPlayer(req, hostedRoomInstances);
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        resolved.playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      res.json({
        success: true,
        data: buildRoomSnapshotFrame(inst, undefined, resolved.playerId),
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "STATE_FAILED", error: err?.message });
    }
  });

  app.post("/api/room/:roomId/input", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) || hostedRoomInstances.get(req.params.roomId)?.scope.gameId || "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolveAuthenticatedPlatformPlayer(req, hostedRoomInstances);
      const playerId = resolved.playerId;
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      const nowSeenMs = Date.now();
      for (const c of inst.sockets) {
        if (c.playerId === playerId) c.lastSeenMs = nowSeenMs;
      }
      if (
        typeof req.body?.matchId === "string" &&
        req.body.matchId &&
        req.body.matchId !== inst.matchId
      ) {
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: "Match ID does not match the active room match.",
        });
        return;
      }
      const rawExpected = req.body?.expectedTick;
      const expectedTick =
        typeof rawExpected === "number" && Number.isSafeInteger(rawExpected) && rawExpected >= 0
          ? rawExpected
          : inst.tick;
      if (typeof rawExpected === "number" && expectedTick < inst.tick) {
        res.setHeader("X-RandSeed-Input-Conflict", "stale_tick");
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: "Expected tick is behind the current room tick.",
        });
        return;
      }
      const actionId = typeof req.body?.actionId === "string" ? req.body.actionId : undefined;
      inst.tick = Math.max(inst.tick + 1, expectedTick + 1);
      const activeRoster: string[] = Array.isArray(inst.state?.players) ? inst.state.players : [];
      const tickRes = await royalBlackjackGameServer.tick(
        {
          tick: inst.tick,
          elapsedSeconds: getElapsedSeconds(inst),
          inputs: [{ playerId, data: req.body?.data, timestamp: Date.now(), ...(actionId ? { actionId } : {}) }],
        },
        inst.state,
        activeRoster
      );
      await processRoomTickOutcome(inst, tickRes);

      const receipts =
        actionId && tickRes.actionResults
          ? tickRes.actionResults.map((r) => ({
              actionId: r.actionId,
              playerId,
              expectedTick,
              committedTick: inst.tick,
              status: r.status,
              ...(r.code ? { code: r.code } : {}),
            }))
          : undefined;
      broadcastRoomSnapshot(inst, receipts);

      if (
        inst.gameResult?.over &&
        inst.gameResult?.nextMatchPolicy?.mode === "auto_next_match" &&
        Number(inst.gameResult?.nextMatchPolicy?.timeoutMs ?? 0) <= 0
      ) {
        const rolled = await rolloverToNextMatchIfNeeded(inst);
        if (rolled) broadcastRoomSnapshot(inst);
      }

      res.json({ success: true, data: { applied: true } });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "INPUT_FAILED", error: err?.message });
    }
  });

  app.post("/api/room/:roomId/ready", async (req, res) => {
    try {
      const gameId =
        resolveServerGameId(req) || hostedRoomInstances.get(req.params.roomId)?.scope.gameId || "";
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "MISSING_GAME_ID",
          error: "Server RANDSEED_GAME_ID or GAME_ID is not configured.",
        });
        return;
      }
      const resolved = resolveAuthenticatedPlatformPlayer(req, hostedRoomInstances);
      const inst = await getOrCreateHostedRoom(
        req.params.roomId,
        resolved.playerId,
        gameId,
        resolved.name,
        resolved.avatar
      );
      if (
        typeof req.body?.matchId === "string" &&
        req.body.matchId &&
        req.body.matchId !== inst.matchId
      ) {
        res.status(409).json({
          success: false,
          code: "ROOM_CONFLICT",
          error: "Match ID does not match the active room match.",
        });
        return;
      }

      const rolled = await rolloverToNextMatchIfNeeded(inst);
      if (!rolled) {
        inst.tick += 1;
        const activeRoster: string[] = Array.isArray(inst.state?.players) ? inst.state.players : [];
        const tickRes = await royalBlackjackGameServer.tick(
          {
            tick: inst.tick,
            elapsedSeconds: getElapsedSeconds(inst),
            inputs: [{ playerId: resolved.playerId, data: { action: "ready_next" } }],
          },
          inst.state,
          activeRoster
        );
        await processRoomTickOutcome(inst, tickRes);
      }
      broadcastRoomSnapshot(inst);

      res.json({
        success: true,
        data: { ready: true, readyCount: 1, totalCount: 1, allReady: true },
      });
    } catch (err: any) {
      res.status(400).json({ success: false, code: "READY_FAILED", error: err?.message });
    }
  });

  app.get("/api/:gameId/history/:playerId", (req, res) => {
    try {
      const gameId = String(req.params.gameId || "").trim();
      if (!gameId) {
        res.status(400).json({
          success: false,
          code: "INVALID_GAME_ID",
          error: "gameId is required.",
        });
        return;
      }

      const rawPlayerId = String(req.params.playerId || "me").trim();
      const targetPlayerId =
        rawPlayerId === "me"
          ? resolveAuthenticatedPlatformPlayer(req, hostedRoomInstances).playerId
          : rawPlayerId;

      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const offset = Math.max(0, Number(req.query.offset) || 0);

      const playerEntries = persistedMatchArchive
        .filter(
          (entry) =>
            entry.gameId === gameId &&
            (entry.playerIds.includes(targetPlayerId) ||
              Object.prototype.hasOwnProperty.call(entry.scores || {}, targetPlayerId) ||
              Object.prototype.hasOwnProperty.call(entry.statsByPlayer || {}, targetPlayerId))
        )
        .sort((a, b) => b.endTime - a.endTime || b.startTime - a.startTime);

      const total = playerEntries.length;
      const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
      const page = Math.floor(offset / limit) + 1;
      const slice = playerEntries.slice(offset, offset + limit);

      const data = slice.map((entry) => {
        const sortedScoreIds = Object.entries(entry.scores || {})
          .filter(([pid]) => !pid.startsWith("bot_"))
          .sort((a, b) => b[1] - a[1])
          .map(([pid]) => pid);
        const rankIdx = sortedScoreIds.indexOf(targetPlayerId);
        const rank =
          rankIdx >= 0
            ? rankIdx + 1
            : entry.winnerPlayerId === targetPlayerId
            ? 1
            : null;
        const score =
          typeof entry.scores?.[targetPlayerId] === "number" &&
          Number.isFinite(entry.scores[targetPlayerId])
            ? entry.scores[targetPlayerId]
            : null;

        return {
          matchId: entry.matchId,
          gameId: entry.gameId,
          startTime: entry.startTime,
          endTime: entry.endTime,
          durationSeconds: entry.durationSeconds,
          playerCount: entry.playerIds.length,
          winnerPlayerId: entry.winnerPlayerId,
          summary: entry.summary,
          hasReplay: false,
          rank,
          score,
          stats: entry.statsByPlayer?.[targetPlayerId] || {},
        };
      });

      res.json({
        success: true,
        data,
        pagination: { page, pageSize: limit, total, totalPages },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        code: "ARCHIVE_REQUEST_FAILED",
        error: err?.message || "Failed to load player match history.",
      });
    }
  });
}
