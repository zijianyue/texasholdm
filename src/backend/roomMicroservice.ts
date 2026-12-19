import { createGameServer } from "@randseed/server-sdk";
import { createHostedRoomServer } from "./room/durableLedger";

/**
 * 标准 RandSeed Wire Protocol (room-host-v1 / session-v1) 容器微服务入口（Node.js / TypeScript）。
 *
 * 在 Cloudflare Sandbox 或容器集群部署时，直接由 RandSeed Server SDK 的 createGameServer
 * 启动原生 node:http 服务（含 WebSocket 流升级 attachStreamUpgradeHandler），暴露：
 * - GET  /manifest (with X-RandSeed-Stream-Protocol: session-v1)
 * - GET  /health
 * - GET  /agent/capabilities
 * - GET  /agent/player-contract
 * - POST /agent/player-view
 * - POST /init
 * - POST /tick
 * - POST /onPlayerJoin
 * - POST /onPlayerLeave
 * - POST /isGameOver
 * - POST /onCommand
 */
const port = Number(process.env.PORT ?? 8080);
const gameId = process.env.RANDSEED_GAME_ID;
if (!gameId || !/^[A-Za-z0-9_-]{1,64}$/.test(gameId)) {
  throw new Error("The RandSeed runtime must provide a valid RANDSEED_GAME_ID.");
}

const server = createGameServer(createHostedRoomServer(), port);

server.once("listening", () => {
  console.log(
    `[RandSeed Wire Protocol] Royal Hold'em Room Server (gameId: ${gameId}) listening on port ${port}`
  );
});
