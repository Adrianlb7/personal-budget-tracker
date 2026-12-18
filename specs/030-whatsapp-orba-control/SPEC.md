# 030 WhatsApp Orba control

Support the existing paired MCP financial reads, recording, management and
private export through natural-language WhatsApp messages. Preserve the
original currency, reviewed data, ownership checks and connector limitations.

Each mutation requires an authoritative preview from Orba and a separate
owner message containing the unique confirmation code supplied by the bridge.
The bridge forwards the exact stored draft and review itself. Corrections
require a fresh preview and code. Cancelling discards the pending draft.
Retrying an uncertain confirmation must use the identical draft and review.
The model must never receive a tool capable of committing a financial change.

Transcribe incoming Ogg Opus WhatsApp voice notes locally on the Mac with the
multilingual Whisper model. Fetch only the authenticated Twilio media resource
bound to the accepted message, use a private temporary directory and remove
local audio after transcription. Display the interpreted text with the reply.
Support a separate spoken confirmation or cancellation containing the exact
six-digit code. Requests and follow-ups can be spoken; the existing review and
verified receipt are required for any financial mutation.
