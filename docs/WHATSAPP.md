# WhatsApp development pilot

The bridge runs on the paired Mac alongside the existing Orba MCP server. It
uses the owner's current Codex CLI login in an isolated conversation. Financial
data stays in the existing Supabase project; the bridge uses the same connector
permissions as Codex CLI.

## Initial setup

1. Sign in to the [Twilio Console](https://console.twilio.com/) using a trial account. Open Messaging, Try it out, Send a WhatsApp message. Activate the Sandbox and join it from your phone using its provided QR code or join message.
2. Check the local assistant with `npm run orba:whatsapp:check`. This uses fictional financial data and requires a signed-in Codex CLI supporting dynamic-tool isolation.
3. Install [cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) if necessary. Run `cloudflared tunnel --url http://127.0.0.1:3400` in one terminal. Copy its temporary HTTPS URL and append `/whatsapp`.
4. Create `.env.whatsapp.local` in the Orba project with the following entries. Keep the real values private. Set the file permissions with `chmod 600 .env.whatsapp.local`.

   ```dotenv
   TWILIO_ACCOUNT_SID=
   TWILIO_AUTH_TOKEN=
   TWILIO_WHATSAPP_FROM=
   ORBA_WHATSAPP_OWNER=
   ORBA_WHATSAPP_WEBHOOK_URL=
   ```

   The Account SID and Auth Token are on the Twilio project's account page. The
   sender is the Sandbox number, and the owner is your own WhatsApp number.
   Enter both phone numbers in international format including `+` and country
   code. The webhook URL must be the exact HTTPS URL from step 3 with the
   `/whatsapp` path. The file is Git-ignored.
5. In the [Sandbox settings](https://console.twilio.com/), set **When a message comes in** to the same webhook URL and choose POST. Save the setting.
6. From the Orba project, run `npm run orba:whatsapp` in another terminal. Wait for the ready message. Both the bridge and tunnel need to stay running on the Mac.
7. Send a question from the joined WhatsApp number, such as `How much did I spend last month?`.

## Financial actions

Send messages naturally in English or Spanish. For example, `Record $12.50 for
lunch today from Debit` or `How much is left to pay on my phone installment?`.
Orba may ask a follow-up question when an account, category or payment method
is unclear. Once the details are resolved, it sends the authoritative review
and a unique code.

Type or speak the exact `CONFIRM` or `CANCEL` command and six-digit code shown in
the review, in a separate message.
The code is valid for the connector's existing preview window, at most ten
minutes. Send a correction in natural language to prepare a replacement.
If the outcome of a confirmation is uncertain, retry the same code; the bridge
checks the original receipt instead of preparing a duplicate. The original
request and standalone acknowledgements such as `yes` do not post a change.

Using the paired connector in Codex CLI or another chat can replace a pending
WhatsApp draft. Any new review has its own code. Financial exports are saved
privately on the paired Mac by the existing MCP export tool.

After a restart, pending confirmations and queued messages recover from the
private local SQLite database. The assistant's conversational context is
ephemeral and starts fresh. The bridge removes completed message content from
the queue and retains the provider message IDs for duplicate detection.

## Voice notes

Send a normal WhatsApp microphone recording in English or Spanish. The bridge
downloads the authenticated Ogg Opus media, converts and transcribes it locally,
and displays the text it heard with its reply. Use short recordings under three
minutes. For example, say "Record twelve dollars and fifty cents for lunch from
Debit". If the reviewed account, amount or date is wrong, send a correction.
You can speak the displayed six-digit confirmation code after the review, as
in "Confirm one two three four five six". A generic spoken yes still requires
the exact code. Outgoing replies are text.

The transcriber requires `whisper-cli` and `opusdec` (`brew install whisper.cpp
opus-tools`) and the multilingual `ggml-base.bin` model in
`~/Library/Application Support/Orba/WhatsApp/models/`. The [whisper.cpp model
documentation](https://github.com/ggml-org/whisper.cpp/blob/master/models/README.md)
links to the download and lists its checksum. Run `npm run orba:whatsapp:voice-check`
to verify English, Spanish and spoken codes with generated test audio. Text chat
works if the local model or transcription tools are unavailable.

Voice recordings are temporarily decoded on the Mac and removed after
transcription. The text continues through the same isolated model conversation
and approval workflow. Twilio retains received media according to its media
storage policies. [Twilio media storage documentation](https://www.twilio.com/docs/messaging/api/media-resource)

## Test service limitations

Twilio's Sandbox and Cloudflare Quick Tunnels are development services. A new
tunnel creates a new hostname, requiring the URL in `.env.whatsapp.local` and
the Twilio setting to be updated. Sandbox enrollment may expire, and Twilio's
trial and normal messaging limits apply. Stop the bridge and tunnel when the
test is over. A permanent sender and endpoint require separate eligibility and
configuration.

WhatsApp messages and assistant replies pass through Twilio and Codex's model
service. The local bridge requests outgoing content redaction in Twilio, uses
an owner-only number allowlist, and never exposes the Orba pairing key or
Supabase credentials to the model or messaging provider. The existing owner
can revoke the pairing in Orba at any time.

[Twilio Sandbox documentation](https://www.twilio.com/docs/whatsapp/sandbox) · [Codex App Server](https://developers.openai.com/codex/app-server)
