const paths = {
  paperclip:
    '<path d="M20 11 11 20a6 6 0 0 1-8-9l9-9a4.5 4.5 0 0 1 6 6l-9 9a2.3 2.3 0 0 1-3-3l8-8" />',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />',
  send: '<path d="M21 3 10.5 13.5" /><path d="M21 3 14.5 21l-4-7.5L3 9.5 21 3z" />',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" />',
  plus: '<path d="M12 5v14M5 12h14" />',
  search: '<circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.4-4.4" />',
  chat: '<path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5z" />',
  tasks:
    '<path d="M11 6.5h9M11 12h9M11 17.5h9" /><path d="m4 6.5 1.5 1.5L8 5.5M4 12l1.5 1.5L8 11M4 17.5 5.5 19 8 16.5" />',
  memory:
    '<path d="m12 3.5 8.5 4.5-8.5 4.5L3.5 8 12 3.5z" /><path d="m3.5 12.5 8.5 4.5 8.5-4.5" /><path d="m3.5 16.5 8.5 4.5 8.5-4.5" />',
  journal:
    '<rect x="5" y="3.5" width="14" height="17" rx="2" /><path d="M9 8.5h6M9 12h6M9 15.5h3.5" />',
  settings:
    '<path d="M9.7 3.8h4.6l.5 2.1c.5.2 1 .5 1.4.9l2.1-.4 2.3 4-1.5 1.5v1.7l1.5 1.5-2.3 4-2.1-.4c-.4.4-.9.7-1.4.9l-.5 2.1H9.7l-.5-2.1c-.5-.2-1-.5-1.4-.9l-2.1.4-2.3-4 1.5-1.5v-1.7l-1.5-1.5 2.3-4 2.1.4c.4-.4.9-.7 1.4-.9l.5-2.1z" /><circle cx="12" cy="12.5" r="3" />',
  miniWindow:
    '<path d="M9 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4" /><rect x="12" y="13" width="10" height="7" rx="1.5" /><path d="m6 8 4 4m-4 0h4V8" />',
  collapse: '<path d="M4 14h6v6M20 10h-6V4M14 10l6.5-6.5M3.5 20.5 10 14" />',
  expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5" />',
  trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 13h10l1-13M10 11v5.5M14 11v5.5" />',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z" /><path d="m13 7 4 4" />',
  close: '<path d="M6 6l12 12M18 6 6 18" />',
  back: '<path d="M15 5.5 8.5 12l6.5 6.5" />',
  pin: '<path d="M8 3h8v2l-1 1v5l4 4H5l4-4V6L8 5ZM12 15v7" />',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9.5 4.5v15" />',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 1 1 9.5 4.5a6 6 0 0 0 10 10z" />',
  sun: '<circle cx="12" cy="12" r="3.75" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4" />',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5" />',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />',
  alert: '<circle cx="12" cy="12" r="8.5" /><path d="M12 7.75v5M12 16.25v.01" />',
  shield:
    '<path d="M12 3.5 19 6.5v5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9v-5l7-3z" /><path d="m9 12 2.2 2.2L15.5 10" />',
  personal:
    '<path d="M12 3.5c.5 4.4 4.1 8 8.5 8.5-4.4.5-8 4.1-8.5 8.5-.5-4.4-4.1-8-8.5-8.5 4.4-.5 8-4.1 8.5-8.5z" />',
  info: '<circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.25M12 7.75v.01" />',
};
for (const [name, d] of Object.entries({
  package: "M12 2 3 7v10l9 5 9-5V7L12 2ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5V14",
  people:
    "M16 20v-2c0-3-3-5-7-5s-7 2-7 5v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 3a4 4 0 0 1 0 8m2 3q4 1 4 6",
  pause: "M8 5v14M16 5v14",
  fast: "m3 5 9 7-9 7V5Zm10 0 9 7-9 7V5Z",
  mention: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0m0-4v6c0 4 6 2 6-2a10 10 0 1 0-5 8",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  split: "M4 4h16v16H4zM14 4v16",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  sliders:
    "M3 7h4m4 0h10M3 17h10m4 0h4M9 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4m6 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  next: "m9 6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  up: "m6 15 6-6 6 6",
  star: "M12 3l2.8 5.8 6.4.9-4.6 4.5 1 6.4-5.6-3-5.6 3 1-6.4-4.6-4.5 6.4-.9z",
  folder: "M3 7V4h6l3 3h9v12H3zM3 10h18",
  table: "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
  book: "M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14q-4-2-8 0-4-2-8 0zM12 6v13",
  code: "m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18",
  help: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M9 9a3 3 0 1 1 4 2.9c-1 .4-1 1-1 2.1m0 3v.01",
  reset: "M3 11a9 9 0 1 1 2 7M3 5v6h6",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5",
  plug: "m8 9 7 7m-4-10 7 7m-1-4 4-4m-8 0 3-3M9 10l-3 3a4 4 0 0 0 5 6l4-4m-8 2-5 5",
  bars: "M4 20v-7m6 7V4m6 16V9m5 11H2",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  play: "M7 4l13 8-13 8z",
  history: "M4 8a9 9 0 1 1 0 8M4 3v5h5m3 0v5l3 2",
  pen: "m5 19 4-1L20 7l-4-4L5 14zm8-13 4 4",
  lock: "M6 10h12v10H6zM8 10V7a4 4 0 0 1 8 0v3M12 14v2",
  eye: "M2 12Q12-3 22 12 12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  person: "M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
}))
  paths[name] = '<path d="' + d + '"/>';
function icon(name) {
  return `<svg aria-hidden="true" class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 3.4 : 1.75}" stroke-linecap="round" stroke-linejoin="round">${paths[name] || paths.personal}</svg>`;
}
const tones = [
  ["#91eeff", "#4196ef", "#504ace", "#ebdfff", "#b19fff"],
  ["#adfffb", "#36c4cb", "#255fba", "#e2fffa", "#4f99dc"],
  ["#ffeac4", "#f59663", "#b44664", "#fff3cb", "#ed9e80"],
  ["#d8c8ff", "#9e79fe", "#5137ac", "#ffe8f8", "#ae82e4"],
  ["#d9eeab", "#75c99d", "#15837e", "#fff5a8", "#66bb94"],
  ["#fec6dc", "#eb7da5", "#92348a", "#ffeeec", "#dd96ef"],
  ["#ffed98", "#edb334", "#9c6220", "#fff6cb", "#ffd276"],
];
const art = tones.map(([a, b, c, d, e], i) => {
  const paths = [
    "M-2 61 Q33 17 109 25 L99 42 Q55 35 5 76Z",
    "M-4 28 C29 27 35 59 103 38 L107 49 Q56 70 0 38Z",
    "M0 50 Q38 39 60 50 T110 45 V62 Q85 78 51 62 T0 62Z",
    "M2 85 Q65 20 102 39 L105 44 Q68 40 11 94Z",
    "M-2 38 Q67 57 113 25 L101 40 Q70 72 0 47Z",
    "M13 88 Q31 43 107 16 L100 37 Q80 36 13 95Z",
    "M-5 30Q30 54 59 40T110 43V56Q69 45 38 66T0 53Z",
  ];
  const ring = i === 1 || i === 3;
  const r = ring ? 34 : 42,
    tilt = [-11, -24, 18, 30, -26, 5, 15][i];
  const img = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 110 110">
<defs>
<radialGradient id="s" cx="30%" cy="20%" r="83%"><stop stop-color="${a}"/><stop offset=".49" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></radialGradient>
<linearGradient id="shine" x1="0" y1="0" x2=".5" y2="1"><stop stop-color="#fff" stop-opacity=".7"/><stop offset=".45" stop-color="#fff" stop-opacity="0"/><stop offset=".82" stop-color="${c}" stop-opacity=".25"/><stop offset="1" stop-color="${e}"/></linearGradient>
<clipPath id="p"><circle cx="55" cy="55" r="${r}"/></clipPath>
<filter id="h"><feGaussianBlur stdDeviation="${i === 0 ? 5 : 1.8}"/></filter></defs>
<g transform="rotate(${tilt} 55 55)">
${ring ? `<ellipse cx="55" cy="55" rx="55" ry="15" fill="none" stroke="${e}" stroke-width="4"/>` : ""}
<circle cx="55" cy="55" r="${r}" fill="url(#s)"/>
<g clip-path="url(#p)">
<path d="${paths[i]}" fill="${d}" opacity=".93" filter="url(#h)"/>
<path d="${paths[i]}" transform="translate(0 17)" fill="${d}" opacity=".36" filter="url(#h)"/>
<path d="${paths[i]}" transform="translate(0 27)" fill="${d}" opacity=".23"/>
<circle cx="55" cy="55" r="${r}" fill="url(#shine)" stroke="white" stroke-opacity=".45" stroke-width="3"/>
</g>
${ring ? `<path d="M0 55a55 15 0 0 0 110 0" stroke="${e}" stroke-width="5" fill="none"/><path d="M2 57a53 13 0 0 0 106 0" stroke="${d}" stroke-width="2.6" fill="none"/>` : ""}
</g>
${i !== 0 ? `<circle cx="${i === 3 ? 15 : 90}" cy="17" r="5.5" fill="url(#s)"/>` : ""}
</svg>`;
  return "data:image/svg+xml," + encodeURIComponent(img);
});
function orb(id, size = 32) {
  return `<img class="orb" alt="" draggable="false" width="${size}" height="${size}" src="${art[id]}">`;
}
