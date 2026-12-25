import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { initDb } from "../../src/db/index.js";
import { startGateway } from "../../src/gateway/server.js";

const services = { cronService: {}, skillService: { list: () => [] } } as never as {
  cronService: never;
  skillService: never;
};

it("listens on this machine only by default, and refuses a foreign web page", async () => {
  initDb();
  const gateway = startGateway({ port: 0, token: "", ...services });
  try {
    await once(gateway.server, "listening");
    const { address, port } = gateway.server.address() as AddressInfo;
    expect(address).toBe("127.0.0.1");
    const status = async (headers: Record<string, string>) =>
      (await fetch(`http://127.0.0.1:${port}/api/skills`, { headers })).status;
    expect(await status({})).toBe(200);
    expect(await status({ origin: "https://example.com" })).toBe(401);
  } finally {
    gateway.close();
  }
});

it("survives a WebSocket request with a malformed address or host", async () => {
  initDb();
  const gateway = startGateway({ port: 0, token: "", ...services });
  try {
    await once(gateway.server, "listening");
    const { port } = gateway.server.address() as AddressInfo;
    const upgrade = async (path: string, host: string) => {
      const socket = connect(port, "127.0.0.1");
      let reply = "";
      socket.on("data", (chunk) => (reply += chunk));
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await once(socket, "close");
      return reply;
    };
    expect(await upgrade("/ws/logs", "a b")).toContain("401");
    expect(await upgrade("//", "localhost")).toBe("");
    expect(await upgrade("/ws/browser/%", "localhost")).not.toContain("101");
    expect((await fetch(`http://127.0.0.1:${port}/api/skills`)).status).toBe(200);
  } finally {
    gateway.close();
  }
});
