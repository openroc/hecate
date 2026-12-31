# P2P live pipeline and relaying

How a stream actually travels: MediaRecorder → WebM framing → hyperswarm peer connections; the frame layout, the relay tree, room authentication and the WebM framer.

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

## Live pipeline (P2P)

```
Recorder MediaRecorder --IPC--> main process P2PHub --hyperswarm connection--> peers on the same topic
                                                                  |
                                                       viewer main process --IPC--> MediaSource (MSE)
```

- The room id `roomId` is hashed with `sha256` into a 32-byte topic; hyperswarm discovers peers on that topic and connects to them directly. With a secret, the topic is derived as `sha256(secret + '\0' + roomId)` — see [Room authentication](#room-authentication).
- Once the main process has a hyperswarm connection, it **writes media fragments straight into it** (`publishMedia` in `src/main/p2p.js`); there is no http/flv relay anywhere.
- Frames use a length prefix with a uniform 14-byte header: `1 byte type + 1 byte flags + 8 byte uint64BE packet sequence number + 4 byte uint32BE length + payload`. A hyperswarm connection is a byte stream, so one `data` event may coalesce several frames or split one frame in half; frames must be cut by length, and **each connection needs its own parser** (sharing one parser interleaves bytes from multiple connections and produces garbage).
- Multiple rooms in the same process **share a single HyperDHT instance** (giving every room its own DHT would make them contend for the same UDP port and fail with `EADDRINUSE`).
- The legacy WebSocket service is still kept as a fallback/comparison path: the renderer uses P2P by default, `HECATE_P2P=0` switches back to WS, and `HECATE_P2P_FORWARD_WS=1` mirrors P2P-received fragments into the WS room as well.

### Viewer-to-viewer relaying: packet sequence numbers + tree topology

The publisher is only the source; viewers may relay for each other, and whoever is closer to the publisher becomes the relay.

**Packet sequence numbers**: the publisher assigns every media fragment a **room-global increasing** sequence number, and the number is **preserved as-is** along the relay chain (never renumbered), so any two peers can compare sequence numbers:

- `seq == selfSeq + 1` → contiguous, hand it to the renderer (MediaSource only accepts contiguous bytes, otherwise no picture comes out);
- `seq > selfSeq + 1` → there is a gap; record it and send a `REQ` upstream;
- `seq <= selfSeq` → stale/duplicate, drop it (it must not pollute contiguity).

**Frame types**

| Type | Meaning |
| --- | --- |
| `0x01 FRAME_MEDIA` | Media packet. `seq` = packet sequence number; `flags` bit0 = `FILL` (backfill packet, does not advance contiguity), bit1 = `BOOTSTRAP` (init segment + keyframe tail fallback packet) |
| `0x02 FRAME_REQ` | Request for packets. `seq` = wanted starting sequence number, payload = `count(u32) \| wantInit(u8)` |
| `0x03 FRAME_STATE` | State exchange after a link is up. `seq` = highest sequence number received contiguously, payload = `peerId(8) \| parentId(8) \| role(1) \| hop(2)`, plus a `flags` byte at offset 19: bit0 = has init, bit1 = children extension, bit2 = capacity signal, bit3 = ancestor bloom, bit4 = exact ancestor set, bit5 = two-phase parent-edge commit, **bit6 (`0x40`) = danmaku frames supported** |
| `0x04 FRAME_PING` | Keep-alive request. `seq` = highest sequence number received contiguously, payload = `nonce(8) \| peerId(8) \| parentId(8) \| hop(2) \| role(1) \| seqKind(1)` |
| `0x05 FRAME_PONG` | Keep-alive reply, same payload as PING (the `nonce` is echoed back) |
| `0x06 FRAME_CANDIDATES` | Candidate exchange. Payload = `count(1) \| count × [publicKey(32) \| appPeerId(8) \| hop(2) \| role(1) \| relation(1)]` — the peers this node already holds a media relation with (upstream + downstream), handed to the receiver as extra dial targets. With the capacity signal enabled (the default; `P2P_CAPACITY=0` turns it off) each entry carries one extra byte `freeSlots(1)` and the frame-header `flags` bit0 = 1 marks the extended 45-byte form |
| `0x07 FRAME_REPLACE` | Replacement notice ("you have been replaced, go back to the queue"). Payload = `flags(1) \| killerPeerId(8) \| killerPublicKey(32) \| candCount(1) \| cand × 32` |
| `0x08 FRAME_PROPOSE` | Parent-edge two-phase-commit proposal. Payload = `proposerId(8) \| targetId(8) \| version(u32BE) \| chainVersion(u32BE) \| chainCount(1) \| chain × 8` (the proposer's ancestor chain, full peerIds) |
| `0x09 FRAME_PROPOSE_RESULT` | Reply to a proposal. Payload = `refId(8) \| version(u32BE) \| action(1) \| reason(1)`; `refId + version` identifies *whose* *which-number* proposal it answers |
| `0x0a FRAME_PROPOSE_ROUTED` | A proposal that is merely being relayed upward; the payload is identical to `0x08` and the `targetId` never changes along the way |
| `0x0b FRAME_CHAT` | Viewer danmaku. The frame-header `seq` is **always 0** — it never consumes a media sequence number, never triggers `FRAME_REQ` and is never stored in the backfill cache. Payload = `originId(8) \| msgId(8) \| sentAt(u64BE) \| ttl(1) \| nickLen(1) \| textLen(u16BE) \| nickname \| text` |

`parentId` holds **"the peerId of the parent I picked"**, so "the peer set its parentId to me" means the peer chose me as its upstream, i.e. I am the peer's downstream.
`hop` (u16BE, offset 17) is the **distance to the publisher**: the publisher is 0, a peer that picked an upstream is "upstream hop + 1", and a peer that does not yet know its place in the tree sends `HOP_UNKNOWN = 0xffff`.

**Tree topology**: every peer has exactly one upstream (parent) and may have several downstreams.
Upstream election is done by **hop** (the distance to the only data source, the publisher): the publisher counts as hop 0, the smallest hop among the candidates wins (ties broken by peerId), a candidate whose hop is still unknown cannot become an upstream, and switching upstream is only accepted for a **strictly closer** peer.
Both sides apply the same rule: A picking B requires `B.hop + 1 < A.hop` and B picking A requires `A.hop + 1 < B.hop`, which cannot both hold, so the peers **cannot mutually choose each other** and the tree root is always the publisher; a race between the election and a late STATE frame is covered by a fallback (if the peer already treats me as its upstream, I cannot be its upstream at the same time).
> Earlier versions ranked candidates by "who already has an upstream" or "who has the larger sequence number". Those are **relational** orderings and each side computed them locally, so two peers could pick each other (the 30-peer baseline showed 22 such cycles, and peers inside a cycle received no live data at all). Election now uses hop.

**Backfill**: every node caches the packets it has received within a window (the most recent 200 packets and no more than 5 seconds by default) and answers a `REQ` from that cache; packets missing from the cache are requested further upstream. The publisher is the only role that can supply the "init segment + keyframe tail" (the `BOOTSTRAP` packet), and relays forward `wantInit` requests upstream.

**Connection count**: each room keeps at most **7** peer connections (when exceeded, a redundant connection that is neither upstream nor downstream is evicted: connections that already picked somebody else as their upstream go first, and among them the one with the larger hop (farther from the publisher) is evicted first, while a peer whose **hop is still unknown is evicted last** — it may be about to join the tree; the publisher's own connections are never evicted); while the number of **media relations (upstream + downstream) is below 4**, the room periodically calls `swarm.flush()` to keep looking for peers in the DHT.

**Late join**: when a peer connects, the publisher sends it a dedicated `BOOTSTRAP` (init segment + contiguous bytes starting from the most recent keyframe Cluster). The renderer receives a `P2P_RESET` along with the `BOOTSTRAP` and must rebuild the `MediaSource` before appending the new stream — concatenating two stream segments makes decoding fail.

**Keep-alive and package-number sync**: every connection exchanges a `PING` every 3 seconds and the peer answers with a `PONG` right away. One round trip does three things:

- **Keep-alive**: confirms the link is still alive (and measures the RTT), and lets dead connections be reclaimed. A connection is closed only when it **has answered a `PING`** (so it speaks this protocol) **and** has neither answered a ping nor sent any inbound traffic for more than 15 seconds. Older peers that never answer `PING` are **never** killed by this (the transport layer handles them).
- **Package-number sync**: the frame header `seq` of `PING`/`PONG` is "the highest package number I have received contiguously". `STATE` is only broadcast when the sequence advances or the hop changes, so it goes stale while the stream is idle; the keep-alive keeps that number fresh, so "who is ahead of me" and "who still misses this package" stay accurate even in an idle room.
- **Topology sync**: `hop` / `role` / `parentId` ride along with the keep-alive, so **upstream election does not have to wait for the next `STATE`**.

The `seqKind` byte in the payload says what kind of number this is: `0` = contiguous progress, `1` = a `BOOTSTRAP` watermark (there may be holes below it). Reporting a watermark as "the peer has everything" would be wrong, so it is synced honestly.

**What the package-number sync is used for**: if the peer's reported number is lower than mine, it is behind. The normal way to notice a gap is "the next live packet arrives with a jumped sequence number", which does not happen while the stream is idle; the keep-alive provides a continuous signal, so the upstream proactively fills in the missing packages for a downstream whose number **has not moved for two consecutive rounds** (at most 16 packets at a time, only what is still in the cache, never the same range twice, never for a peer whose number is still 0 — a freshly connected peer is still waiting for its `BOOTSTRAP`, and racing it with `FILL` would feed raw fragments without an init segment to the renderer — and never for a peer that reported a `BOOTSTRAP` watermark (`seqKind = 1`), because that is not contiguous progress and the missing range below it cannot be derived from it).

### Danmaku (viewer chat)

A viewer can type a short message that is delivered to every other peer of the room as a danmaku line scrolling across the video stage. It rides on the same relay tree as the media, but on its own frame type, so it never interferes with the video stream.

**Frame and payload**

| Item | Value |
| --- | --- |
| Frame type | `0x0b FRAME_CHAT` — the constant lives in `src/main/p2p-chat.js` and is re-exported by `src/main/p2p.js` |
| Frame-header `seq` | **always 0** — the danmaku never touches `selfSeq` / `recvHigh` / `outSeq` |
| Payload header | `originId(8) \| msgId(8) \| sentAt(u64BE) \| ttl(1) \| nickLen(1) \| textLen(u16BE)` — 28 bytes |
| Payload body | `nickname` (`nickLen` bytes) followed by `text` (`textLen` bytes) |
| Nickname limits | 24 characters / 64 bytes — enforced on **both** sides: the sender clamps before encoding, and the receiver clamps again after decoding, so a peer that ignores the limit cannot push an oversized nickname into the room |
| Text limits | 100 characters / 400 bytes, truncated on a character boundary and never mid-codepoint — enforced on both sides, like the nickname |
| Maximum payload | 1024 bytes; a longer payload is dropped rather than truncated |
| TTL | 64 hops by default, decremented on every hop; a frame arriving with `ttl = 0` is dropped |
| Sanitising | Control characters and `U+FFFD` are stripped from nickname and text before encoding |

**Forwarding and de-duplication**

- A sender forwards the frame **downward** into its own sub-tree and **upward** to `this.parent`. A middle node that receives it from below sends it up; a node that receives it from above fans it out downward. The downward fan-out deliberately does **not** exclude the connection the frame arrived on — excluding it would make the sender's own sub-tree never receive the message.
- Three separate LRU de-duplication tables (512 entries each): `delivered` suppresses a second presentation of a message that travelled back up the tree, `upSent` prevents a message from bouncing back down, `downSent` prevents a repeated fan-out. Going up does not consume a `downSent` slot.
- The upward direction uses `this.parent` only — never `_parentConns()`.
- The downstream set is strictly `p.parentId === self`, which is more conservative than the media path's `_pushTargets()`; a peer whose `parentId` is still empty receives nothing.

**Mixed-version rooms (capability bit)**

`0x0b` is a **new** frame type. A 0.3.7 node has no `FRAME_CHAT` branch — its frame dispatch is an `if` / `else if` chain without a `default`, so a `0x0b` frame is **silently dropped**: not shown, not relayed, no error, no disconnect. The frame parser is type-agnostic (it cuts frames by the length field in the header), so an unknown type never desynchronises the byte stream.

To turn that silent behaviour into an explicit one, a node that supports danmaku announces it in the **capability bits of `FRAME_STATE` and of the keep-alive payload**: `flags` bit6 (`0x40`, `STATE_FLAG_CHAT`). A peer that does not announce the bit is treated as "does not support danmaku", and danmaku frames are **not sent to it** — it would drop them anyway.

Consequences:

- A 0.3.7 node and a current node can share a room; the **video path is completely unaffected** (the danmaku frame carries `seq = 0` and never enters the media sequence system).
- In a mixed room the danmaku chain breaks at the old node — but nothing is sent to it in the first place, so the result is "the message does not reach the far side" instead of "the message vanished halfway".
- If **no** peer in the room announces the bit, the send is rejected with `error = 'unsupported'` and the interface says "no node in this room supports danmaku".
- There is no protocol version handshake at all: no node ever rejects another one because of its version.

Emulating a 0.3.7 node for tests: `P2PRoom` accepts `chatCapable: false` (or the environment variable `HECATE_CHAT_CAP=0`) — it announces no bit and drops incoming `0x0b` frames, exactly like the old release.

**Rate limiting**

A token bucket keyed by `originId`: 5 messages per 10 seconds, burst 5. A fourth LRU table (`counted`) makes sure the same message is counted only once per node even when it passes through several paths. Over-limit messages are dropped **before** forwarding.

**Known limitations**

- Danmaku requires an already connected relay tree; it never creates connections on its own.
- A peer whose `parentId` is still empty receives nothing.
- If the parent edge breaks, the downstream half of the tree receives nothing.
- The WS fallback transport does not support danmaku — the interface says so explicitly.
- Nothing is persisted and nothing is replayed: a viewer who joins later sees no history.
- In a room that also contains 0.3.7 nodes, the danmaku chain stops at the old node (it does not announce the capability bit). The video is unaffected; the interface reports "no node in this room supports danmaku" when no peer announces it.

**Verification**

```powershell
node scripts/p2p-chat-test.js --peers 4 --room chat4#k9 --port-base 49860 --out evidence/chat-report.json
```

101 hard assertions in four groups. **A** — protocol unit tests (round-trip, truncation, control-character scrubbing, receive-side length clamping, TTL rewriting, the rate limiter, LRU eviction). **B** — an in-memory tree simulation driving the real `ChatRouter`: one message reaches every node exactly once, the frame count stays bounded (no loops), and the rate limiter admits only 5 of 20 messages; plus seven capability-bit cases (a mixed-version publish still succeeds, an incapable downstream receives nothing, an incapable peer is still counted as skipped, an all-incapable room answers `unsupported`, an `unsupported` message reaches no node, and having no peers at all is not a failure). **C** — a real multi-peer mesh (4 peers; the topology is verified before the assertions run): every danmaku reaches the whole tree, `selfSeq` never moves, the gap-driven backfill request count stays at 0, and a burst of 20 messages is still limited to 5 per node. **D** — a mixed-version mesh (a 0.3.7 node as the publisher with `chatCapable:false`, a current node as a viewer): the link comes up, both sides read each other's capability bit, an all-incapable room answers `unsupported`, the old node receives zero danmaku frames, the old node drops an incoming `0x0b` the old way (counted), and the media sequence numbers never move; plus a **negative control** that bypasses the capability gate and forces one `0x0b` frame onto the wire, proving the frame really reaches the old node (`chatFramesIn` 0 → 1) yet is not presented and is counted as dropped — so the "an old node silently drops it" premise really holds and the gate is not doing busywork.

The D-segment topology has to be "0.3.7 publisher + current viewer": only when the old node is the `pub` (`hop = 0`) does the new node pick it as upstream, so the capability scan (upstream + downstream) can see it. With two `peer` nodes both hops are `HOP_UNKNOWN`, neither picks the other as upstream, and the danmaku tree never forms.

Run the D segment on its own:

```powershell
node scripts/p2p-chat-test.js --only-mixed
```

### Room authentication

Topic derivation includes the secret:

```
room code = name#secret        (e.g. live#s3cr3t)
topic     = sha256(secret + '\0' + name)
```

The secret can also be supplied globally through the `HECATE_ROOM_SECRET` environment variable; the `#secret` suffix in the room code takes precedence. **Without a secret it falls back to `sha256(name)`** (for backwards compatibility), in which case anyone on the public DHT who knows the room name can join and a warning is written to the log. The frame contents themselves are not encrypted (they are plaintext for every peer on the link).

### Why `src/main/webm.js` exists

MediaRecorder's fragment boundaries do not fall on Cluster boundaries (in practice fragment 2 starts with `43 c3 82`, and fragment 4 even splits the Cluster ID `1f 43 b6 75` in half). A viewer that joins midway and first receives the init segment and then a fragment that starts in the middle of a Cluster leaves Chromium's WebM parser stuck in the "waiting for Cluster" state, which produces a decoding error (`video error code 3`).

So the main process re-frames on Cluster boundaries: when a new client attaches it backfills the "init segment + contiguous bytes starting from the most recent keyframe Cluster". Those bytes always start with a complete Cluster ID, so the parser can enter the Cluster state normally. The P2P path depends on the same backfill logic (`P2PHub` sends a dedicated init + tail to each new peer in the `peer` event).
