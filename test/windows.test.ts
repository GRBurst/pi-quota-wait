import { test } from "node:test";
import assert from "node:assert/strict";
import { episodeKey } from "../extensions/quota-wait/core/windows.ts";

test("episodeKey names provider, window and scope", () => {
  assert.equal(episodeKey({ provider: "anthropic", window: "5h" }), "anthropic|5h|");
  assert.equal(episodeKey({ provider: "anthropic", window: "7d", scope: "opus" }), "anthropic|7d|opus");
  assert.notEqual(episodeKey({ provider: "anthropic", window: "7d" }), episodeKey({ provider: "anthropic", window: "7d", scope: "opus" }));
});
