# Watch a shared session

A friend opens `/<locale>/view#CODE` on a phone and follows a driver's fuel without an account.

| ID                     | What a user can do                                                             | Proof                                                       |
| ---------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `watch-open`           | Open a share link and see the driver, track and car                            | Proven                                                      |
| `watch-status-line`    | See that the page waits for the car, but only until its first data arrives     | Proven                                                      |
| `watch-fuel-plan`      | See fuel on board, use per lap, fuel to add, the reserve and if it can finish  | Proven                                                      |
| `watch-relay-drop`     | Keep the plan while the driver's relay drops out, and carry on when it returns | Proven                                                      |
| `watch-stale-plan`     | See that the plan is old, and how old, when no newer one comes for 10 seconds  | Proven                                                      |
| `watch-pit-stop`       | See the plan clear after a pit stop and come back after two clean laps         | Proven                                                      |
| `watch-wrong-code`     | Be told when a share code is wrong                                             | Proven                                                      |
| `watch-speed-position` | See speed, gear, lap, position and the other cars                              | Proven                                                      |
| `watch-enter-code`     | Type a share code, or paste the link, on the page                              | Not proven: component tests only                            |
| `watch-full`           | Be told when too many people are watching                                      | Not proven: unit tests only                                 |
| `watch-revoked`        | Be told when the owner stops sharing                                           | Not proven: revoking needs a signed-in owner, so Clerk keys |

## Gotchas

- The plan aims to finish with half a lap of fuel in the tank, so fuel to add is that much more than the race needs. It is shown rounded up, and the reserve rounded down. A car that reaches the flag without the full reserve reads "Yes, short of the reserve", not "Needs a stop".
- On the last lap no stop is asked for only to have the reserve. When more than a fifth of it is missing, the fuel card says to save fuel.
- When the lap count rests on the cars ahead, the fuel card says so: a later stop or slower laps by them can mean one more lap for the driver. A yes then reads "Estimated yes".
- When nothing new has come for 10 seconds, or the view has ended, a notice at the top gives the age. Speed, gear, RPM and pedals go blank, and the rest is dimmed.
- The plan needs two clean laps, and the lap a stream starts or a stop ends on doesn't count.
- A plan goes old 10 seconds after the server sent it, not after it arrived. It may be the replay a late viewer gets, or have waited in a frozen page. The phone's clock may be wrong, so the live ticket's times say how far off it is. A slow ticket can make a replayed plan look older than it is, by the ticket's delay at most, and never newer.
- The relay may send 40 messages a second. Faster ones are dropped, and the relay is sent an error at most once every 5 seconds.
- Pairing and joining are limited to 10 a minute per address, and one proof run shares one address. A `watch-*` proof uses one of each, and `watch-stale-plan` joins twice. That makes 9 pairings, with the two in `relay-pair-once`, and 9 joins. When a new one would go over, check more on a page that is already open instead of opening another.
