/**
 * The fixed ambient field behind everything — the calm violet glow that makes glass panels read
 * as glass instead of flat tinted rectangles. Never intercepts clicks (see `.app-bg` in index.css).
 */
export function AppBackground(): React.JSX.Element {
  return <div className="app-bg" aria-hidden="true" />;
}
