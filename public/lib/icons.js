// Tiny inline-SVG icon set. No external font, no icon library, no build step
// -- just hand-authored shapes drawn at render time via the SVG DOM API
// (createElementNS), which is the same "never touch innerHTML" discipline
// the rest of the app follows. Every icon is decorative (aria-hidden) and is
// always paired with a visible text label wherever it appears -- icons here
// are reinforcement, never the only signal (see the brief's colour-is-not-
// the-only-carrier rule).

const NS = 'http://www.w3.org/2000/svg';

function make(tag, attrs) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

const STROKE = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };

// Each builder returns an array of child specs: [tag, attrs]. Kept as small
// primitive shapes (line/circle/polyline/rect) rather than single long path
// strings -- easier to author correctly by hand and easier to verify.
const BUILDERS = {
  home: () => [
    ['polyline', { points: '4,11 12,4 20,11', ...STROKE }],
    ['path', { d: 'M6 10.5V19a1 1 0 0 0 1 1h3v-5h4v5h3a1 1 0 0 0 1-1v-8.5', ...STROKE }],
  ],
  dashboard: () => [
    ['line', { x1: '5', y1: '19', x2: '5', y2: '11', ...STROKE }],
    ['line', { x1: '12', y1: '19', x2: '12', y2: '5', ...STROKE }],
    ['line', { x1: '19', y1: '19', x2: '19', y2: '14', ...STROKE }],
  ],
  browse: () => [
    ['path', { d: 'M12 6c-1.7-1.3-4-2-7-2v13c3 0 5.3.7 7 2', ...STROKE }],
    ['path', { d: 'M12 6c1.7-1.3 4-2 7-2v13c-3 0-5.3.7-7 2', ...STROKE }],
    ['line', { x1: '12', y1: '6', x2: '12', y2: '19', ...STROKE }],
  ],
  flag: () => [
    ['line', { x1: '6', y1: '21', x2: '6', y2: '4', ...STROKE }],
    ['path', { d: 'M6 4h11l-2.6 3.5L17 11H6', ...STROKE }],
  ],
  settings: () => [
    ['circle', { cx: '12', cy: '12', r: '3', ...STROKE }],
    ['line', { x1: '12', y1: '2.5', x2: '12', y2: '5.5', ...STROKE }],
    ['line', { x1: '12', y1: '18.5', x2: '12', y2: '21.5', ...STROKE }],
    ['line', { x1: '2.5', y1: '12', x2: '5.5', y2: '12', ...STROKE }],
    ['line', { x1: '18.5', y1: '12', x2: '21.5', y2: '12', ...STROKE }],
    ['line', { x1: '5.1', y1: '5.1', x2: '7.2', y2: '7.2', ...STROKE }],
    ['line', { x1: '16.8', y1: '16.8', x2: '18.9', y2: '18.9', ...STROKE }],
    ['line', { x1: '5.1', y1: '18.9', x2: '7.2', y2: '16.8', ...STROKE }],
    ['line', { x1: '16.8', y1: '7.2', x2: '18.9', y2: '5.1', ...STROKE }],
  ],
  alert: () => [
    ['polygon', { points: '12,3 22,20 2,20', ...STROKE, 'stroke-linejoin': 'round' }],
    ['line', { x1: '12', y1: '9.5', x2: '12', y2: '14', ...STROKE }],
    ['circle', { cx: '12', cy: '17', r: '0.9', fill: 'currentColor', stroke: 'none' }],
  ],
};

export function icon(name, { size = 18, className } = {}) {
  const build = BUILDERS[name];
  if (!build) return null;
  const svg = make('svg', {
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    'aria-hidden': 'true',
    focusable: 'false',
    class: className ? `icon icon-${name} ${className}` : `icon icon-${name}`,
  });
  build().forEach(([tag, attrs]) => svg.appendChild(make(tag, attrs)));
  return svg;
}
