const paths = {
  expand: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  shrink: 'M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  grip: 'M8 6h1m6 0h1M8 12h1m6 0h1M8 18h1m6 0h1',
  plus: 'M5 12h14M12 5v14',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  settings: 'M3 6h4m4 0h10M3 18h10m4 0h4M7 3h4v6H7zM13 15h4v6h-4z',
  changed: 'M3 4v6h6M4 10a9 9 0 1 1 2 8M12 7v5l4 2',
  devices: 'M4 5h16v12H4zM2 20h20',
  copy: 'M8 8h12v13H8zM4 16V3h12',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3',
  offline: 'M3 3l18 18M6 7a6 6 0 0 0 1 11h8M10 5a7 7 0 0 1 8 5 4 4 0 0 1 3 6',
  deadline: 'M12 2 22 12 12 22 2 12ZM12 8v5m0 3v.1',
  routine: 'M4 9a8 8 0 1 1 0 6M4 4v5h5M9 12l2 2 4-4',
  next: 'M3 12l4 4L19 4 M9 18l2 2 11-11',
  timeline: 'M3 5h11v3H3z M9 11h12v3H9z M5 17h9v3H5z',
  inbox: 'M3 14l3-9h12l3 9v5H3z M3 14h5l2 3h4l2-3h5',
  lists: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
  types: 'M3 3h10l8 8-10 10-8-8z M8 7h.1v.1H8z',
  areas: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  tree: 'M3 3h6v6H3z M14 9h7v5h-7z M14 17h7v5h-7z M6 9v10h8 M6 11h8',
  folder: 'M2 7V5h7l2 2h11v12H2z M2 10h20',
  toggle: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 3v18M15 4v16m3-13v10',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M6 6l12 12M6 18 18 6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  pen: 'M4 15 16 3l5 5L9 20l-6 1z M13 6l5 5',
  send: 'M20 5v10H4m6-6-6 6 6 6',
  task: 'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3z',
  check: 'M7 12l3 3 7-7',
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  date: 'M3 6h18v15H3zM7 3v6M17 3v6M3 11h18',
  idea: 'M9 17c0-4-4-3-4-8a7 7 0 0 1 14 0c0 5-4 4-4 8z M10 21h4',
  fact: 'M4 3h12l4 4v14H4zM8 11h8m-8 5h6',
  link: 'M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2M8 16l8-8',
  keepsake: 'M12 21 4 13C-3 5 8 0 12 7c4-7 15-2 8 6z',
  repeat: 'M3 11V9q0-3 3-3h14m-4-4 4 4-4 4M21 13v2q0 3-3 3H4m4-4-4 4 4 4',
  flag: 'M5 22V3l7 1 8-1v11l-8 1-7-1',
  slip: 'M4 5v6h6M4 11a9 9 0 1 1 2 7M12 7v6l3 2',
  right: 'M9 5l7 7-7 7',
  left: 'M15 5l-7 7 7 7',
  open: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v6l4 2',
  stack: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
};

export function Icon({ name }: { name: string }) {
  const path = name === 'done' ? paths.task + paths.check : Object.hasOwn(paths, name) ? paths[name as keyof typeof paths] : paths.folder;
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}
export function Landscape() {
  return (
    <svg className="land" aria-hidden="true" viewBox="0 0 350 70" fill="none" stroke="currentColor">
      <circle cx="216" cy="33" r="17" fill="currentColor" opacity=".13" />
      <path
        opacity=".4"
        d="M199 33a17 17 0 0 1 34 0 M0 70 75 54 108 39 136 46 182 23 231 45 269 16 287 25 305 19 350 39 M93 70 145 54 191 49 216 36 242 43 270 30 305 48 350 32"
      />
      <path opacity=".26" fill="currentColor" d="M25 72 101 60 142 63 188 47 216 52 260 41 282 48 328 26 350 31V72Z" />
      <path opacity=".65" d="M152 70 230 56 257 60 292 46 320 52 350 41 M210 70 264 65 295 54 323 58 350 50 M278 70 303 61 329 64 350 58" />
    </svg>
  );
}
