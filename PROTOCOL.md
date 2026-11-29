# RetroWA relay protocol (RW/1)

Plain HTTP/1.0, no TLS (old Symbian cannot do modern TLS). Every request is GET.
Every response is `text/plain; charset=utf-8` unless stated. Lines end with `\n`.
Fields are TAB separated; inside a field `\` -> `\\`, TAB -> `\t`, newline -> `\n`.
Query values are percent-encoded UTF-8. Every request carries `k=<token>` (shared
secret set in the relay config and typed once on the phone); wrong/missing -> 403.
Phone-side parsing must be Python 2.2 cheap: no JSON anywhere.

## Endpoints

- `GET /status` -> one line: `state<TAB>detail`
  state is one of `init`, `qr`, `open`, `closed`, `loggedout`.
  `open` detail = own number (digits). Other states detail may be empty.
- `GET /qr.png` -> `image/png`, 240x240 black on white QR (only when state=qr), else 404.
- `GET /pair?phone=<digits>` -> `ok<TAB><8-char code>` (pairing-code login instead of QR) or `err<TAB>reason`.
- `GET /logout` -> `ok`; unlinks the device and clears the session.
- `GET /chats?n=30` -> up to n lines, most recent first:
  `jid<TAB>name<TAB>unread<TAB>ts<TAB>last_text<TAB>is_group(0/1)`
  ts = unix seconds. last_text is at most 60 chars.
- `GET /msgs?jid=<jid>&n=30&before=<id>` -> up to n lines, OLDEST first (so the phone can append):
  `id<TAB>from_me(0/1)<TAB>ts<TAB>status<TAB>sender<TAB>kind<TAB>text`
  status: `0` pending, `1` sent, `2` delivered, `3` read, `9` failed.
  kind: `t` text, `i` image, `a` audio, `v` video, `d` document, `s` sticker, `l` location, `c` contact, `x` other.
  For non-text kinds text is the caption or a placeholder like `[image]`.
  sender = display name (for groups; empty for 1:1). `before` optional (older page).
- `GET /send?jid=<jid>&text=<text>` -> `ok<TAB><id>` or `err<TAB>reason`. Text up to 2000 chars.
- `GET /read?jid=<jid>` -> `ok`; marks the chat read (sends read receipts) and zeroes unread.
- `GET /thumb?id=<id>&w=120` -> `image/jpeg`, image message preview scaled to fit w x w (max 160). 404 if none.
- `GET /media?id=<id>` -> raw bytes of the full media (image/audio/doc), with `Content-Length`. Used to save to card.
- `GET /poll?since=<seq>&wait=25` -> long poll. Blocks up to `wait` seconds (max 30) until there are
  events with seq > since. Lines: `seq<TAB>type<TAB>jid<TAB>id<TAB>extra`
  types: `msg` (new/updated message in jid, id=message id), `chat` (chat list changed), `status`
  (connection state changed), `typing` (extra = `1`/`0`), `call` (extra = caller name; incoming call alert),
  `presence` (extra = `online`/`offline`).
  First line of every poll response is `head<TAB><current_seq>`; event lines follow (maybe none).
  Client stores the head value and sends it as `since` next time.
- `GET /typing?jid=<jid>&on=1` -> `ok` (composing indicator).
- `GET /rejectcall?id=<call id>` -> `ok`.

## Notes
- Group jids end `@g.us`, users `@s.whatsapp.net`. Pass them through verbatim.
- Relay keeps the WhatsApp session (Baileys auth state) on disk; the phone holds only the relay URL + token.
- Relay must keep each response small (phone has ~8 MB heap): cap `n` at 50, text fields at 2000 chars.

# RW/2 additions (all additive; RW/1 behaviour unchanged)

Same rules as RW/1 (GET, TAB lines, `k=` token, escaping). Every action replies `ok` / `ok<TAB>value` or `err<TAB>reason`.
Message ids are the WhatsApp message id; the relay resolves id -> chat itself.

## Message fields
`/msgs` lines gain optional trailing fields after `text` (old clients ignore them; relay always sends them):
`...<TAB>text<TAB>quote_id<TAB>quote_text<TAB>reactions<TAB>flags<TAB>extra`
- quote_text: replied-to message text (60 chars) prefixed with sender name and `: `.
- reactions: emoji list with counts, e.g. `👍2 ❤1` (UTF-8; phone maps emoji itself).
- flags: letters: `s` starred, `e` edited, `d` deleted-for-everyone, `f` forwarded, `m` has media downloadable, `p` poll, `v` view-once.
- extra: kind specific: audio/video = duration seconds; location = `lat,lon,label`; contact = `name,number`; document = `filename,size`.

## Sending
- `POST /upload?jid=&kind=image|audio|video|document|ptt&name=<filename>&caption=&quote=<id>` with raw bytes as body and `Content-Length`.
  Relay converts as needed (ptt: AMR/WAV from the phone -> ogg/opus; image: JPEG pass-through; video: 3gp/mp4 -> mp4/h264). Reply `ok<TAB>id`.
- `/send` gains `&quote=<id>` (reply to message).
- `/react?id=&emoji=` (empty emoji removes). `/edit?id=&text=`. `/delete?id=&everyone=0|1`.
- `/forward?id=&jid=`. `/star?id=&on=1|0`. `/location?jid=&lat=&lon=&label=` (send a location).

## Receiving media (relay converts for old phones)
- `/audio?id=&fmt=wav|amr` -> converted voice note/audio (8 kHz mono PCM WAV by default, or AMR-NB). Cap at 3 min.
- `/sticker?id=&w=96` -> PNG (webp decoded by relay). `/thumb` as RW/1 (also works for video poster frames and stickers).
- `/video?id=` -> 3GP (H.263/AMR, 176x144 or 320x240) transcoded, streamed with Content-Length (cap 8 MB; err if bigger).
- `/media?id=` as RW/1 (original bytes; adds `Content-Disposition`-style filename in an `X-Name` header).
- `/msginfo?id=` -> lines `delivered<TAB>ts<TAB>name`, `read<TAB>ts<TAB>name`, `played<TAB>ts<TAB>name`.

## Chats and contacts
- `/chats` gains optional trailing fields: `...<TAB>is_group<TAB>flags<TAB>draft` ; flags letters: `p` pinned, `m` muted, `a` archived, `u` marked unread, `o` online (1:1), `t` typing.
  `/chats?filter=all|unread|groups|archived|starred|fav` (default all, excludes archived).
- `/contacts?q=` -> `jid<TAB>name<TAB>number<TAB>about`; q filters by name/number, max 50.
- `/search?q=` -> chat hits `chat<TAB>jid<TAB>name`, message hits `msg<TAB>jid<TAB>id<TAB>ts<TAB>snippet` (searches the local store).
- `/msgsearch?jid=&q=` -> msgs lines (RW/1 format) matching in that chat.
- `/newchat?number=<digits>` -> `ok<TAB>jid` if the number is on WhatsApp, else `err<TAB>not on whatsapp`.
- `/chatinfo?jid=` -> `key<TAB>value` lines: name, about, number, jid, avatar(0/1), group fields: desc, owner, created, members (count),
  then `member<TAB>jid<TAB>name<TAB>role` (role: `admin`, `super`, `` ) per participant (max 100), plus `muted`, `blocked`, `ephemeral`(secs).
- `/avatar?jid=&w=64` -> JPEG (404 if none), cached on relay.
- `/chatctl?jid=&a=mute|unmute|archive|unarchive|pin|unpin|unread|clear|delete|block|unblock|ephemeral&v=<value>`
  (`mute` v = hours, 0 = forever; `ephemeral` v = seconds 0/86400/604800/7776000).
- `/group?a=create|subject|desc|add|remove|promote|demote|leave|invite&jid=&v=` (create: v = subject, `p`=comma list of numbers).
- `/me` -> `name<TAB>..`, `about<TAB>..`, `number<TAB>..`; `/setme?name=&about=`.
- `/presence?jid=&on=1` subscribe to online/last-seen for a chat (events as RW/1 `presence`).
- `/statuses` -> `jid<TAB>name<TAB>count<TAB>latest_ts` lines (contacts' status updates) and `/status_items?jid=` -> `id<TAB>ts<TAB>kind<TAB>text`; fetch media through `/thumb`, `/media`, `/video`.
- New poll event types: `reaction` (jid,id), `edit`, `delete`, `read` (chat read elsewhere), `group` (membership/subject change).

# RW/2 clarifications
- `/msgs` always sends 12 fields (7 RW/1 + `quote_id, quote_text, reactions, flags, extra`); `/chats` always sends 8 (`..., is_group, flags, draft`). `draft` is always empty (WhatsApp does not sync drafts).
- `/chats?filter=fav` returns pinned chats (WhatsApp has no favourites list over the linked-device protocol). Default `all` and every filter except `archived` exclude archived chats.
- `/chatinfo`: plain `key<TAB>value` lines come first (name, about, number, jid, avatar, then for groups desc, owner, created, members, then muted, blocked, ephemeral), followed by the `member` lines.
- `/video` is always 176x144 H.263/AMR-NB 3GP: H.263 has no 320x240 size. Errors are `err<TAB>too big` (HTTP 413) beyond 8 MB.
- `/media` sends the original filename percent-encoded (UTF-8) in the `X-Name` header.
- `/group` add/remove/promote/demote take numbers or jids as comma list in `v` (or `p`); `create` returns `ok<TAB>group jid`, `invite` returns `ok<TAB>code`.
- `/chatctl&a=mute&v=<hours>`; archive/unarchive/unread/clear/delete need at least one stored message in the chat. `/presence&on=0` only stops local reporting.
- `/upload` needs POST with `Content-Length` (max 16 MB); `name` is used for documents. Unknown/failed ids give `err<TAB>message not found`.
- `GET /health` (token required like every endpoint) -> `ok<TAB>version<TAB>ffmpeg<TAB>uptime_s`, where `ffmpeg` is `1` when the relay's ffmpeg binary was found at startup and `0` otherwise. Without ffmpeg, `/audio`, `/video`, `/sticker` of webp, `/thumb` of webp/video and `/upload` of ptt/audio/video answer `err<TAB>ffmpeg not available` (HTTP 200); everything else works unchanged.
