// GPU particle field. 3 morph targets (engine lattice / koni funnel / lab sphere) blended in the vertex shader;
// pointer is raycast onto the z=0 plane and repels particles. O(1) CPU per frame — all per-particle work on GPU.
import * as THREE from 'three';

const N = matchMedia('(max-width: 860px)').matches ? 7000 : 14000;

function targets() {
  const A = new Float32Array(N * 3), B = new Float32Array(N * 3), C = new Float32Array(N * 3), D = new Float32Array(N * 3), seed = new Float32Array(N);
  const side = Math.ceil(Math.cbrt(N));
  for (let i = 0; i < N; i++) {
    const r = Math.random; seed[i] = r();
    // 0: diffuse galaxy disc (talent graph)
    const a = r() * Math.PI * 2, rad = Math.pow(r(), 0.6) * 9, arm = Math.sin(a * 3 + rad * 0.6) * 0.8;
    A.set([Math.cos(a + arm * 0.2) * rad, (r() - 0.5) * 1.2 * (1 - rad / 10), Math.sin(a + arm * 0.2) * rad * 0.55], i * 3);
    // 1: lattice (structured dataset)
    const x = i % side, y = Math.floor(i / side) % side, z = Math.floor(i / side / side);
    B.set([(x / side - 0.5) * 12, (y / side - 0.5) * 7, (z / side - 0.5) * 6], i * 3);
    // 2: funnel (Koni)
    const t = r(), fa = r() * Math.PI * 2, fr = 0.3 + 5.5 * t * t;
    C.set([Math.cos(fa) * fr, (t - 0.5) * 9, Math.sin(fa) * fr * 0.6], i * 3);
    // 3: Fibonacci sphere (lab)
    const phi = Math.acos(1 - 2 * (i + 0.5) / N), th = Math.PI * (1 + Math.sqrt(5)) * i;
    D.set([Math.cos(th) * Math.sin(phi) * 4.5, Math.cos(phi) * 4.5, Math.sin(th) * Math.sin(phi) * 4.5], i * 3);
  }
  return { A, B, C, D, seed };
}

const vert = /* glsl */`
uniform float uTime, uFrom, uTo, uMix, uPx;
uniform vec3 uMouse;
attribute vec3 tA, tB, tC, tD; attribute float seed;
varying float vSeed, vGlow;
vec3 pick(float k){ return k < .5 ? tA : k < 1.5 ? tB : k < 2.5 ? tC : tD; }
// cheap divergence-ish flow: sum of rotated sines
vec3 flow(vec3 p, float t){ return vec3(sin(p.y*1.3+t), sin(p.z*1.1+t*1.3), sin(p.x*0.9+t*.7)) * .12; }
void main(){
  float e = smoothstep(0., 1., clamp(uMix * 1.25 - seed * .25, 0., 1.)); // staggered per-particle morph
  vec3 p = mix(pick(uFrom), pick(uTo), e);
  p += flow(p + seed * 6.28, uTime * .4);
  vec3 d = p - uMouse; float r = length(d.xy);
  float push = exp(-r * r * .9) * 1.6; p += normalize(d + 1e-4) * push;
  vGlow = push; vSeed = seed;
  vec4 mv = modelViewMatrix * vec4(p, 1.);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uPx * (.8 + seed * 1.4 + push * 3.) / -mv.z;
}`;
const frag = /* glsl */`
varying float vSeed, vGlow;
void main(){
  vec2 c = gl_PointCoord - .5; float d = dot(c, c); if (d > .25) discard;
  vec3 violet = vec3(.48,.36,1.), acid = vec3(.78,1.,.24), ink = vec3(.9);
  vec3 col = mix(mix(ink, violet, step(.72, vSeed)), acid, clamp(step(.94, vSeed) + vGlow, 0., 1.));
  gl_FragColor = vec4(col, (1. - d * 4.) * (.16 + .5 * vGlow));
}`;

export function mountField(canvas) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100); cam.position.set(0, 0, 14);
  const { A, B, C, D, seed } = targets(), g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(A, 3));
  for (const [k, v] of Object.entries({ tA: A, tB: B, tC: C, tD: D })) g.setAttribute(k, new THREE.BufferAttribute(v, 3));
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 20);
  const u = { uTime: { value: 0 }, uFrom: { value: 0 }, uTo: { value: 0 }, uMix: { value: 1 }, uPx: { value: 60 * renderer.getPixelRatio() }, uMouse: { value: new THREE.Vector3(99, 99, 0) } };
  const pts = new THREE.Points(g, new THREE.ShaderMaterial({ uniforms: u, vertexShader: vert, fragmentShader: frag, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  scene.add(pts);

  const ray = new THREE.Raycaster(), plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), ndc = new THREE.Vector2(), hit = new THREE.Vector3(), target = new THREE.Vector3(99, 99, 0);
  addEventListener('pointermove', (e) => { ndc.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1); ray.setFromCamera(ndc, cam); if (ray.ray.intersectPlane(plane, hit)) target.copy(hit); }, { passive: true });
  const resize = () => { renderer.setSize(innerWidth, innerHeight, false); cam.aspect = innerWidth / innerHeight; cam.updateProjectionMatrix(); pts.position.x = innerWidth > 860 ? 3.2 : 0; };
  addEventListener('resize', resize); resize();

  let visible = true, last = performance.now(), scrollT = 0;
  document.addEventListener('visibilitychange', () => { visible = !document.hidden; if (visible) { last = performance.now(); requestAnimationFrame(loop); } });
  addEventListener('scroll', () => { scrollT = scrollY / Math.max(1, document.body.scrollHeight - innerHeight); }, { passive: true });
  function loop(t) {
    if (!visible) return;
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    u.uTime.value += reduced ? 0 : dt;
    u.uMix.value = Math.min(1, u.uMix.value + dt * 0.7);
    u.uMouse.value.lerp(target, 1 - Math.exp(-dt * 8));
    pts.rotation.y += reduced ? 0 : dt * 0.04; pts.rotation.x = (scrollT - 0.5) * 0.5;
    renderer.render(scene, cam);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  return { morph(to) { if (to === u.uTo.value) return; u.uFrom.value = u.uTo.value; u.uTo.value = to; u.uMix.value = 0; } };
}
