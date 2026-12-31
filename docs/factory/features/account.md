# Signed-in pages

Sessions, live, glance, replay, relay pairing and sharing. All need a Clerk sign-in. A proof run has no Clerk keys, so it can only show what a signed-out visitor gets.

| ID                    | What a user can do                                    | Proof                                                                  |
| --------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------- |
| `sessions-signed-out` | Be asked to sign in on the sessions page              | Proven                                                                 |
| `relay-signed-out`    | Be asked to sign in on the relay page                 | Proven                                                                 |
| `relay-pair-once`     | Pair a relay with a code that works only once         | Proven                                                                 |
| `sessions-list`       | See your sessions, newest first                       | Not proven: needs Clerk keys                                           |
| `live-dashboard`      | Watch your own session live                           | Not proven: needs Clerk keys                                           |
| `live-opponents`      | Filter the opponents table by class and read gaps     | Not proven: needs Clerk keys                                           |
| `live-track-map`      | See cars on the live track map                        | Not proven: needs Clerk keys                                           |
| `race-calls`          | Hear flags, fuel, the stop and the gaps spoken        | Not proven: needs Clerk keys                                           |
| `glance`              | Open the phone view of your own session               | Not proven: needs Clerk keys                                           |
| `replay`              | Replay a recorded lap and compare it with another     | Not proven: needs Clerk keys, and a real capture to mean much (EVA-63) |
| `relay-manage`        | Make a pairing code and revoke a relay in the web app | Not proven: needs Clerk keys                                           |
| `share-manage`        | Make, copy and revoke a share link in the web app     | Not proven: needs Clerk keys                                           |

## Gotchas

- Race calls use the voices on the visitor's device. A browser speaks only after a click, so they are off after every reload. The page has to stay visible: in a hidden tab the call that the data stopped can come a minute late. A phone's screen is kept on for it. The gaps need a relay that sends the player's car class.
- `relay-pair-once` calls the server the way the relay does, so it has no screenshot.
- Without Clerk keys the pages render with a sign-in message. With keys, a signed-out visitor is redirected to `/<locale>/sign-in` instead, and these two proofs need to follow.
