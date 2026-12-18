# 024 Transaction corrections

- Select an owned existing income, expense or transfer through financial reads.
- Allow partial edits to date, description, notes, account, amount, category,
  and supported transfer route and bank rate. Preserve transaction type and the
  original currency on each ledger line and existing recurring linkage.
- Preview the old and proposed details and signed account balance effects.
  Deletion also requires a preview and explicit approval. A linked recurring
  payment must include the intended plan effect in the review.
- Undo the latest linked payment by restoring its previous due date and progress.
  For older web-recorded payments, review the original due date supplied by the owner.
- Check grant, ownership, original entry and current affected accounts again on
  confirmation. Apply the ledger correction atomically and replay its receipt
  on an identical retry. Reject insufficient funds and stale reviews.
