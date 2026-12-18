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

test("aligns left and right columns evenly when logged in", async () => {
  const snapshot = {
    instanceId: "test", revision: 1,
    agents: [
      { id: "agy", name: "Antigravity", cli: "agy", protocol: "ACP v1", found: true, path: "C:\\Users\\Administrator\\AppData\\Local\\agy\\bin\\agy.exe", enabled: true, disabledReason: null },
      { id: "codex", name: "Codex", cli: "codex", protocol: "App Server", found: true, path: "C:\\Users\\Administrator\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe", enabled: false, disabledReason: "暂未启用" },
    ],
    tunnelTools: { devtunnel: "E:\\agy-desk\\bin\\devtunnel.exe" },
    agy: { status: "connected", cwd: "D:\\code\\test\\fulate", pendingPermissions: [] },
    tunnel: {
      mode: "devtunnel", status: "running",
      publicUrl: "https://example-3188.invalid",
      pairingUrl: "https://example-3188.invalid/?token=synthetic-pairing-token-0000",
      tokenVersion: 1,
      devtunnelAuth: { status: "logged_in", loggedIn: true, account: "user", provider: "GitHub", error: null },
    },
    clients: { total: 1, remote: 1 },
  };
  const app = await open("./App.tsx", {
    width: 820, height: 660,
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
  const tree = app.layoutTree();
  const root = tree[0];
  const header = root.children[0];
  const scroll = root.children[1];
  const grid = scroll.children[0];
  const leftCol = grid.children[0];
  const rightCol = grid.children[1];
  const lr = leftCol.frame;
  const rr = rightCol.frame;
  expect(Math.abs((lr.y + lr.height) - (rr.y + rr.height))).toBeLessThanOrEqual(1);
  expect(header.frame.height + grid.frame.height).toBeLessThanOrEqual(610);
});
