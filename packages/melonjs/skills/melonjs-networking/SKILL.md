---
name: melonjs-networking
description: "Use this skill when a melonJS game receives character positions from a server and the visible movement stutters, rubber-bands, overshoots or looks like ice-skating under network jitter. Covers network.PositionSmoother, authoritative snapshots, stale and duplicate packet rejection with sequence numbers or server time, frame-rate-independent correction, the 0.05-unit snap tolerance, optional correction speed caps, 2D and 3D positions, and resetting after a respawn or level change. Triggers on: networking, multiplayer, authoritative position, server position, snapshot, position sync, position smoothing, client prediction, reconciliation, extrapolation, interpolation, rubber banding, rubber-banding, pulling back, overshoot, ice skating, lag, ping, jitter, packet loss, reordered packet, duplicate packet, sequence number, server tick, rollback, remote player, ghost, desync."
license: MIT
---

# Network positions: smooth, stale-free, and convergent

The engine still does not run the network. Bring a transport and an
authoritative server; `network.PositionSmoother` only takes the positions that
server sends and keeps the visible character moving toward the newest one
without the pull-back or overshoot of assigning each packet straight to `pos`.

## The packet and the frame

Push every authoritative snapshot, then correct the renderable once per frame.
`dt` is in **seconds**; `timer.getDelta()` is in milliseconds.

```js
import { network, timer } from "melonjs";

const smoother = new network.PositionSmoother();

// when an authoritative packet arrives
smoother.push({
    x: packet.x,
    y: packet.y,
    sequence: packet.tick,   // or time: packet.serverTime
});

// in the renderable's update, after local prediction
smoother.update(this.pos, timer.getDelta() / 1000);
```

`update()` writes the corrected position in place and allocates nothing. The
same total elapsed time leaves the same error whether it was split into 30, 60
or 144 frames, so movement does not change with the display rate.

## Why it cannot skate backward or overshoot

The correction is exponential and monotonic: every step stays on the straight
line from the current position to the target. It never extrapolates past the
target, and it never reverses direction between two steps. A delayed packet
that arrives after a newer one is dropped by `sequence` (or `time`), so the
target does not move back to an older server state.

Without either field the smoother has to treat the newest arrival as the
newest state. A UDP game that can reorder packets should put its server tick
in `sequence`, or its server timestamp in `time`; otherwise a late packet
still moves the target once, though the visible correction remains smooth.

## It finishes on the target, rather than approaching forever

At the default `snapDistance` of `0.05`, once the remaining error is within a
0.05-unit radius the position is placed exactly on the target. `distance` then
reads `0` and `converged` is true. The default `smoothing` of `8` (1/s)
removes about 99.97% of a step-like error in one second.

```js
const smoother = new network.PositionSmoother({
    smoothing: 6,       // slower, softer catch-up
    maxSpeed: 360,      // optional cap, in units/second
    snapDistance: 0.05, // defaults to the convergence tolerance
});
```

A finite `maxSpeed` only slows how fast the line is walked; it cannot
overshoot it. Use it when a respawn or a large correction should read as a
fast glide rather than a jump.

## Three uses that go wrong

- **A physics body also owns `pos`.** The smoother corrects the position after
  the frame's simulation; applying a force or teleporting the body separately
  can fight it. For an authoritative character, make the body kinematic or
  correct only the renderable's display position.
- **The protocol reuses ticks or timestamps.** `sequence` and `time` must be
  monotonic, and equal values are treated as duplicates. Restart the stream
  with `reset()` after a respawn, level change or server reconnect; the next
  snapshot is then accepted whatever its number is.
- **A local prediction moves the whole error before correction.** That is
  fine: pass the predicted `pos` to `update()`, and the smoother removes only
  what is left between prediction and authority. Run prediction first each
  frame, then smoothing.

In 3D, pass `z` in the snapshot and a position with `z`; a `Vector2d` ignores
the target's `z`. The correction measures 2D or 3D distance accordingly.

## Symptom → cause

| symptom | cause |
|---|---|
| the character jumps back after a newer packet | packets are assigned straight to `pos`; push them to `smoother.push()` with `sequence` or `time` so the delayed one is dropped |
| the character overshoots and comes back | position is extrapolated from velocity; the smoother only moves toward the newest target, never past it |
| movement looks different at 144 Hz than at 60 Hz | a fixed `lerp(..., 0.1)` per frame; use the smoother, whose factor comes from elapsed seconds |
| the position approaches but never quite reaches the server value | no snap tolerance, or one larger than the wanted accuracy; the default `snapDistance` is `0.05` and snaps exactly |
| a respawn starts by rubber-banding from the old place | the old stream's sequence is still the newest accepted one; call `smoother.reset()` on respawn or level change |
| a large correction looks like a teleport | set `maxSpeed` to a believable units/second cap, then let the smoother walk the line |
| the character drifts away over a long session | local code is applying the authoritative position as a delta, or the target is never replaced; `push()` replaces the absolute target, and the correction uses the current absolute position |
| 3D characters only smooth in 2D | the target or the passed position has no finite `z`; pass both |

## Related skills

- `melonjs-renderables` — `pos` is the local position of the renderable
- `melonjs-physics` — kinematic bodies, and when simulation owns `pos`
