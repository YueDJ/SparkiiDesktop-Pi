import type { CSSProperties } from 'react';
const paths: Record<string, string> = {
  radar: 'M4 12a8 8 0 1 0 8-8M4 12l6-6M12 4v4M4 12h4M12 12l7-7M16 5h3v3',
  search: 'M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM15 15l5 5',
  plus: 'M12 5v14M5 12h14', refresh: 'M20 7v5h-5M4 17v-5h5M6 8a7 7 0 0 1 12-2l2 2M4 16l2 2a7 7 0 0 0 12-2',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19 13a7 7 0 0 0 0-2l2-2-2-3-2 1a8 8 0 0 0-2-1L14 3h-4l-1 3a8 8 0 0 0-2 1L5 6 3 9l2 2a7 7 0 0 0 0 2l-2 2 2 3 2-1a8 8 0 0 0 2 1l1 3h4l1-3a8 8 0 0 0 2-1l2 1 2-3-2-2Z',
  chat: 'M4 5h16v11H9l-5 4V5Z', lock: 'M6 10h12v10H6V10ZM8 10V7a4 4 0 0 1 8 0v3',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 8 0 0 1 16 0',
  spark: 'm12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z',
  alert: 'M12 3 2 21h20L12 3ZM12 9v5M12 17v.1', check: 'm5 12 4 4L19 6',
  download: 'M12 3v12M7 10l5 5 5-5M4 20h16', doc: 'M6 3h8l4 4v14H6V3ZM14 3v5h4M9 12h6M9 16h6',
  paperclip: 'm8 13 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l9-9', external: 'M14 4h6v6M20 4l-9 9M18 13v7H4V6h7',
  arrow: 'm9 5 7 7-7 7', close: 'm6 6 12 12M18 6 6 18', edit: 'm4 20 4-1L20 7l-3-3L5 16l-1 4ZM14 7l3 3',
  trash: 'M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 11v6M14 11v6',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v5l3 2', target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
  moon: 'M20 15a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z', chevron: 'm8 10 4 4 4-4',
  eye: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Zm10 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  filter: 'M4 5h16l-6 7v6l-4 2v-8L4 5Z',
};
export function Icon({ name, size = 16, style }: { name: string; size?: number; style?: CSSProperties }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={style}><path d={paths[name] ?? paths.spark} /></svg>;
}
