# Task card: channel-ui — Discord-like UI + optional Discord bridge

## Purpose
The phone UI, and the human UI in general. Make sessions feel
like Discord: server = project, channel = session, thread =
sub-session. Two modes, same data: (a) self-hosted PWA served by
the hub (default, recommended), (b) literal Discord private server
+ bridge bot (optional, opt-in per project).

## Files you own (exclusive)
- `packages/channel-ui/` — PWA code, Discord bridge code (separate
  subfolder, so the bridge can be disabled without touching the PWA)
- `packages/channel-ui/README.md`

## Do NOT touch
- Hub server code (card 00) — you call its API, you do not own the DB.
- Broadcast fan-out (card 02), wake (card 03) — you display their
  deliveries, you do not create them.

## Mapping (frozen)
- Server = Project
- Category = Grouping node (scene, workstream)
- Channel = Session (text channel, named after the session)
- Thread = Sub-session / task thread under a session channel
- DM / private channel = Direct message to a session, or parent escalation
- Role / channel permissions = Tree access rules: parent can view
  children's channels, child cannot view a sibling's private channel,
  project shared channels visible to all in the project.
- System messages = Hub watcher + broadcast summaries, with Ack /
  Ignore actions inline.
- Status dot = Session status: running, paused, done, failed,
  waiting-for-lease. Model + mode badge next to channel name.

## PWA (default)
Mobile-first, installable to Android home screen, dark mode,
bottom nav: Projects, Inbox, Modes, Status.
Screens: Projects list (unread badge), session tree/channels
(collapsible, long-press: pause/resume/kill/fork/view card),
channel chat (summaries first, full transcript on Expand,
composer creates a hub delivery + wakes the session),
Inbox (all unacked deliveries, Ack/Ignore/Wake-now),
Modes (list + stacked create/edit form + token estimate),
Leases/Status (read-only in v1).
Destructive actions behind a confirm sheet, never a single tap.
Offline: cached shell + already-loaded channels, outgoing messages
queued locally until reconnected. Push in v1 = polling + in-app
badge; true Web Push is v2.

## Discord bridge (optional, per project, opt-in)
Bot syncs hub <-> real Discord private server: hub broadcast ->
Discord message in subscribed channels, Discord message in a
channel -> hub delivery -> wake that session.
Rules, non-negotiable:
- Hub DB remains truth. Discord is a view. Rate-limit / outage
  must never lose a hub delivery — queue and retry.
- Tree access rules enforced via Discord channel overwrites,
  not just "private server" trust.
- NEVER bridge sessions carrying private/local-only material
  (images, voices, story, NSFW film work). Bridge only projects
  explicitly marked bridge-safe. This is a standing user rule,
  not a default to override.

## Access (document this in your README, do not skip it)
- Recommended: Tailscale — hub on tailnet, phone on same tailnet,
  Tailscale identity + hub token. No port forwarding.
- Acceptable: Cloudflare Tunnel + Access/OAuth in front of hub.
- Never: bare unauthenticated hub on public internet, or direct
  port-forward, even temporarily.

## Acceptance criteria
- PWA: a phone user can list projects, open a session channel,
  send a message that wakes a paused session, and ack a broadcast,
  all from the phone, with no desktop.
- Mapping: parent channel view shows children, sibling private
  channels are not visible to each other, shared channels are.
- Bridge (if enabled): a broadcast appears in Discord, a Discord
  reply wakes the right session, and a Discord outage does not
  lose hub deliveries.
- No private/local-only project can be bridged without an
  explicit bridge-safe flag + a confirm step.
