/** Only remove subscriptions included in the confirmation, even if polling adds more. */
export async function removeSubscriptions(ids: readonly string[], remove: (input: { id: string }) => Promise<unknown>) {
  for (const id of ids) await remove({ id });
}
