import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { deferredStartToken } from "./deferred-start";

it("loads only an operator-owned, private and valid bearer file", () => {
  const dir = mkdtempSync(join(tmpdir(), "deferred-start-broker-"));
  const file = join(dir, "deferred-start-broker.json");
  const token = "deferred_test_bearer_only_used_in_tests";
  try {
    expect(deferredStartToken(dir)).toBe("");
    writeFileSync(file, JSON.stringify({ token }), { mode: 0o600 });
    expect(deferredStartToken(dir)).toBe(token);
    chmodSync(file, 0o644);
    expect(deferredStartToken(dir)).toBe("");
    rmSync(file);
    const target = join(dir, "other-secret");
    writeFileSync(target, JSON.stringify({ token }), { mode: 0o600 });
    symlinkSync(target, file);
    expect(deferredStartToken(dir)).toBe("");
    rmSync(file);
    writeFileSync(file, JSON.stringify({ token: "short" }), { mode: 0o600 });
    expect(deferredStartToken(dir)).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
