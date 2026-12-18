# 029 Implementation plan

- Keep the Twilio configuration private on the Mac. Use the SDK's webhook
  signature validation and a configured HTTPS callback URL.
- Acknowledge authenticated messages promptly, process them in sequence and
  send responses through the messaging API. Persist message IDs, replies and
  pending confirmations in a private local SQLite database.
- Use the installed Codex App Server's `isolatedDynamicTools` capability.
  Require its affirmative startup response and provide only the existing
  Orba MCP read and preview tools. Keep confirmation and cancellation in
  the bridge itself.
- Test authentication, conversations, duplicate delivery and restart recovery
  with disposable state and mocked services, then join the Sandbox and perform
  a live read and a preview/cancel with the owner.
