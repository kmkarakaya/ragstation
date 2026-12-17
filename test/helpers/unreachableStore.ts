import net from "node:net";
import { config, type ResolvedConfig } from "../../src/config.js";
import { createChromaVectorStoreAdapter } from "../../src/vectorStores/chroma.js";
import type { VectorStoreAdapter } from "../../src/vectorStores/types.js";

/**
 * A port of this machine nothing listens on: bound and given up again at once, so a connection to it is refused at
 * once, exactly as a connection to a database that is not running is. The port belongs to no machine and no test
 * run before it, and nothing is left listening, so a test that uses it neither needs a running Chroma nor hangs.
 */
export async function deadPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("no TCP port was assigned")));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

/**
 * The **real** Chroma adapter with its database somewhere nothing answers: every call of it fails the way an
 * unreachable Chroma fails (the client's own connection error, at once). A test that pins what an unreachable
 * store does to the API uses this instead of a fake, so the pin is about the adapter that ships.
 */
export async function unreachableChromaAdapter(overrides: Partial<ResolvedConfig> = {}): Promise<VectorStoreAdapter> {
  const chromaUrl = `http://127.0.0.1:${await deadPort()}`;
  return createChromaVectorStoreAdapter({ ...config, chromaUrl, ...overrides });
}
