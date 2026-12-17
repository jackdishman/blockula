/**
 * Count Blockula's bat mark (the design handoff's assets/bat-mark.svg, also served as
 * web/public/brand/bat-mark.svg), drawn inline so the header needs no image request under the
 * wallet's and the site's CSP. Paths and paint order are the source file's.
 */
const MIRROR = "translate(890 0) scale(-1 1)";

const EAR = (
  <>
    <path d="M262 10 238 152 292 226 368 186 358 112Z" fill="#17120f" />
    <path d="M270 52 276 150 340 168 338 118Z" fill="#272019" />
    <path d="M270 136 303 154.48 270 172.96 237 154.48Z" fill="#a91c20" />
    <path d="M237 154.48 270 172.96 270 210.96 237 192.48Z" fill="#8d1418" />
    <path d="M270 172.96 303 154.48 303 192.48 270 210.96Z" fill="#6f0f13" />
  </>
);

const WING = (
  <>
    <path d="M185 278 48 385 10 565Z" fill="#8d1418" />
    <path d="M185 278 10 565 110 470Z" fill="#6f0f13" />
    <path d="M185 278 110 470 190 558Z" fill="#8d1418" />
    <path d="M185 278 190 558 262 492Z" fill="#6f0f13" />
    <path d="M185 278 262 492 300 492 335 380Z" fill="#580b0e" />
    <path d="M185 278 48 385 62 396 185 304Z" fill="#a91c20" />
    <path d="M185 278 335 380 316 390 185 304Z" fill="#a91c20" />
  </>
);

const LEG = (
  <>
    <path d="M355 388 413 420.48 355 452.96 297 420.48Z" fill="#3b332c" />
    <path d="M297 420.48 355 452.96 355 524.96 297 492.48Z" fill="#17120f" />
    <path d="M355 452.96 413 420.48 413 492.48 355 524.96Z" fill="#272019" />
    <path d="M318 515 382 550.84 318 586.68 254 550.84Z" fill="#3b332c" />
    <path d="M254 550.84 318 586.68 318 661.68 254 625.84Z" fill="#17120f" />
    <path d="M318 586.68 382 550.84 382 625.84 318 661.68Z" fill="#272019" />
  </>
);

const FANG = (
  <>
    <path d="M322 280 398 312 390 330 345 328Z" fill="#f4eedf" />
    <path d="M400 384 426 390 414 428Z" fill="#f4eedf" />
  </>
);

export function BatMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 890 710" width="24" height="19" aria-hidden="true" focusable="false">
      {EAR}
      <g transform={MIRROR}>{EAR}</g>
      <path d="M445 142 606 232.16 445 322.32 284 232.16Z" fill="#3b332c" />
      <path d="M284 232.16 445 322.32 445 472.32 284 382.16Z" fill="#17120f" />
      <path d="M445 322.32 606 232.16 606 382.16 445 472.32Z" fill="#272019" />
      <path d="M445 82 528 128.48 445 174.96 362 128.48Z" fill="#3b332c" />
      <path d="M362 128.48 445 174.96 445 261.96 362 215.48Z" fill="#17120f" />
      <path d="M445 174.96 528 128.48 528 215.48 445 261.96Z" fill="#272019" />
      {WING}
      <g transform={MIRROR}>{WING}</g>
      {LEG}
      <g transform={MIRROR}>{LEG}</g>
      <path d="M445 545 509 580.84 445 616.68 381 580.84Z" fill="#3b332c" />
      <path d="M381 580.84 445 616.68 445 691.68 381 655.84Z" fill="#17120f" />
      <path d="M445 616.68 509 580.84 509 655.84 445 691.68Z" fill="#272019" />
      <path d="M445 440 507 474.72 445 509.44 383 474.72Z" fill="#3b332c" />
      <path d="M383 474.72 445 509.44 445 579.44 383 544.72Z" fill="#17120f" />
      <path d="M445 509.44 507 474.72 507 544.72 445 579.44Z" fill="#272019" />
      {FANG}
      <g transform={MIRROR}>{FANG}</g>
      <path d="M445 318 489 342.64 445 367.28 401 342.64Z" fill="#3b332c" />
      <path d="M401 342.64 445 367.28 445 395.28 401 370.64Z" fill="#272019" />
      <path d="M445 367.28 489 342.64 489 370.64 445 395.28Z" fill="#17120f" />
    </svg>
  );
}
