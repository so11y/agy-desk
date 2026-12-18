import { expect, open, test } from "nsh/test";

test("renders Agy Desk with Antigravity and disabled Codex controls", async () => {
  const app = await open("./App.tsx");
  const texts = app.texts();
  expect(texts).toContain("Agy Desk");
  expect(texts).toContain("Antigravity (agy)");
  expect(texts).toContain("Codex (codex)");
  expect(texts).toContain("连接 Codex（暂未启用）");
});
