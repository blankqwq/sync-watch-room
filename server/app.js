import { createServer } from "node:http";
import { createHttpHandler } from "./http.js";
import { createCatalog } from "./catalog.js";
import { createTurnSettings } from "./turn-settings.js";
import { createLogger } from "./logger.js";
import { fetchMacCms } from "./maccms.js";
import { createOssSettings } from "./oss-settings.js";
import { createSources } from "./sources.js";
import { attachRealtimeServer } from "./realtime.js";
import { createDatabase } from "./database.js";
import { createAccounts } from "./accounts.js";
import { createDiscovery } from "./discovery.js";
import { createSettings } from "./settings.js";

export function createApplication(config, logger = createLogger(config.nodeEnv)) {
  let ready = false;
  let closed = false;
  let realtime = null;
  const database = createDatabase(config.databaseUrl, config.databaseSchema);
  const turnSettings = createTurnSettings(config, database);
  const accounts = createAccounts(database, config.secureCookies);
  const catalog = createCatalog(config.dataDir, database);
  const sources = createSources(config.dataDir, config.macCmsSources, database);
  const settings = createSettings(config.dataDir, database);
  const ossSettings = createOssSettings(config, database);
  const getServiceStatus = () => {
    const { turnProvider, turnConfigured } = turnSettings.current();
    return { ready, turnProvider, turnConfigured, ...realtime.getStats() };
  };
  const roomAdmin = {
    listRooms: () => realtime.listRooms(),
    closeRoom: (id) => realtime.closeRoom(id),
    preparePlaylist: (playlist) => realtime.preparePlaylist(playlist),
    endSession: (key) => realtime.endSession(key),
    mediaInUse: (url) => realtime.mediaInUse(url),
  };
  const discovery = createDiscovery(sources, roomAdmin.preparePlaylist);
  const server = createServer(createHttpHandler(config, getServiceStatus, { catalog, accounts, discovery, settings, turnSettings, ossSettings, realtime: roomAdmin, sources, fetchMacCms }));
  realtime = attachRealtimeServer(server, config, logger, turnSettings, catalog, accounts, discovery);

  server.on("clientError", (error, socket) => {
    logger.warn("Invalid HTTP client request", { error: error.message });
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  async function listen() {
    await database.initialize();
    const { turnProvider, turnConfigured } = turnSettings.current();
    await realtime.restoreRooms();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    ready = true;
    const address = server.address();
    logger.info("Server started", {
      host: config.host,
      port: typeof address === "object" ? address.port : config.port,
      staticFiles: config.serveStatic,
      turnProvider,
      turnConfigured,
      wsPath: config.wsPath,
    });
    return address;
  }

  async function close() {
    if (closed) return;
    closed = true;
    ready = false;
    await realtime.close();
    await accounts.flush();
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await database.close();
  }

  return { server, listen, close };
}
