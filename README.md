# PopFill

A realtime WebGPU recreation of the "pop" look: soft clay shapes pop into existence,
grow in a clump, then fall and pack a rounded box. Physics and rendering both run on
the GPU; there is no build step and no dependency.

![preview](docs/preview.png)

## Run it

```sh
npm run dev        # or any static server: python3 -m http.server 8080
# open http://localhost:8080
```

Needs a WebGPU browser (Chrome/Edge 113+, Safari 26+, Firefox 141+ on Windows).

URL options: `?ss=1.5` (supersampling on top of 4x MSAA; default 2 on desktop, 1 on touch devices), `?palette=candy`, `?shapes=daisy,heart`, `?capacity=12000`,
`?kiosk` (hide the panel), `?nodemo` (start empty).

## Controls

| Action  | On screen | Keyboard | Gamepad (standard) |
|---------|-----------|----------|--------------------|
| Burst   | Burst / click the scene | Space | A |
| Bloom   | Bloom     | B        | Y |
| Fill    | Fill      | F        | X |
| Shake   | Shake     | S        | B |
| Clear   | Clear     | C        | Back |
| Replay the reference sequence | Replay | R | Start |
| Toggle a shape | shape chips | 1 to 9 | |
| Hide panel | ☰ | H | |

## Driving it from buttons

Every input goes through one router (`src/input.js`), so a new button source only
needs to call an action by name:

```js
popfill.trigger('burst', { shapes: ['heart'], count: 40, at: [0, 2, 0] });
popfill.trigger('setShapes', { ids: ['daisy', 'clover'] });
popfill.trigger('set', { gravity: 4 });
```

Already wired:

- **On-screen buttons, keyboard, gamepad** (edge-detected each frame).
- **JS API**: `window.popfill.trigger(name, args)`.
- **postMessage**: `iframe.contentWindow.postMessage({ popfill: 'burst', args: {...} }, '*')`.
- **BroadcastChannel `"popfill"`**: any same-origin page (a controller tab, a page
  bridging WebSocket / WebSerial / WebMIDI hardware) can send
  `{ action: 'bloom', args: {...} }`.

Bindings are one line each, e.g. `input.bindKey('KeyH', 'burst', { shapes: ['heart'] })`
or `input.bindPad(4, 'fill')`.

## Throw from your phone

Press **P** (or "Throw from your phone") on the screen to show a QR code. The phone
opens the same page with `#throw-<code>`, which loads a small controller
(`src/controller.js`): pick one or more shapes, how many to throw (1, 6, 15 or 30)
and a finish, then flick up. The whole handful goes as one message and arrives on the
screen as the `throw` action: the shapes fan in from the bottom edge, staggered over a
fraction of a second, with the flick's speed and direction. If the box is full, the
oldest shapes pop out to make room.

The link between the devices is `src/relay.js`. When the page runs as a Claude
artifact it uses the platform's `room` capability (both devices must be signed in to
Claude with access to the artifact). Run locally, it falls back to a BroadcastChannel,
which only reaches other tabs in the same browser. A self-hosted WebSocket relay would
slot in behind the same `send`/`on` interface.

## How it works

- `src/popfill.js`: the system. CPU writes new particles into free slots and keeps
  a per-shape id list, so each shape is one instanced draw.
  Public API: `burst`, `bloom`, `fill`, `shake`, `clear`, `spawn`, `setShapes`,
  `setPalette`, `set(params)`, `capture()`.
- `src/shaders.js`: WGSL.
  - Simulation: position-based dynamics on a uniform grid (predict, grid insert,
    Jacobi contact solve x 6, finalize), 4 substeps per frame. Each shape's collider is
    an invisible sphere fitted to the mesh's true bounding sphere, and the mesh is drawn
    at `1 / (1 + collisionOffset)` of it (7% by default), so solver slack never shows as
    intersections. `npm run overlap` reports residual collider overlap. Shapes are kept
    inside a rounded-box SDF, and settled shapes are torqued to
    face the viewer, like flowers pressed against glass.
  - The pop is a damped spring on scale (about 12% overshoot), and the physics radius
    follows it, so a popping shape shoves its neighbours.
  - Rendering: wrap-diffuse "clay" shading with a warm terminator band, hemisphere
    fill, soft spec, fresnel toward the background, and AO from baked mesh AO,
    neighbour crowding and depth behind the front layer.
  - Clear coat: a share of shapes (the `coat` slider, or `coat: true` on any spawn
    action) get a glossy lacquer layer (F0 0.04) that reflects the HDRI, plus a sharp glint.
  - Occlusion layer: half-resolution SSAO from the scene depth (12 samples), blurred and
    multiplied over the frame, so shapes darken where they touch and pack together.
- `src/environment.js`: HDRI lighting. A procedural studio HDRI (dome, key softbox,
  strip lights) is built in; load your own Radiance `.hdr` with the panel button,
  by dropping it on the page, or with `system.loadHdri(file)`. The equirect image
  gets a mip chain so blurrier levels stand in for diffuse light.
- `src/shapes.js`: procedural puffy shapes built from a 2D outline `r(theta)`, plus
  extruded logos built from a baked distance field. The default shapes are the
  Seymourpowell roundel on a filled disc in two styles: `split` (flat face, ring and
  letters in a second colour, drawn per pixel from the logo distance field) and `roundel`
  (ring and letters embossed). `open` is the bare logo extruded with its holes open. Logos settle upright so they stay readable. Add a shape by pushing an entry to
  `SHAPES`. To swap the logo, run `python3 scripts/bake-logo.py <logo.png> src/logo-sdf.js`.
- `src/palette.js`: weighted petal and centre palettes. "Blossom" is sampled from the
  reference clip.

## Testing

`scripts/smoke.cjs` runs the demo headless in Chromium with SwiftShader WebGPU,
steps it frame by frame, fails on any console or WebGPU error, and writes captures
to `shots/`. With a server on :8080: `npm run smoke`.
