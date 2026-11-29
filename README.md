# RetroWA relay

Node.js bridge between WhatsApp (via the open-source Baileys library, `@whiskeysockets/baileys` 7.0.0-rc14)
and the plain-HTTP, tab-separated protocol in `PROTOCOL.md` that the Nokia N79 / N82 client [RetroWA](https://github.com/manojanasuri16/RetroWA) speaks.

## Warning

This is an **unofficial** client built on a reverse-engineered protocol. It is not
endorsed by WhatsApp/Meta, and using it can get the linked phone number restricted or
**banned**. Use a number you can afford to lose, do not use it for spam or bulk
messaging, and keep it to your own account. Run the relay on a trusted network only:
the phone link is plain HTTP, so the token travels unencrypted (use a VPN/LAN, not the open internet).

## Run

    git clone https://github.com/manojanasuri16/retrowa-relay && cd retrowa-relay
    npm install
    TOKEN=choose-a-secret npm start

Config via environment or `config.json` (git-ignored), e.g. `{"PORT":1760,"TOKEN":"secret","DATA_DIR":"./data"}`.
Defaults: `PORT=1760`, `DATA_DIR=./data`, `HOST=0.0.0.0`. `TOKEN` is required; the relay refuses to start without it.
Set `LOG_LEVEL=info` for Baileys logs.

Link an account: open `http://HOST:1760/qr.png?k=TOKEN` and scan it in WhatsApp > Linked devices,
or `GET /pair?phone=<digits>&k=TOKEN` and enter the 8-character code instead.

State lives in `DATA_DIR`: `auth/` (Baileys session, secret, keep private) and `store.json`
(bounded chat/message cache, max 200 chats and 100 messages each, so `/chats` and `/msgs` work after a restart;
older history is not refetched). Media is downloaded on demand from WhatsApp, for recent media messages only (last ~20 per chat).

## RW/2 endpoints

Implemented as specified in `PROTOCOL.md` (RW/2 section): `/send&quote=`, `POST /upload`, `/react`, `/edit`, `/delete`,
`/forward`, `/star`, `/location`, `/audio`, `/sticker`, `/video`, `/thumb` (images, stickers, video poster frames), `/media` (adds `X-Name`),
`/msginfo`, `/chats?filter=`, `/contacts`, `/search`, `/msgsearch`, `/newchat`, `/chatinfo`, `/avatar` (cached in `DATA_DIR/avatars`, 24 h),
`/chatctl`, `/group`, `/me`, `/setme`, `/presence`, `/statuses`, `/status_items`, plus poll events `reaction`, `edit`, `delete`, `read`, `group`.
`/msgs` and `/chats` always send the extra trailing fields. Status posts (status@broadcast) are stored apart from chats (max 15 per contact,
60 contacts, 24 h). Failed actions answer `err<TAB>reason`; operations Baileys cannot do answer `err<TAB>unsupported`.

### External tools required

- `ffmpeg` and `ffprobe` (with libopus, libx264, aac, libopencore_amrnb, h263 encoders) for uploads, `/audio`, `/video`, video `/thumb`.
- ImageMagick `convert` (with webp support) for `/sticker` and webp `/thumb`; falls back to ffmpeg if `convert` fails.
- Conversions run at most 2 at a time. `/video` is 3GP H.263/AMR-NB at 176x144 (H.263 cannot encode 320x240), 12 fps, refused above 8 MB.
  `/audio` is capped at 3 minutes. Uploads are capped at 16 MB and need `Content-Length`.

## Test

    npm test

Runs the HTTP layer against an in-process fake backend on a random port (no account or network needed; needs ffmpeg and `convert` for the conversion tests).

## Keep it running

systemd (`/etc/systemd/system/retrowa.service`):

    [Service]
    WorkingDirectory=/path/to/retrowa/relay
    Environment=TOKEN=choose-a-secret
    ExecStart=/usr/bin/node src/index.js
    Restart=always
    User=youruser
    [Install]
    WantedBy=multi-user.target

or pm2: `TOKEN=secret pm2 start src/index.js --name retrowa && pm2 save`.

## Files

- `src/server.js` HTTP layer (protocol), `src/convert.js` ffmpeg/ImageMagick helpers, `src/baileys-backend.js` Baileys glue, `src/store.js` JSON store, `src/config.js`, `src/index.js`.
- `test/test.js` protocol format tests.
