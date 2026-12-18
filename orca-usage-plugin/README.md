# Remote Claude Usage

An Orca status-bar item for the central server configured by cc-remote. It reads private local
usage snapshots written by cc-remote and labels them as remote. On macOS, click the status-bar item
to open a compact popover with a progress bar for each limit the remote account's plan has (as the
server lists them: a five-hour session, weekly limits, a model's weekly limit, or others), reset countdowns and the latest completed session's token breakdown. The popover currently supports
macOS. When the plugin starts, it compiles the popover with Swift if this version hasn't been yet
(cached privately; up to five minutes allowed), then starts it hidden. The popover stays (about 15 MB)
and is kept up to date with what the plugin shows, so a click only shows it, filled in: starting it
for each click took one to two seconds on a busy machine. With no values yet, it shows placeholder
bars while the refresh runs. What cc-remote saves shows as soon as it is saved: the plugin watches
its cache folder.

The macOS popover uses Orca's light or dark mode. On opening and once a second while
visible, it reads the active profile ID and queries only the theme field in Orca's
local SQLite settings, opened read-only. System mode, an unreadable profile or an
unrecognized storage layout leaves the popover following macOS. It uses native
AppKit colours for each mode. It never changes Orca or system appearance.

Clicking the status-bar item runs
`cc-remote usage` to refresh quota (at most once a minute), and the plugin refreshes on its own once
what it shows is 20 minutes old (30 minutes after a failure); quota data older than 30 minutes or
past its reset is marked stale. The status-bar item shows the server's headline limit. Bars are coloured
by pace, as the remote Claude status line does: plain at or under the even pace for the time gone in
the window, orange over it, red over it by 60% of the headroom left (half the window gone: over 50% is
orange, over 80% red). A limit whose window length or reset isn't known takes the server's own grading,
else the fixed 50%/80% scale. When cc-remote's source checkout has a newer build, the status-bar icon
turns into a download arrow and the popover has an Update button, which runs `cc-remote update`.
Likewise when the remote claude has a newer release on its update channel (which `cc-remote usage`
checks at most hourly): its button runs `cc-remote update --host-claude`, which runs `claude update`
on the server. A server with a wake hook that is stopped isn't started for this; the popover says
to start it with a chat message first.

The plugin's runtime files are bundled into cc-remote. Run `cc-remote setup` to check Orca and
choose whether to install it, or use `cc-remote setup --yes --orca-plugin install` to explicitly
approve an unattended install. Setup describes the trusted worker's access before submitting Orca's
approval. The worker runs as your user and reads the cc-remote host file and usage cache; its
refresh command uses the remote Claude login without copying credentials.
Orca 1.4.248 or newer is required. Normal cc-remote turns refresh the limits they report and the session tokens; click the status-bar
item or run `cc-remote usage` to refresh the full list of limits.

Run `orca plugin test . --json` and `orca plugin check . --json` to verify the plugin.
On macOS, run `python3 ../scripts/test-popover-theme.py` from this source directory
to test appearance changes with temporary profiles.
