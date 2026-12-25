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
| `0x03 FRAME_STATE` | State exchange after a link is up. `seq` = highest sequence number received contiguously, payload = `peerId(8) \| parentId(8) \| role(1) \| hop(2)` |
| `0x04 FRAME_PING` | Keep-alive request. `seq` = highest sequence number received contiguously, payload = `nonce(8) \| peerId(8) \| parentId(8) \| hop(2) \| role(1) \| seqKind(1)` |
| `0x05 FRAME_PONG` | Keep-alive reply, same payload as PING (the `nonce` is echoed back) |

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
