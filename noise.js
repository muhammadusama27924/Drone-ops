/* Cheap 2D value noise used for terrain shapes. */
/* ------------------------------------------------------------------------
 * 2D value-noise fbm, used for the terrain heightmap (separate generator
 * from the 1D wind noise further down, which needs different statistics).
 * ---------------------------------------------------------------------- */
export const hash2 = (x, y) => { const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return v - Math.floor(v); };
export function noise2(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
    return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}
export function fbm2(x, y) {
    return noise2(x * 0.018, y * 0.018) * 0.55 + noise2(x * 0.05 + 41, y * 0.05 + 17) * 0.3
        + noise2(x * 0.13 + 7, y * 0.13 + 91) * 0.15;
}
//# sourceMappingURL=noise.js.map