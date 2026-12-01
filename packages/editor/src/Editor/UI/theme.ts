/**
 * A design token's value (see global.css), for what CSS doesn't style: canvas drawing, three.js and wavesurfer colours.
 * The fallback is for when no stylesheet applies, e.g. in tests
 */
export function themeColor(token: `--${string}`, fallback = 'transparent'): string {
  if (typeof getComputedStyle === 'undefined' || typeof document === 'undefined')
    return fallback
  return getComputedStyle(document.documentElement).getPropertyValue(token).trim() || fallback
}
