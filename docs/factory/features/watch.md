# Watch a shared session

A friend opens `/<locale>/view#CODE` on a phone and follows a driver's fuel without an account.

| ID                     | What a user can do                                                             | Proof                                                                            |
| ---------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `watch-open`           | Open a share link and see the driver, track and car                            | Proven                                                                           |
| `watch-status-line`    | See that the page waits for the car, but only until its first data arrives     | Proven                                                                           |
| `watch-fuel-plan`      | See fuel on board, use per lap, fuel to add and whether the car can finish     | Proven                                                                           |
| `watch-relay-drop`     | Keep the plan while the driver's relay drops out, and carry on when it returns | Proven                                                                           |
| `watch-pit-stop`       | See the plan clear after a pit stop and come back after two clean laps         | Proven                                                                           |
| `watch-wrong-code`     | Be told when a share code is wrong                                             | Proven                                                                           |
| `watch-speed-position` | See speed, gear, lap, position and the other cars                              | Not proven: the server doesn't send snapshots yet (EVA-16), so these show a dash |
| `watch-revoked`        | Be told when the owner stops sharing                                           | Not proven: revoking needs a signed-in owner, so Clerk keys                      |

## Gotchas

- The plan needs two clean laps, and the lap a stream starts or a stop ends on doesn't count.
- The relay may send 40 messages a second. Faster ones are dropped without an error to the relay.
- Pairing and joining are limited to 10 a minute per address, and one proof run shares one address. A `watch-*` proof uses one of each. When a new one would go over, check more on a page that is already open instead of opening another.
