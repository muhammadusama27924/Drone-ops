// Test helper: lets Node "load" the browser-only libraries (three, rapier) as empty stand-ins, so we can check that every import in js/ links.
export async function resolve(specifier, context, next) {
  if (specifier === 'three' || specifier === 'rapier' || specifier.startsWith('three/addons/')) return { url: new URL('./stubs.mjs', import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
