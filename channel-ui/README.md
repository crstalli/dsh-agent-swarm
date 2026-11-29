# channel-ui — the channel layer

`channel-ui/` holds the external-channel surface of the swarm: the piece that mirrors DSH
sessions into a chat platform so people can watch and steer sessions without the DSH GUI.

Today there is exactly **one** implementation: the **Discord bot** in [`discord/`](discord/README.md).

> **Not a PWA.** There is no web/PWA app in this component (an earlier draft of the docs
> described one — that is obsolete). The hub's own HTML dashboard lives in
> [`coord-core/`](../coord-core/README.md), not here.

## Layout

| Path | What it is |
|------|------------|
| [`discord/`](discord/README.md) | Standalone Discord bot (hub mirror + live-gateway mirror). |

## How it fits

The Discord bot talks to the hub (port 4100) and the hub's `/harness/*` API, and drives a
Discord guild. It is a **separate process and plugin** — it is not part of the top-level
`cordis.patch.yml` (see [`../README.md`](../README.md#repository-layout) and
[`../docs/BOOTING.md`](../docs/BOOTING.md)).
