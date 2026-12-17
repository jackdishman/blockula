/**
 * The haunted backdrop for pages outside the wallet, namely the node's built-in explorer.
 * `npm run build:haunt` bundles this into node/src/haunt.js, which the node serves at
 * /haunt.js. It adds its own canvas, keeps to the margins beside a content column of
 * `<body data-haunt-column="…">` px (1232 in the explorer), and wires up a `[data-motion-toggle]`
 * button if the page has one. Its colors are the page's own tokens (`--cream`, `--red2` on
 * `:root`, engine.ts `palette()`), printed faintly over `--bg`, which the page paints on `html` so
 * this canvas (z-index -1) shows. Reduced motion (the OS setting, or the toggle) makes it a still print.
 */
import { mountHaunt } from "./haunt";
import { motionOn, onMotionChange, setUserStill, systemStill } from "./settings";

function start() {
  const canvas = document.createElement("canvas");
  canvas.className = "haunt";
  canvas.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas);
  mountHaunt(canvas, { column: Number(document.body.dataset.hauntColumn) || 1232 });

  const toggle = document.querySelector<HTMLButtonElement>("[data-motion-toggle]");
  if (!toggle) return;
  const show = () => {
    const system = systemStill();
    toggle.disabled = system;
    toggle.textContent = system ? "Animations off (your system asks for reduced motion)" : motionOn() ? "Turn animations off" : "Turn animations on";
  };
  toggle.addEventListener("click", () => setUserStill(motionOn()));
  onMotionChange(show);
  show();
  toggle.hidden = false;
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
