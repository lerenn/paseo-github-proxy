import { expect, it } from "vitest";
import { removeSubscriptions } from "./subscriptions";

it("removes the confirmed subscriptions across agents and leaves later arrivals alone", async () => {
  const active = new Set(["agent-one", "agent-two"]);
  const confirmed = [...active];
  active.add("later");
  await removeSubscriptions(confirmed, async ({ id }) => active.delete(id));
  expect([...active]).toEqual(["later"]);
});

it("reports a failed removal so the list can be refreshed", async () => {
  await expect(removeSubscriptions(["one", "two"], async ({ id }) => {
    if (id === "two") throw new Error("offline");
  })).rejects.toThrow("offline");
});
