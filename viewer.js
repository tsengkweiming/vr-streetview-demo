import * as THREE from './vendor/three.module.js';
import { loadFrame, panoramaBackdrop, releaseFrame, setBlend, updateBackdrop, worldPosition } from './panorama.js';

const view = document.querySelector('#view');
const status = document.querySelector('#status');
const position = document.querySelector('#current');
const routes = document.querySelector('#routes');
const waypoints = document.querySelector('#waypoints');
const attribution = document.querySelector('#attribution');
const cardboardButton = document.querySelector('#cardboard');
const xrButton = document.querySelector('#webxr');
const root = new URL('./data/', import.meta.url);
const duration = 800;

function message(text = '') {
  status.textContent = text;
  status.hidden = !text;
}

function graphFrom(value) {
  const validVector = (vector) => Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite);
  if (value.schema_version !== 1 || value.rotation_convention !== 'mapillary_angle_axis_world_to_camera_radians' ||
      !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    throw new Error('導航圖格式不符');
  }
  const nodes = new Map();
  const adjacent = new Map();
  for (const node of value.nodes) {
    if (typeof node.id !== 'string' || nodes.has(node.id) || !validVector(node.enu) || !validVector(node.rotation)) {
      throw new Error('導航圖包含無效的節點');
    }
    nodes.set(node.id, node);
    adjacent.set(node.id, []);
  }
  for (const edge of value.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to) || edge.from === edge.to || !(edge.distance_m > 0)) {
      throw new Error('導航圖包含無效的路徑');
    }
    adjacent.get(edge.from).push({ node: nodes.get(edge.to), distance: edge.distance_m });
    adjacent.get(edge.to).push({ node: nodes.get(edge.from), distance: edge.distance_m });
  }
  if (!nodes.has(value.start_id)) throw new Error('導航圖缺少起點');
  return { ...value, nodes, adjacent };
}

function safeLink(text, href) {
  try {
    const address = new URL(href);
    if (address.protocol !== 'https:') return;
    const link = document.createElement('a');
    link.textContent = text;
    link.href = address.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    attribution.append(link);
  } catch {
    return;
  }
}

function idLabel(node) {
  return node.label ?? (/^sample-(\d+)$/.test(node.id) ? `測試點 ${node.id.slice(-1)}` : `全景 ${node.id}`);
}

async function start() {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
  } catch {
    throw new Error('此裝置無法啟用 WebGL 2');
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.6));
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local');
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute('aria-label', '街景畫面');
  view.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#182a30');
  const camera = new THREE.PerspectiveCamera(64, 1, 0.04, 180);
  const rig = new THREE.Group();
  rig.add(camera);
  scene.add(rig);
  const stereo = new THREE.StereoCamera();
  stereo.aspect = .5;
  const backdrop = panoramaBackdrop();
  scene.add(backdrop);

  const graphResponse = await fetch(new URL('graph.json', root));
  if (!graphResponse.ok) throw new Error('找不到街景資料包');
  const graph = graphFrom(await graphResponse.json());
  const cache = new Map();
  let active;
  let travel;
  let pending = false;
  let yaw = 0;
  let pitch = 0;
  let isCardboard = false;
  let pointer;
  let baseDeviceRotation;
  let baseViewRotation;
  const keys = new Set();
  const move = new THREE.Vector3();
  const lean = new THREE.Vector3();
  const screen = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const origin = new THREE.Vector3();
  const temporary = new THREE.Vector3();
  const yawAxis = new THREE.Vector3(0, 1, 0);
  const markers = [];
  let width = 1;
  let height = 1;
  let previousTime = performance.now();

  function read(node) {
    if (!cache.has(node.id)) {
      const frame = loadFrame(node, root).catch((error) => {
        if (cache.get(node.id) === frame) cache.delete(node.id);
        throw error;
      });
      cache.set(node.id, frame);
    }
    return cache.get(node.id);
  }

  function retainNeighborhood() {
    const nearby = graph.adjacent.get(active.node.id).map(({ node }) => node);
    const required = new Set([active.node.id, ...nearby.map(({ id }) => id)]);
    for (const [id, promise] of cache) {
      if (required.has(id)) continue;
      cache.delete(id);
      promise.then(releaseFrame, () => {});
    }
    for (const node of nearby) read(node).catch(() => {});
  }

  function refreshNavigation() {
    position.textContent = idLabel(active.node);
    attribution.replaceChildren(document.createTextNode(graph.attribution ?? ''));
    if (active.node.creator) {
      safeLink(active.node.creator, `https://www.mapillary.com/app/?username=${encodeURIComponent(active.node.creator)}`);
    }
    safeLink('影像來源', active.node.source_url);
    safeLink('授權', graph.license_url);
    routes.replaceChildren();
    waypoints.replaceChildren();
    markers.length = 0;
    for (const { node, distance } of graph.adjacent.get(active.node.id)) {
      const label = `${idLabel(node)} · ${distance.toFixed(1)} m`;
      const button = document.createElement('button');
      button.textContent = label;
      button.addEventListener('click', () => navigate(node));
      routes.append(button);
      const marker = document.createElement('button');
      marker.textContent = '•';
      marker.setAttribute('aria-label', `前往${label}`);
      marker.addEventListener('click', () => navigate(node));
      waypoints.append(marker);
      markers.push({ node, button: marker, location: worldPosition(node).add(new THREE.Vector3(0, -1.3, 0)) });
    }
  }

  function navigateFacing(viewpoint = camera) {
    viewpoint.getWorldDirection(direction);
    viewpoint.getWorldPosition(temporary);
    let best = .72;
    let node;
    for (const marker of markers) {
      const angle = screen.copy(marker.location).sub(temporary).normalize().dot(direction);
      if (angle > best) {
        best = angle;
        node = marker.node;
      }
    }
    if (node) navigate(node);
  }

  async function navigate(node) {
    if (pending || travel) return;
    pending = true;
    try {
      const frame = await read(node);
      scene.add(frame.mesh);
      travel = { frame, start: performance.now() };
      message();
    } catch (error) {
      message(error.message);
    } finally {
      pending = false;
    }
  }

  function fitViewport() {
    width = Math.max(1, view.clientWidth);
    height = Math.max(1, view.clientHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (!renderer.xr.isPresenting) renderer.setSize(width, height, false);
  }

  function orientDevice(event) {
    if (!isCardboard || event.alpha == null || event.beta == null || event.gamma == null) return;
    const { alpha, beta, gamma } = event;
    const deg = Math.PI / 180;
    const euler = new THREE.Euler(beta * deg, alpha * deg, -gamma * deg, 'YXZ');
    const device = new THREE.Quaternion().setFromEuler(euler)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2))
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1),
        -(window.screen.orientation?.angle ?? window.orientation ?? 0) * deg));
    if (!baseDeviceRotation) {
      baseDeviceRotation = device.clone().invert();
      baseViewRotation = camera.quaternion.clone();
    }
    camera.quaternion.copy(baseViewRotation).multiply(baseDeviceRotation).multiply(device);
  }

  renderer.domElement.addEventListener('pointerdown', (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    renderer.domElement.focus({ preventScroll: true });
    renderer.domElement.setPointerCapture(event.pointerId);
  });
  renderer.domElement.addEventListener('pointermove', (event) => {
    if (!pointer || isCardboard || renderer.xr.isPresenting) return;
    yaw -= (event.clientX - pointer.x) * .004;
    pitch = THREE.MathUtils.clamp(pitch - (event.clientY - pointer.y) * .004, -1.48, 1.48);
    pointer = { x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('lostpointercapture', () => { pointer = undefined; });
  renderer.domElement.addEventListener('pointerup', () => { if (isCardboard) navigateFacing(); });
  renderer.domElement.addEventListener('keydown', (event) => {
    if (/^Key[WASD]$/.test(event.code)) {
      keys.add(event.code);
      event.preventDefault();
    }
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => keys.clear());
  window.addEventListener('deviceorientation', orientDevice);
  new ResizeObserver(fitViewport).observe(view);

  cardboardButton.addEventListener('click', async () => {
    if (!isCardboard) {
      try {
        if (!window.DeviceOrientationEvent) throw new Error('裝置未提供方向感測器');
        if (typeof DeviceOrientationEvent.requestPermission === 'function' &&
            await DeviceOrientationEvent.requestPermission() !== 'granted') {
          throw new Error('需允許方向感測器才能啟用 Cardboard');
        }
        baseDeviceRotation = undefined;
        lean.set(0, 0, 0);
      } catch (error) {
        message(error.message);
        return;
      }
    }
    isCardboard = !isCardboard;
    document.body.classList.toggle('stereo', isCardboard);
    cardboardButton.textContent = isCardboard ? '離開 Cardboard' : 'Cardboard';
    cardboardButton.setAttribute('aria-pressed', String(isCardboard));
    fitViewport();
    message();
  });

  if (navigator.xr) {
    navigator.xr.isSessionSupported('immersive-vr').then((supported) => { xrButton.hidden = !supported; }).catch(() => {});
    xrButton.addEventListener('click', async () => {
      try {
        const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['bounded-floor'] });
        await renderer.xr.setSession(session);
      } catch (error) {
        message(error.message);
      }
    });
    renderer.xr.addEventListener('sessionend', fitViewport);
    for (let index = 0; index < 2; index += 1) {
      const controller = renderer.xr.getController(index);
      controller.addEventListener('select', () => navigateFacing(renderer.xr.getCamera()));
      rig.add(controller);
    }
  }

  active = await read(graph.nodes.get(graph.start_id));
  scene.add(active.mesh);
  const forward = active.direction;
  yaw = Math.atan2(-forward.x, -forward.z);
  pitch = Math.asin(forward.y);
  fitViewport();
  refreshNavigation();
  retainNeighborhood();
  message();

  renderer.setAnimationLoop((now) => {
    const dt = Math.min(.05, Math.max(0, (now - previousTime) / 1000));
    previousTime = now;
    worldPosition(active.node, origin);
    let other;
    let weight = 0;
    if (travel) {
      weight = Math.min(1, (now - travel.start) / duration);
      other = travel.frame;
      origin.lerp(worldPosition(other.node, temporary), weight);
      if (weight === 1) {
        active.mesh.removeFromParent();
        active = other;
        travel = undefined;
        other = undefined;
        weight = 0;
        refreshNavigation();
        retainNeighborhood();
      }
    }

    if (!renderer.xr.isPresenting && !isCardboard) {
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      move.set(Number(keys.has('KeyD')) - Number(keys.has('KeyA')), 0,
        Number(keys.has('KeyS')) - Number(keys.has('KeyW'))).clampLength(0, 1).multiplyScalar(travel ? 0 : .5);
      lean.lerp(move, Math.min(1, dt * 10));
      origin.add(temporary.copy(lean).applyAxisAngle(yawAxis, yaw));
    }
    rig.position.copy(origin);
    rig.updateMatrixWorld(true);
    setBlend(active, other, weight);
    if (other) setBlend(other, active, 1 - weight);
    updateBackdrop(backdrop, origin, active, other, weight);

    for (const marker of markers) {
      screen.copy(marker.location).project(camera);
      const visible = !travel && screen.z > -1 && screen.z < 1 && Math.abs(screen.x) < .95 && Math.abs(screen.y) < .92;
      marker.button.hidden = !visible;
      if (visible) {
        marker.button.style.left = `${(screen.x + 1) * 50}%`;
        marker.button.style.top = `${(1 - screen.y) * 50}%`;
      }
    }

    if (isCardboard && !renderer.xr.isPresenting) {
      stereo.update(camera);
      const middle = Math.floor(width / 2);
      renderer.setScissorTest(true);
      renderer.setScissor(0, 0, middle, height);
      renderer.setViewport(0, 0, middle, height);
      renderer.render(scene, stereo.cameraL);
      renderer.setScissor(middle, 0, width - middle, height);
      renderer.setViewport(middle, 0, width - middle, height);
      renderer.render(scene, stereo.cameraR);
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, width, height);
    } else {
      renderer.render(scene, camera);
    }
  });
}

start().catch((error) => {
  message(error.message);
  cardboardButton.disabled = true;
});
