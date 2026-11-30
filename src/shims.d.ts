/* Type stand-ins for the libraries the page loads from a CDN (see the importmap in the HTML).
 * If you later `npm install three @types/three`, delete the three lines for 'three' to get real type checking. */
declare module 'three';
declare module 'three/addons/controls/OrbitControls.js';
declare module 'three/addons/postprocessing/EffectComposer.js';
declare module 'three/addons/postprocessing/RenderPass.js';
declare module 'three/addons/postprocessing/ShaderPass.js';
declare module 'three/addons/loaders/GLTFLoader.js';
declare module 'three/addons/loaders/RGBELoader.js';
declare module 'rapier';

interface Window { isFlying: boolean; }
