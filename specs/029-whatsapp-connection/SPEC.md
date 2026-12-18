# 029 WhatsApp connection

Use Twilio's official WhatsApp Sandbox for a development conversation with the
Orba owner. Keep the bridge on the paired Mac. It must accept text messages
from the configured owner's WhatsApp number, verify Twilio's signature and
send replies to that same number. A temporary HTTPS tunnel exposes just the
webhook. Other senders and duplicate deliveries must not trigger financial work.

The bridge uses the logged-in local Codex App Server in an isolated, ephemeral
conversation with only explicitly supplied Orba tools. It must preserve
conversational context, ask for missing information and display financial
previews before a separate confirmation. An inbound message must never be
treated as a shell command. See Phase 30 for confirmation and voice details.

The Sandbox is a testing service. Establish eligibility, cost and a stable
endpoint separately before using a permanent WhatsApp sender.
