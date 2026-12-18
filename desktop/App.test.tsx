import { expect, open, test, type LayoutTreeNode } from "nsh/test";

test("renders Agy Desk with Antigravity and disabled Codex controls", async () => {
  const app = await open("./App.tsx");
  const texts = app.texts();
  expect(texts).toContain("Agy Desk");
  expect(texts).toContain("Antigravity (agy)");
  expect(texts).toContain("Codex (codex)");
  expect(texts).toContain("连接 Codex（暂未启用）");
});

test("loads the pairing image through the authenticated JSON endpoint", async () => {
  const snapshot = {
    instanceId: "test", revision: 1, agents: [], tunnelTools: { devtunnel: "E:\\agy-desk\\bin\\devtunnel.exe" },
    agy: { status: "disconnected", cwd: "", pendingPermissions: [] },
    tunnel: {
      pairingUrl: "https://example.invalid/?token=pairing",
      tokenVersion: 1,
      devtunnelAuth: { status: "logged_out", loggedIn: false, account: null, provider: null, error: null },
    },
    clients: { remote: 0 },
  };
  const app = await open("./App.tsx", {
    network: {
      "GET http://127.0.0.1:*/api/state": { body: { ok: true, snapshot } },
      "GET http://127.0.0.1:*/api/qr": {
        body: {
          ok: true,
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        },
      },
    },
  });
  const requests = app.requests();
  const qr = requests.find(r => r.url.endsWith("/api/qr"));
  expect(Boolean(qr)).toBe(true);
  expect(requests.some(r => r.url.includes("token="))).toBe(false);
  expect(Object.keys(qr?.headers ?? {}).some(k => k.toLowerCase() === "x-agy-desktop-token")).toBe(true);
  function hasImage(nodes: LayoutTreeNode[]): boolean {
    return nodes.some(node => node.type === "image" || hasImage(node.children));
  }
  expect(hasImage(app.layoutTree())).toBe(true);
  expect(app.texts()).toContain("GitHub 登录开启");
  expect(app.texts()).toContain("微软登录开启");
});
