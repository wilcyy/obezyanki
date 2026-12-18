import * as THREE from 'three';
import * as CANNON from 'cannon-es';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// Адрес задеплоенного WebSocket-сервера (Hugging Face Gradio Space, порт 7860 -> wss).
const WS_SERVER_URL = 'wss://wilcy-obezyanki-ws.hf.space';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const lerp = (from, to, amount) => from + (to - from) * amount;
const damp = (from, to, lambda, dt) => lerp(from, to, 1 - Math.exp(-lambda * dt));
const rand = (min, max) => min + Math.random() * (max - min);
const moveTowards = (from, to, maxDelta) => {
  if (Math.abs(to - from) <= maxDelta) return to;
  return from + Math.sign(to - from) * maxDelta;
};
const dampAngle = (from, to, lambda, dt) => {
  let delta = ((to - from + Math.PI) % TAU + TAU) % TAU - Math.PI;
  return from + delta * (1 - Math.exp(-lambda * dt));
};
const smoothstep = (min, max, value) => {
  const x = clamp((value - min) / (max - min), 0, 1);
  return x * x * (3 - 2 * x);
};

// Collision layers: the car must not be stopped by patrolling dummy bodies
// (hits are detected separately and send the dummy flying), while the player
// on foot still bumps into dummies, props and the parked car.
const GROUP = {
  WORLD: 1,
  PLAYER: 2,
  CAR: 4,
  NPC: 8,
  PROP: 16,
};

function setCollisionFilters(body, group, mask) {
  body.collisionFilterGroup = group;
  body.collisionFilterMask = mask;
  for (const shape of body.shapes) {
    shape.collisionFilterGroup = group;
    shape.collisionFilterMask = mask;
  }
}

function material(color, options = {}) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.92,
    metalness: 0,
    flatShading: false,
    ...options,
  });
}

const materials = new Map();
function sharedMaterial(color, options = {}) {
  const key = color + JSON.stringify(options);
  if (!materials.has(key)) materials.set(key, material(color, options));
  return materials.get(key);
}

function box(width, height, depth, mat, x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function roundedBox(width, height, depth, radius, mat, x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(
    new RoundedBoxGeometry(width, height, depth, 3, Math.min(radius, width / 2, height / 2, depth / 2)),
    mat,
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function cylinder(radiusTop, radiusBottom, height, segments, mat, x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments),
    mat,
  );
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function setShadow(object, cast = true, receive = true) {
  object.traverse((child) => {
    if (!child.isMesh) return;
    child.castShadow = cast;
    child.receiveShadow = receive;
  });
  return object;
}

// Maximum texture anisotropy is raised from the renderer capabilities as soon
// as the WebGL context exists; every procedural texture uses this value.
let maxAnisotropy = 16;
function crispTexture(texture) {
  if (!texture) return texture;
  texture.anisotropy = Math.min(16, maxAnisotropy || 16);
  texture.needsUpdate = true;
  return texture;
}

function canvasTexture(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  draw(context, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return crispTexture(texture);
}

function createGlowTexture() {
  return canvasTexture(128, 128, (context, width, height) => {
    const gradient = context.createRadialGradient(
      width / 2, height / 2, 0,
      width / 2, height / 2, width / 2,
    );
    gradient.addColorStop(0, 'rgba(255, 255, 235, 1)');
    gradient.addColorStop(0.18, 'rgba(255, 229, 161, 0.95)');
    gradient.addColorStop(0.48, 'rgba(255, 180, 94, 0.34)');
    gradient.addColorStop(1, 'rgba(255, 153, 63, 0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
  });
}

function createPavementTexture() {
  const texture = canvasTexture(512, 512, (context, width, height) => {
    context.fillStyle = '#b8b6ad';
    context.fillRect(0, 0, width, height);
    const tile = 128;
    for (let y = 0; y < height; y += tile) {
      for (let x = 0; x < width; x += tile) {
        const variation = (Math.random() - 0.5) * 8;
        context.fillStyle = `rgb(${182 + variation}, ${180 + variation}, ${171 + variation})`;
        context.fillRect(x + 2, y + 2, tile - 4, tile - 4);
        context.strokeStyle = 'rgba(116, 113, 103, 0.19)';
        context.lineWidth = 2;
        context.strokeRect(x + 1, y + 1, tile - 2, tile - 2);
      }
    }
    for (let i = 0; i < 1100; i += 1) {
      const alpha = Math.random() * 0.06;
      context.fillStyle = `rgba(75, 72, 63, ${alpha})`;
      context.fillRect(Math.random() * width, Math.random() * height, 2, 2);
    }
  });
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(5.2, 4.2);
  return texture;
}

function createGableRoofGeometry(width, depth, height) {
  const halfW = width / 2;
  const halfD = depth / 2;
  const vertices = new Float32Array([
    // front triangle
    -halfW, 0, halfD,
    halfW, 0, halfD,
    0, height, halfD,
    // back triangle
    halfW, 0, -halfD,
    -halfW, 0, -halfD,
    0, height, -halfD,
    // left slope
    -halfW, 0, halfD,
    0, height, halfD,
    0, height, -halfD,
    -halfW, 0, halfD,
    0, height, -halfD,
    -halfW, 0, -halfD,
    // right slope
    halfW, 0, -halfD,
    0, height, -halfD,
    0, height, halfD,
    halfW, 0, -halfD,
    0, height, halfD,
    halfW, 0, halfD,
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.computeVertexNormals();
  return geometry;
}

// ---------------------------------------------------------------------------
// Tiny procedural audio engine (no external assets)
// ---------------------------------------------------------------------------

class AudioEngine {
  constructor() {
    this.context = null;
    this.master = null;
    this.noiseBuffer = null;
    this.engineGain = null;
    this.engineOscillators = [];
    this.engineFilter = null;
    this.engineTarget = 0;
    this.engineSpeed = 0;
    this.muted = false;
    this.available = true;
  }

  init() {
    if (this.context) {
      if (this.context.state === 'suspended') this.context.resume();
      return;
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      this.available = false;
      return;
    }
    try {
      this.context = new AudioContextClass();
      this.master = this.context.createGain();
      this.master.gain.value = 0.65;
      this.master.connect(this.context.destination);
      this.noiseBuffer = this.createNoiseBuffer(1.2);
      this.startAmbient();
      this.startEngine();
    } catch (error) {
      this.available = false;
      console.warn('Audio unavailable', error);
    }
  }

  createNoiseBuffer(seconds) {
    const length = Math.floor(this.context.sampleRate * seconds);
    const buffer = this.context.createBuffer(1, length, this.context.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  startAmbient() {
    if (!this.context) return;
    const source = this.context.createBufferSource();
    source.buffer = this.noiseBuffer;
    source.loop = true;
    const filter = this.context.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 330;
    const gain = this.context.createGain();
    gain.gain.value = 0.018;
    source.connect(filter).connect(gain).connect(this.master);
    source.start();
  }

  startEngine() {
    if (!this.context) return;
    this.engineFilter = this.context.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 360;
    this.engineGain = this.context.createGain();
    this.engineGain.gain.value = 0;
    this.engineFilter.connect(this.engineGain).connect(this.master);

    const low = this.context.createOscillator();
    low.type = 'sawtooth';
    low.frequency.value = 38;
    const lowGain = this.context.createGain();
    lowGain.gain.value = 0.55;
    low.connect(lowGain).connect(this.engineFilter);

    const high = this.context.createOscillator();
    high.type = 'triangle';
    high.frequency.value = 76;
    const highGain = this.context.createGain();
    highGain.gain.value = 0.18;
    high.connect(highGain).connect(this.engineFilter);

    low.start();
    high.start();
    this.engineOscillators = [low, high];
  }

  noiseBurst(duration, volume, filterFrequency, filterType = 'lowpass') {
    if (!this.context || this.muted) return;
    const source = this.context.createBufferSource();
    source.buffer = this.noiseBuffer;
    const filter = this.context.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = filterFrequency;
    const gain = this.context.createGain();
    const now = this.context.currentTime;
    gain.gain.setValueAtTime(volume, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    source.connect(filter).connect(gain).connect(this.master);
    source.start(now);
    source.stop(now + duration + 0.03);
  }

  shoot() {
    if (!this.context || this.muted) return;
    this.noiseBurst(0.14, 0.28, 2800, 'bandpass');
    const now = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(145, now);
    oscillator.frequency.exponentialRampToValueAtTime(48, now + 0.1);
    const gain = this.context.createGain();
    gain.gain.setValueAtTime(0.22, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
    oscillator.connect(gain).connect(this.master);
    oscillator.start(now);
    oscillator.stop(now + 0.16);
  }

  hit(isHead = false) {
    if (!this.context || this.muted) return;
    const now = this.context.currentTime;
    const frequencies = isHead ? [1180, 1760] : [760, 1120];
    frequencies.forEach((frequency, index) => {
      const oscillator = this.context.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, now);
      oscillator.frequency.exponentialRampToValueAtTime(frequency * 0.82, now + 0.11);
      const gain = this.context.createGain();
      gain.gain.setValueAtTime(0.09 - index * 0.03, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.15);
      oscillator.connect(gain).connect(this.master);
      oscillator.start(now);
      oscillator.stop(now + 0.17);
    });
  }

  carHit() {
    if (!this.context || this.muted) return;
    this.noiseBurst(0.22, 0.22, 420, 'lowpass');
    const now = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    oscillator.type = 'triangle';
    oscillator.frequency.setValueAtTime(90, now);
    oscillator.frequency.exponentialRampToValueAtTime(42, now + 0.2);
    const gain = this.context.createGain();
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    oscillator.connect(gain).connect(this.master);
    oscillator.start(now);
    oscillator.stop(now + 0.24);
  }

  jump() {
    if (!this.context || this.muted) return;
    this.noiseBurst(0.08, 0.045, 620, 'bandpass');
  }

  setEngine(active, speed = 0) {
    this.engineTarget = active ? 0.05 : 0;
    this.engineSpeed = speed;
  }

  update(dt) {
    if (!this.context || !this.engineGain) return;
    this.engineGain.gain.setTargetAtTime(this.engineTarget, this.context.currentTime, 0.12);
    const normalized = clamp(this.engineSpeed / 24, 0, 1);
    this.engineFilter.frequency.setTargetAtTime(300 + normalized * 900, this.context.currentTime, 0.1);
    if (this.engineOscillators[0]) {
      this.engineOscillators[0].frequency.setTargetAtTime(34 + normalized * 55, this.context.currentTime, 0.12);
      this.engineOscillators[1].frequency.setTargetAtTime(68 + normalized * 110, this.context.currentTime, 0.12);
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.master) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 0.65, this.context.currentTime, 0.03);
    }
    return this.muted;
  }
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

class UI {
  constructor() {
    this.score = 0;
    this.lastScore = 0;
    this.hitTimer = 0;
    this.toastTimer = 0;
    this.scorePopTimer = 0;
    this.fireTimer = 0;
    this.el = {
      score: document.querySelector('#scoreValue'),
      scoreboard: document.querySelector('.scoreboard'),
      dummyCount: document.querySelector('#dummyCount'),
      reticle: document.querySelector('#reticle'),
      hitMarker: document.querySelector('#hitMarker'),
      scorePop: document.querySelector('#scorePop'),
      damagePops: document.querySelector('#damagePops'),
      interaction: document.querySelector('#interaction'),
      interactionText: document.querySelector('#interactionText'),
      toast: document.querySelector('#toast'),
      speedValue: document.querySelector('#speedValue'),
      speedFill: document.querySelector('#speedFill'),
      gearValue: document.querySelector('#gearValue'),
      overlay: document.querySelector('#overlay'),
      overlayTitle: document.querySelector('#overlayTitle'),
      overlayLead: document.querySelector('#overlayLead'),
      playButton: document.querySelector('#playButton'),
      playButtonText: document.querySelector('#playButtonText'),
      startFootnote: document.querySelector('#startFootnote'),
      loading: document.querySelector('#loading'),
      soundIndicator: document.querySelector('#soundIndicator'),
      missionText: document.querySelector('#missionText'),
      mainMenu: document.querySelector('#mainMenu'),
      crosshairPreview: document.querySelector('#crosshairPreview'),
      onlineStats: document.querySelector('#onlineStats'),
      onlineHp: document.querySelector('#onlineHp'),
      onlineFrags: document.querySelector('#onlineFrags'),
      onlineMode: document.querySelector('#onlineMode'),
      roomPanel: document.querySelector('#roomPanel'),
      roomCodeValue: document.querySelector('#roomCodeValue'),
      scoreboardPanel: document.querySelector('#scoreboardPanel'),
      scoreboardCount: document.querySelector('#scoreboardCount'),
      scoreboardMode: document.querySelector('#scoreboardMode'),
      scoreboardBody: document.querySelector('#scoreboardBody'),
      deathBanner: document.querySelector('#deathBanner'),
      deathKiller: document.querySelector('#deathKiller'),
      deathTimer: document.querySelector('#deathTimer'),
      lobbyStatus: document.querySelector('#lobbyStatus'),
      hotbar: document.querySelector('#hotbar'),
      weaponCard: document.querySelector('#weaponCard'),
      weaponName: document.querySelector('#weaponName'),
      weaponAmmo: document.querySelector('#weaponAmmo'),
    };
    this.promptVisible = false;
    this.overlayState = 'start';
    this.onOverlayOpen = null;
    this.damagePool = [];
    this.damageIndex = 0;
    for (let i = 0; i < 10; i += 1) {
      const element = document.createElement('span');
      element.className = 'damage-pop';
      this.el.damagePops.appendChild(element);
      this.damagePool.push({ element, timer: 0 });
    }
  }

  setScore(value, amount = 0) {
    this.score = value;
    this.el.score.textContent = String(value);
    this.el.scoreboard.classList.remove('bump');
    void this.el.scoreboard.offsetWidth;
    this.el.scoreboard.classList.add('bump');
    if (amount > 0) this.showScorePop(`+${amount}`);
  }

  setDummyCount(value) {
    this.el.dummyCount.textContent = String(value);
  }

  showScorePop(text) {
    this.el.scorePop.textContent = text;
    this.el.scorePop.classList.remove('show');
    void this.el.scorePop.offsetWidth;
    this.el.scorePop.classList.add('show');
    clearTimeout(this.scorePopTimer);
    this.scorePopTimer = window.setTimeout(() => {
      this.el.scorePop.classList.remove('show');
    }, 720);
  }

  showHit(isKill = false, isHead = false) {
    this.el.hitMarker.classList.toggle('kill', isKill);
    this.el.hitMarker.classList.toggle('head', isHead);
    this.el.hitMarker.classList.add('show');
    clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => {
      this.el.hitMarker.classList.remove('show');
    }, isKill || isHead ? 180 : 120);
  }

  showDamage(amount, isHead = false) {
    if (!amount) return;
    const item = this.damagePool[this.damageIndex % this.damagePool.length];
    this.damageIndex += 1;
    clearTimeout(item.timer);
    item.element.textContent = `-${Math.round(amount)}`;
    item.element.classList.toggle('head', isHead);
    item.element.style.left = `calc(50% + ${rand(-28, 28).toFixed(1)}px)`;
    item.element.style.top = `calc(50% + ${rand(10, 32).toFixed(1)}px)`;
    item.element.classList.remove('show');
    void item.element.offsetWidth;
    item.element.classList.add('show');
    item.timer = window.setTimeout(() => {
      item.element.classList.remove('show');
    }, 700);
  }

  fireFeedback() {
    this.el.reticle.classList.add('firing');
    clearTimeout(this.fireTimer);
    this.fireTimer = window.setTimeout(() => {
      this.el.reticle.classList.remove('firing');
    }, 70);
  }

  setPrompt(text = null) {
    if (text) {
      this.el.interactionText.textContent = text;
      this.el.interaction.classList.add('show');
      this.promptVisible = true;
    } else {
      this.el.interaction.classList.remove('show');
      this.promptVisible = false;
    }
  }

  showToast(text, duration = 2200) {
    this.el.toast.textContent = text;
    this.el.toast.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.el.toast.classList.remove('show');
    }, duration);
  }

  setSpeed(kmh, gear) {
    this.el.speedValue.textContent = String(Math.round(kmh));
    this.el.speedFill.style.width = `${clamp(kmh / 78, 0, 1) * 100}%`;
    this.el.gearValue.textContent = gear;
  }

  setCarMode(enabled) {
    document.body.classList.toggle('in-car', enabled);
    if (enabled) this.setPrompt(null);
  }

  setSoundMuted(muted) {
    this.el.soundIndicator.classList.toggle('muted', muted);
    this.el.soundIndicator.title = muted ? 'Звук выключен' : 'Звук включён';
  }

  setOverlay(mode) {
    this.overlayState = mode;
    this.el.overlay.classList.remove('hidden');
    document.body.classList.add('overlay-open');
    document.body.classList.remove('playing');
    if (mode === 'pause') {
      this.el.overlayTitle.innerHTML = 'Пауза<br/><em>во дворе</em>';
      this.el.overlayLead.textContent = 'Дворик никуда не денется. Болванчики тоже подождут.';
      this.el.playButtonText.textContent = 'Продолжить прогулку';
      this.el.startFootnote.innerHTML = 'Нажми кнопку, чтобы вернуть мышь. <kbd>ESC</kbd> — снова пауза. <span>Звук — <kbd>M</kbd>.</span>';
    } else {
      this.el.overlayTitle.innerHTML = 'Ебаные<br/><em>обезьяны</em>';
      this.el.overlayLead.textContent = 'Песочница для тулева с кентами: ставь фотки на лицо и одежду, зажимай с калаша и не ной про пинг.';
      this.el.playButtonText.textContent = 'Войти во дворик';
      this.el.startFootnote.innerHTML = 'Нажми кнопку, чтобы захватить мышь. <kbd>ESC</kbd> — пауза. <span>Звук можно выключить клавишей <kbd>M</kbd>.</span>';
    }
    if (typeof this.onOverlayOpen === 'function') this.onOverlayOpen(mode);
  }

  hideOverlay() {
    this.el.overlay.classList.add('hidden');
    document.body.classList.remove('overlay-open');
  }

  hideLoading() {
    this.el.loading.classList.add('hidden');
  }

  setMission(text) {
    this.el.missionText.textContent = text;
  }

  // ---- v1.0 layer ---------------------------------------------------------

  setMainMenu(visible) {
    this.el.mainMenu.classList.toggle('hidden', !visible);
    document.body.classList.toggle('in-main-menu', visible);
  }

  setLobbyStatus(text, isError = false) {
    const element = this.el.lobbyStatus;
    if (!element) return;
    element.textContent = text || '';
    element.classList.toggle('show', Boolean(text));
    element.classList.toggle('is-error', Boolean(isError));
  }

  showRoom(code) {
    if (this.el.roomCodeValue) this.el.roomCodeValue.textContent = code;
    if (this.el.roomPanel) this.el.roomPanel.classList.remove('hidden');
  }

  hideRoom() {
    if (this.el.roomPanel) this.el.roomPanel.classList.add('hidden');
  }

  setOnlineMode(active) {
    this.online = active;
    document.body.classList.toggle('online-mode', Boolean(active));
    if (this.el.onlineStats) this.el.onlineStats.classList.toggle('hidden', !active);
    if (this.el.scoreboardPanel && !active) this.el.scoreboardPanel.classList.add('hidden');
  }

  setOnlineStats(hp = 0, frags = 0) {
    if (this.el.onlineHp) this.el.onlineHp.textContent = String(Math.max(0, Math.round(hp)));
    if (this.el.onlineFrags) this.el.onlineFrags.textContent = String(frags);
  }

  setOnlineModeLabel(roomConfig = {}, team = null) {
    const mode = roomConfig.mode === 'TDM' ? 'TDM' : 'FFA';
    const map = roomConfig.map || 'Дворик';
    if (this.el.onlineMode) {
      this.el.onlineMode.textContent = mode === 'TDM'
        ? `TDM · ${team === 'red' ? 'Красные' : 'Синие'}`
        : 'FFA';
      this.el.onlineMode.classList.toggle('is-blue', mode === 'TDM' && team !== 'red');
      this.el.onlineMode.classList.toggle('is-red', mode === 'TDM' && team === 'red');
    }
    if (this.el.scoreboardMode) {
      this.el.scoreboardMode.textContent = `${mode} · ${map}`;
    }
  }

  isScoreboardVisible() {
    return Boolean(this.el.scoreboardPanel && !this.el.scoreboardPanel.classList.contains('hidden'));
  }

  setScoreboardVisible(visible) {
    if (!this.el.scoreboardPanel) return;
    this.el.scoreboardPanel.classList.toggle('hidden', !visible);
  }

  updateScoreboard(rows) {
    if (!this.el.scoreboardBody) return;
    const body = this.el.scoreboardBody;
    body.textContent = '';
    for (const row of rows) {
      const tr = document.createElement('tr');
      if (row.self) tr.classList.add('is-self');
      const name = document.createElement('td');
      name.textContent = row.team === 'blue'
        ? `${row.name} · синие`
        : row.team === 'red'
          ? `${row.name} · красные`
          : row.name;
      const frags = document.createElement('td');
      frags.textContent = String(row.frags);
      const deaths = document.createElement('td');
      deaths.textContent = String(row.deaths);
      tr.append(name, frags, deaths);
      body.appendChild(tr);
    }
    if (this.el.scoreboardCount) {
      const total = rows.length;
      const word = total === 1 ? 'игрок' : total >= 2 && total <= 4 ? 'игрока' : 'игроков';
      this.el.scoreboardCount.textContent = `${total} ${word}`;
    }
  }

  isSpectating() {
    return document.body.classList.contains('spectating');
  }

  setSpectating(active) {
    document.body.classList.toggle('spectating', active);
  }

  showDeathBanner(killerName) {
    if (!this.el.deathBanner) return;
    if (this.el.deathKiller) this.el.deathKiller.textContent = killerName || 'Противник';
    this.el.deathBanner.classList.remove('hidden');
  }

  hideDeathBanner() {
    if (this.el.deathBanner) this.el.deathBanner.classList.add('hidden');
  }

  updateDeathTimer(seconds) {
    if (this.el.deathTimer) this.el.deathTimer.textContent = `Респавн через ${seconds.toFixed(1)} с`;
  }

  setHotbarSlot(index) {
    if (this.el.weaponCard) this.el.weaponCard.classList.toggle('is-empty', index !== 0);
    if (this.el.weaponName) this.el.weaponName.textContent = index === 0 ? 'АК-47' : 'Пустые руки';
    if (this.el.weaponAmmo) this.el.weaponAmmo.style.display = index === 0 ? '' : 'none';
    if (!this.el.hotbar) return;
    const slots = this.el.hotbar.querySelectorAll('.hotbar-slot');
    slots.forEach((slot, slotIndex) => {
      const active = slotIndex === index;
      slot.classList.toggle('is-active', active);
      if (slotIndex === 0) {
        slot.classList.toggle('is-empty', index !== 0);
        slot.setAttribute('aria-label', index === 0 ? 'Слот 1: АК-47' : 'Слот 1: АК-47 (скрыт)');
      }
    });
  }

  isModalOpen() {
    const modals = document.querySelectorAll('.modal');
    for (const modal of modals) {
      if (!modal.classList.contains('hidden')) return true;
    }
    return false;
  }

  hideMainMenu() {
    this.setMainMenu(false);
  }

  applyCrosshair(settings) {
    const hex = crosshairHex(settings.color);
    const root = document.documentElement.style;
    root.setProperty('--ch-color', hex);
    root.setProperty('--ch-length', `${settings.length}px`);
    root.setProperty('--ch-thickness', `${settings.thickness}px`);
    root.setProperty('--ch-gap', `${settings.gap}px`);
    if (this.el.reticle) this.el.reticle.classList.toggle('no-dot', !settings.dot);
    if (this.el.crosshairPreview) {
      this.el.crosshairPreview.classList.toggle('no-dot', !settings.dot);
      this.el.crosshairPreview.style.setProperty('--ch-color', hex);
      this.el.crosshairPreview.style.setProperty('--ch-length', `${settings.length}px`);
      this.el.crosshairPreview.style.setProperty('--ch-thickness', `${settings.thickness}px`);
      this.el.crosshairPreview.style.setProperty('--ch-gap', `${settings.gap}px`);
    }
  }
}

// ---------------------------------------------------------------------------
// Effects: tracers, particles, casings, spawn rings
// ---------------------------------------------------------------------------

class Effects {
  constructor(scene) {
    this.scene = scene;
    this.glowTexture = createGlowTexture();
    this.tracers = [];
    this.particles = [];
    this.casings = [];
    this.rings = [];
    this.particleMaterials = {
      dust: material('#d8cfbb', { roughness: 1, transparent: true, opacity: 0.9 }),
      spark: material('#ffd58a', { emissive: '#b56a1c', emissiveIntensity: 0.45, roughness: 0.6 }),
      cream: material('#f2dcc0', { roughness: 0.9 }),
      robot: material('#b8c5b7', { roughness: 0.9 }),
      dark: material('#6f756d', { roughness: 0.9 }),
      brass: material('#d9ab62', { metalness: 0.55, roughness: 0.35 }),
    };
    this.initPools();
  }

  initPools() {
    const tracerGeometry = new THREE.CylinderGeometry(1, 1, 1, 4, 1, true);
    for (let i = 0; i < 18; i += 1) {
      const mesh = new THREE.Mesh(
        tracerGeometry,
        new THREE.MeshBasicMaterial({
          color: 0xffe4ae,
          transparent: true,
          opacity: 0,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.tracers.push({ mesh, life: 0, maxLife: 0.08 });
    }

    const particleGeometry = new THREE.TetrahedronGeometry(0.055, 0);
    for (let i = 0; i < 90; i += 1) {
      const mesh = new THREE.Mesh(particleGeometry, this.particleMaterials.dust);
      mesh.visible = false;
      mesh.castShadow = false;
      this.scene.add(mesh);
      this.particles.push({
        mesh,
        velocity: new THREE.Vector3(),
        angular: new THREE.Vector3(),
        life: 0,
        maxLife: 1,
        gravity: 12,
        bounce: false,
      });
    }

    const casingGeometry = new THREE.CylinderGeometry(0.012, 0.015, 0.07, 5);
    for (let i = 0; i < 28; i += 1) {
      const mesh = new THREE.Mesh(casingGeometry, this.particleMaterials.brass);
      mesh.visible = false;
      mesh.castShadow = false;
      this.scene.add(mesh);
      this.casings.push({
        mesh,
        velocity: new THREE.Vector3(),
        angular: new THREE.Vector3(),
        life: 0,
        maxLife: 2.4,
        bounced: false,
      });
    }

    const ringGeometry = new THREE.RingGeometry(0.36, 0.43, 28);
    for (let i = 0; i < 8; i += 1) {
      const mesh = new THREE.Mesh(
        ringGeometry,
        new THREE.MeshBasicMaterial({
          color: 0xf1c686,
          transparent: true,
          opacity: 0,
          side: THREE.DoubleSide,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        }),
      );
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      this.scene.add(mesh);
      this.rings.push({ mesh, life: 0, maxLife: 0.7 });
    }
  }

  spawnTracer(start, end) {
    const tracer = this.tracers.find((item) => !item.mesh.visible) || this.tracers[0];
    const direction = new THREE.Vector3().subVectors(end, start);
    const length = direction.length();
    if (length < 0.001) return;
    direction.normalize();
    tracer.mesh.visible = true;
    tracer.mesh.position.copy(start).addScaledVector(direction, length / 2);
    tracer.mesh.quaternion.setFromUnitVectors(UP, direction);
    tracer.mesh.scale.set(rand(0.012, 0.022), length, rand(0.012, 0.022));
    tracer.mesh.material.opacity = 0.92;
    tracer.life = tracer.maxLife;
  }

  spawnParticles(position, normal, type = 'dust', count = 6, energy = 1) {
    const palette = type === 'spark'
      ? ['spark', 'cream', 'spark']
      : type === 'robot'
        ? ['robot', 'cream', 'dust', 'dark']
        : ['dust', 'cream', 'dust'];
    let spawned = 0;
    for (const particle of this.particles) {
      if (spawned >= count) break;
      if (particle.mesh.visible) continue;
      const materialKey = palette[Math.floor(Math.random() * palette.length)];
      particle.mesh.material = this.particleMaterials[materialKey];
      particle.mesh.visible = true;
      particle.mesh.position.copy(position);
      particle.mesh.rotation.set(rand(0, TAU), rand(0, TAU), rand(0, TAU));
      particle.baseScale = rand(0.55, 1.35);
      particle.mesh.scale.setScalar(particle.baseScale);
      particle.velocity.copy(normal).multiplyScalar(rand(0.6, 2.6) * energy);
      particle.velocity.x += rand(-1.7, 1.7) * energy;
      particle.velocity.y += rand(0.5, 2.5) * energy;
      particle.velocity.z += rand(-1.7, 1.7) * energy;
      particle.angular.set(rand(-9, 9), rand(-9, 9), rand(-9, 9));
      particle.life = rand(0.38, 0.8);
      particle.maxLife = particle.life;
      particle.gravity = rand(9, 15);
      particle.bounce = type !== 'spark';
      spawned += 1;
    }
  }

  spawnCasing(position, right, forward) {
    const casing = this.casings.find((item) => !item.mesh.visible) || this.casings[0];
    casing.mesh.visible = true;
    casing.mesh.scale.setScalar(1);
    casing.mesh.position.copy(position);
    casing.mesh.rotation.set(rand(0, TAU), rand(0, TAU), rand(0, TAU));
    casing.velocity.copy(right).multiplyScalar(rand(1.4, 2.8));
    casing.velocity.addScaledVector(forward, rand(-0.9, 0.2));
    casing.velocity.y += rand(1.3, 2.2);
    casing.angular.set(rand(-15, 15), rand(-15, 15), rand(-15, 15));
    casing.life = casing.maxLife;
    casing.bounced = false;
  }

  spawnRing(position, color = 0xf1c686, scale = 1) {
    const ring = this.rings.find((item) => !item.mesh.visible) || this.rings[0];
    ring.mesh.visible = true;
    ring.mesh.position.set(position.x, Math.max(0.04, position.y), position.z);
    ring.mesh.material.color.setHex(color);
    ring.mesh.material.opacity = 0.8;
    ring.mesh.scale.setScalar(scale);
    ring.life = ring.maxLife;
  }

  update(dt) {
    for (const tracer of this.tracers) {
      if (!tracer.mesh.visible) continue;
      tracer.life -= dt;
      const ratio = clamp(tracer.life / tracer.maxLife, 0, 1);
      tracer.mesh.material.opacity = ratio * 0.92;
      if (tracer.life <= 0) tracer.mesh.visible = false;
    }

    for (const particle of this.particles) {
      if (!particle.mesh.visible) continue;
      particle.life -= dt;
      if (particle.life <= 0) {
        particle.mesh.visible = false;
        continue;
      }
      particle.velocity.y -= particle.gravity * dt;
      particle.mesh.position.addScaledVector(particle.velocity, dt);
      particle.mesh.rotation.x += particle.angular.x * dt;
      particle.mesh.rotation.y += particle.angular.y * dt;
      particle.mesh.rotation.z += particle.angular.z * dt;
      if (particle.bounce && particle.mesh.position.y < 0.055) {
        particle.mesh.position.y = 0.055;
        particle.velocity.y *= -0.24;
        particle.velocity.x *= 0.7;
        particle.velocity.z *= 0.7;
      }
      const ratio = clamp(particle.life / particle.maxLife, 0, 1);
      particle.mesh.scale.setScalar(Math.max(0.01, ratio) * (particle.baseScale || 1));
    }

    for (const casing of this.casings) {
      if (!casing.mesh.visible) continue;
      casing.life -= dt;
      if (casing.life <= 0) {
        casing.mesh.visible = false;
        continue;
      }
      casing.velocity.y -= 15 * dt;
      casing.mesh.position.addScaledVector(casing.velocity, dt);
      casing.mesh.rotation.x += casing.angular.x * dt;
      casing.mesh.rotation.y += casing.angular.y * dt;
      casing.mesh.rotation.z += casing.angular.z * dt;
      if (casing.mesh.position.y < 0.04) {
        casing.mesh.position.y = 0.04;
        if (!casing.bounced) {
          casing.bounced = true;
          casing.velocity.y *= -0.38;
          casing.velocity.x *= 0.65;
          casing.velocity.z *= 0.65;
          casing.angular.multiplyScalar(0.6);
        } else {
          casing.velocity.set(0, 0, 0);
          casing.angular.set(0, 0, 0);
          casing.mesh.rotation.x = Math.PI / 2;
        }
      }
      if (casing.life < 0.4) {
        casing.mesh.scale.setScalar(clamp(casing.life / 0.4, 0, 1));
      } else {
        casing.mesh.scale.setScalar(1);
      }
    }

    for (const ring of this.rings) {
      if (!ring.mesh.visible) continue;
      ring.life -= dt;
      if (ring.life <= 0) {
        ring.mesh.visible = false;
        continue;
      }
      const progress = 1 - ring.life / ring.maxLife;
      ring.mesh.scale.setScalar(ring.mesh.scale.x + dt * 2.6);
      ring.mesh.material.opacity = (1 - progress) * 0.72;
    }
  }
}

// ---------------------------------------------------------------------------
// Unified fighter model (player + every bot share this exact rig)
// ---------------------------------------------------------------------------
//
// Local space: origin at the feet, character faces -Z. Clothes are plain
// single-colour modern pieces (hoodie, straight pants, sneakers); the head
// carries a dedicated flat face plate (`facePlate`) that a photo/texture can
// be mapped onto later without touching the rest of the model.

const FIGHTER_PALETTES = {
  // Player: dark graphite / blue.
  player: {
    top: '#33445e',
    topShade: '#273650',
    trim: '#a7b9cf',
    pants: '#222833',
    pantsShade: '#1b2029',
    shoe: '#ebe8e1',
    sole: '#f6f4ee',
    skin: '#e8b48f',
    mouth: '#b57865',
    hair: '#2a2623',
    eye: '#1b2029',
  },
  // Patrol bots: brick-red / terracotta family, slightly varied per bot.
  bots: [
    {
      top: '#b4553d', topShade: '#93412e', trim: '#f0dcc6',
      pants: '#35302e', pantsShade: '#2a2624', shoe: '#ece6dc', sole: '#f5f1e8',
      skin: '#e6b28d', mouth: '#b17662', hair: '#2e2622', eye: '#1e1c1d',
    },
    {
      top: '#aa4c36', topShade: '#8a3b29', trim: '#efd9c2',
      pants: '#332f2d', pantsShade: '#282423', shoe: '#e9e2d7', sole: '#f4efe6',
      skin: '#ddab88', mouth: '#a86f5c', hair: '#3a2c25', eye: '#1e1c1d',
    },
    {
      top: '#bb5c42', topShade: '#984631', trim: '#f2e0cc',
      pants: '#363130', pantsShade: '#2b2726', shoe: '#eee8de', sole: '#f6f2ea',
      skin: '#e9b995', mouth: '#b47a66', hair: '#272220', eye: '#1f1d1e',
    },
    {
      top: '#b0513a', topShade: '#8f3f2c', trim: '#f0dcc6',
      pants: '#34302f', pantsShade: '#292524', shoe: '#ebe4da', sole: '#f5f0e7',
      skin: '#d9a684', mouth: '#a56c5a', hair: '#33271f', eye: '#1e1c1d',
    },
    {
      top: '#a94a35', topShade: '#883a28', trim: '#eed8c0',
      pants: '#322e2c', pantsShade: '#272322', shoe: '#e8e1d6', sole: '#f3eee5',
      skin: '#e4af8b', mouth: '#ae735f', hair: '#2b2420', eye: '#1d1b1c',
    },
  ],
  // Immortal training dummy: neutral grey with orange trim.
  immortal: {
    top: '#8b929b',
    topShade: '#e08a3c',
    trim: '#f1b169',
    pants: '#3a3f47',
    pantsShade: '#2f333a',
    shoe: '#e9e7e2',
    sole: '#f3f1ec',
    skin: '#e3b28f',
    mouth: '#a97662',
    hair: '#4a4e55',
    eye: '#22262c',
  },
};

function createFighterRig(palette) {
  const mats = {
    top: material(palette.top, { roughness: 0.9 }),
    topShade: material(palette.topShade, { roughness: 0.92 }),
    trim: material(palette.trim, { roughness: 0.85 }),
    pants: material(palette.pants, { roughness: 0.92 }),
    pantsShade: material(palette.pantsShade, { roughness: 0.94 }),
    shoe: material(palette.shoe, { roughness: 0.82 }),
    sole: material(palette.sole, { roughness: 0.9 }),
    skin: material(palette.skin, { roughness: 0.84 }),
    hair: material(palette.hair, { roughness: 0.9 }),
    eye: material(palette.eye, { roughness: 0.42 }),
    mouth: material(palette.mouth, { roughness: 0.86 }),
    face: material(palette.skin, { roughness: 0.82, side: THREE.DoubleSide }),
  };
  mats.face.name = 'face-overlay';
  mats.outfit = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.88,
    metalness: 0,
    transparent: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mats.outfit.name = 'outfit-photo';

  const group = new THREE.Group();
  group.name = 'fighter';

  // Hips / seat of the straight pants.
  const hips = roundedBox(0.4, 0.22, 0.27, 0.075, mats.pants, 0, 0.97, 0);
  group.add(hips);

  // Torso: clean single-colour hoodie.
  const torsoGroup = new THREE.Group();
  torsoGroup.name = 'torso';
  torsoGroup.position.y = 1.24;
  group.add(torsoGroup);

  const torso = roundedBox(0.52, 0.52, 0.32, 0.13, mats.top, 0, 0.02, 0);
  torsoGroup.add(torso);
  // Ribbed hem, kangaroo pocket, hood draped on the back and a soft collar.
  const hem = roundedBox(0.475, 0.075, 0.3, 0.035, mats.topShade, 0, -0.232, 0);
  torsoGroup.add(hem);
  const pocket = roundedBox(0.3, 0.145, 0.05, 0.035, mats.topShade, 0, -0.085, -0.148);
  torsoGroup.add(pocket);
  // Flat print on the front of the hoodie for the uploaded outfit photo.
  // Sized to match the compressed photo aspect (320x204) and placed in front
  // of the kangaroo pocket so the full print stays visible below the arms.
  const outfitPlate = new THREE.Mesh(new THREE.PlaneGeometry(0.27, 0.172), mats.outfit);
  outfitPlate.name = 'outfitPlate';
  outfitPlate.position.set(0, -0.084, -0.176);
  outfitPlate.rotation.y = Math.PI;
  outfitPlate.visible = false;
  outfitPlate.castShadow = false;
  outfitPlate.receiveShadow = false;
  torsoGroup.add(outfitPlate);
  const hoodBack = roundedBox(0.34, 0.2, 0.15, 0.07, mats.topShade, 0, 0.245, 0.155);
  torsoGroup.add(hoodBack);
  const hoodCollar = new THREE.Mesh(
    new THREE.TorusGeometry(0.132, 0.048, 6, 14),
    mats.topShade,
  );
  hoodCollar.rotation.x = Math.PI / 2;
  hoodCollar.position.set(0, 0.3, 0.025);
  hoodCollar.scale.set(1, 0.92, 1);
  hoodCollar.castShadow = true;
  torsoGroup.add(hoodCollar);
  const neck = cylinder(0.075, 0.085, 0.13, 10, mats.skin, 0, 0.35, 0.008);
  torsoGroup.add(neck);

  // Head: neat rounded block with a flat front face plate.
  const headGroup = new THREE.Group();
  headGroup.name = 'head';
  headGroup.position.set(0, 1.7, 0);
  group.add(headGroup);

  const headW = 0.3;
  const headH = 0.33;
  const headD = 0.29;
  const skull = roundedBox(headW, headH, headD, 0.06, mats.skin, 0, 0, 0);
  headGroup.add(skull);

  // Flat, double-sided plate on the front of the head. Assign a texture/map to
  // `facePlate.material` later to show any picture on the face.
  const facePlate = new THREE.Mesh(new THREE.PlaneGeometry(0.235, 0.255), mats.face);
  facePlate.name = 'facePlate';
  facePlate.userData.facePlate = true;
  facePlate.rotation.y = Math.PI;
  facePlate.position.set(0, -0.008, -headD / 2 - 0.003);
  headGroup.add(facePlate);

  const eyeZ = -headD / 2 - 0.012;
  const eyes = [];
  const brows = [];
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(new THREE.CapsuleGeometry(0.023, 0.028, 4, 10), mats.eye);
    eye.position.set(side * 0.062, 0.028, eyeZ);
    eye.scale.z = 0.34;
    headGroup.add(eye);
    eyes.push(eye);
    const brow = roundedBox(0.056, 0.015, 0.014, 0.006, mats.hair, side * 0.062, 0.088, eyeZ + 0.004);
    brow.rotation.z = side * 0.09;
    brow.userData.baseZ = brow.rotation.z;
    brow.userData.baseY = brow.position.y;
    brow.userData.side = side;
    headGroup.add(brow);
    brows.push(brow);
    const ear = roundedBox(0.034, 0.08, 0.062, 0.015, mats.skin, side * (headW / 2 + 0.006), 0, 0.012);
    headGroup.add(ear);
  }
  const mouth = roundedBox(0.052, 0.015, 0.012, 0.006, mats.mouth, 0, -0.086, eyeZ + 0.005);
  headGroup.add(mouth);
  // Dark visor for the "cool" face style (hidden by default).
  const visor = roundedBox(0.24, 0.062, 0.03, 0.022, mats.eye, 0, 0.03, eyeZ - 0.002);
  visor.visible = false;
  headGroup.add(visor);
  const face = { eyes, brows, mouth, visor, mouthBaseY: mouth.position.y };

  // Clean short crop instead of the old cap.
  const hairTop = roundedBox(0.315, 0.115, 0.3, 0.055, mats.hair, 0, 0.15, 0.012);
  headGroup.add(hairTop);
  const hairBack = roundedBox(0.305, 0.2, 0.09, 0.04, mats.hair, 0, 0.05, 0.12);
  headGroup.add(hairBack);

  // Arms keep the original shoulder / elbow / hand offsets so both hands
  // hold the AK-47 in exactly the same spots.
  const arms = [];
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.31, 1.45, 0);
    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.22, 3, 8), mats.top);
    upper.position.y = -0.17;
    pivot.add(upper);
    const band = cylinder(0.083, 0.083, 0.05, 10, mats.topShade, 0, -0.315, 0);
    pivot.add(band);
    const elbow = new THREE.Group();
    elbow.position.y = -0.34;
    pivot.add(elbow);
    const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.063, 0.17, 3, 8), mats.top);
    forearm.position.y = -0.13;
    elbow.add(forearm);
    const cuff = cylinder(0.066, 0.066, 0.05, 10, mats.topShade, 0, -0.235, 0);
    elbow.add(cuff);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.074, 8, 6), mats.skin);
    hand.position.y = -0.31;
    hand.scale.set(0.92, 1.08, 0.86);
    elbow.add(hand);
    pivot.rotation.z = side * -0.12;
    group.add(pivot);
    arms.push({ pivot, shoulder: pivot, elbow, hand, side });
  }

  // Legs: straight pants and clean sneakers.
  const legs = [];
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.125, 0.9, 0);
    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.096, 0.2, 3, 8), mats.pants);
    upper.position.y = -0.185;
    pivot.add(upper);
    const knee = new THREE.Group();
    knee.position.y = -0.39;
    pivot.add(knee);
    const lower = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.19, 3, 8), mats.pants);
    lower.position.y = -0.175;
    knee.add(lower);
    const pantCuff = cylinder(0.094, 0.1, 0.075, 9, mats.pantsShade, 0, -0.325, 0);
    knee.add(pantCuff);
    const shoe = roundedBox(0.17, 0.12, 0.3, 0.055, mats.shoe, 0, -0.4, -0.06);
    knee.add(shoe);
    const sole = roundedBox(0.182, 0.045, 0.32, 0.02, mats.sole, 0, -0.467, -0.063);
    knee.add(sole);
    const toeCap = roundedBox(0.156, 0.07, 0.085, 0.03, mats.trim, 0, -0.413, -0.185);
    knee.add(toeCap);
    group.add(pivot);
    legs.push({ pivot, hip: pivot, knee, side });
  }

  return { group, torsoGroup, headGroup, facePlate, outfitPlate, face, arms, legs, materials: mats };
}

// ---------------------------------------------------------------------------
// Looks: hoodie / pants colours, face styles, uploaded face photo, nickname
// ---------------------------------------------------------------------------

const LOOK = {
  hoodies: [
    { name: 'Графит', color: '#33445e' },
    { name: 'Терракот', color: '#b4553d' },
    { name: 'Шалфей', color: '#5d7b63' },
    { name: 'Песок', color: '#c9a876' },
    { name: 'Слива', color: '#5a4668' },
    { name: 'Молоко', color: '#e7e0d2' },
    { name: 'Небо', color: '#5b86a8' },
    { name: 'Вишня', color: '#8f2f40' },
  ],
  pants: [
    { name: 'Тёмные', color: '#222833' },
    { name: 'Графит', color: '#3a3f47' },
    { name: 'Хаки', color: '#5d5a44' },
    { name: 'Джинса', color: '#3f5670' },
    { name: 'Коричневые', color: '#5b4334' },
    { name: 'Светлые', color: '#b9b3a3' },
  ],
  faces: [
    { id: 'classic', name: 'Классика' },
    { id: 'smile', name: 'Улыбка' },
    { id: 'serious', name: 'Серьёзный' },
    { id: 'wide', name: 'Удивление' },
    { id: 'cool', name: 'Крутой' },
  ],
};

function shadeColor(hex, amount) {
  const color = new THREE.Color(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  color.getHSL(hsl);
  color.setHSL(hsl.h, hsl.s, clamp(hsl.l + amount, 0.02, 0.97));
  return `#${color.getHexString()}`;
}

function defaultLook() {
  return {
    nickname: `Игрок${Math.floor(100 + Math.random() * 900)}`,
    hoodie: 0,
    pants: 0,
    face: 'classic',
    photo: null,
    outfit: null,
    weapon: 'standard',
  };
}

function sanitizeLook(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const hoodie = Number.isInteger(source.hoodie) ? clamp(source.hoodie, 0, LOOK.hoodies.length - 1) : 0;
  const pants = Number.isInteger(source.pants) ? clamp(source.pants, 0, LOOK.pants.length - 1) : 0;
  const face = LOOK.faces.some((item) => item.id === source.face) || source.face === 'photo'
    ? source.face
    : 'classic';
  const nickname = String(source.nickname || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 16) || 'Игрок';
  const photo = typeof source.photo === 'string' && source.photo.startsWith('data:image/') ? source.photo : null;
  const outfit = typeof source.outfit === 'string' && source.outfit.startsWith('data:image/') ? source.outfit : null;
  const safeFace = face === 'photo' && !photo ? 'classic' : face;
  const weapon = source.weapon === 'ak47' ? 'ak47' : 'standard';
  return { nickname, hoodie, pants, face: safeFace, photo, outfit, weapon };
}

function isPhotoTextureReady(dataUrl) {
  return Boolean(dataUrl && photoTextureCache.get(dataUrl));
}

const photoTextureCache = new Map();
function getPhotoTexture(dataUrl) {
  if (!dataUrl) return null;
  if (photoTextureCache.has(dataUrl)) return photoTextureCache.get(dataUrl);
  const image = new Image();
  image.onload = () => {
    const texture = new THREE.Texture(image);
    texture.colorSpace = THREE.SRGBColorSpace;
    crispTexture(texture);
    photoTextureCache.set(dataUrl, texture);
    // First application returned null while the image was still loading;
    // re-apply once the texture is ready so the face appears immediately.
    if (window.__quietCourtyard) window.__quietCourtyard.applyLookToPlayer();
  };
  image.src = dataUrl;
  photoTextureCache.set(dataUrl, null);
  return null;
}

function applyFighterLook(rig, look) {
  const hoodie = LOOK.hoodies[look.hoodie] || LOOK.hoodies[0];
  const pants = LOOK.pants[look.pants] || LOOK.pants[0];
  rig.materials.top.color.set(hoodie.color);
  rig.materials.topShade.color.set(shadeColor(hoodie.color, -0.07));
  rig.materials.pants.color.set(pants.color);
  rig.materials.pantsShade.color.set(shadeColor(pants.color, -0.06));

  // Outfit photo wraps the whole hoodie: the torso mesh and both sleeve
  // segments share `materials.top`, so the image stretches over the front,
  // back, sides, top and the sleeves/shoulders in one pass.
  const outfitTexture = look.outfit ? getPhotoTexture(look.outfit) : null;
  if (outfitTexture) {
    rig.materials.top.map = outfitTexture;
    rig.materials.top.color.set('#ffffff');
  } else {
    rig.materials.top.map = null;
    rig.materials.top.color.set(hoodie.color);
  }
  rig.materials.top.needsUpdate = true;
  // The old flat chest plate is no longer used; the full-body wrap replaces it.
  if (rig.outfitPlate) rig.outfitPlate.visible = false;

  const face = rig.face;
  const style = look.face || 'classic';
  const photo = style === 'photo' && look.photo ? getPhotoTexture(look.photo) : null;
  for (const eye of face.eyes) eye.visible = !photo;
  for (const brow of face.brows) brow.visible = !photo;
  face.mouth.visible = !photo;
  face.visor.visible = false;

  if (photo) {
    rig.facePlate.material.map = photo;
    rig.facePlate.material.color.set('#ffffff');
    rig.facePlate.material.needsUpdate = true;
    rig.facePlate.visible = true;
    return;
  }
  rig.facePlate.material.map = null;
  rig.facePlate.material.color.set(FIGHTER_PALETTES.player.skin);
  rig.facePlate.material.needsUpdate = true;

  for (const brow of face.brows) {
    brow.rotation.z = brow.userData.baseZ;
    brow.position.y = brow.userData.baseY;
  }
  face.mouth.position.y = face.mouthBaseY;
  face.mouth.scale.set(1, 1, 1);
  for (const eye of face.eyes) eye.scale.set(1, 1, 0.34);

  if (style === 'smile') {
    face.mouth.scale.set(1.5, 0.8, 1);
    face.mouth.rotation.z = 0.16;
    for (const brow of face.brows) brow.position.y += 0.006;
  } else if (style === 'serious') {
    face.mouth.scale.set(1.05, 0.9, 1);
    face.mouth.position.y -= 0.008;
    for (const brow of face.brows) {
      brow.rotation.z = brow.userData.side * -0.2;
      brow.position.y -= 0.008;
    }
  } else if (style === 'wide') {
    face.mouth.scale.set(0.85, 1.7, 1);
    for (const eye of face.eyes) eye.scale.set(1.22, 1.08, 0.34);
    for (const brow of face.brows) {
      brow.rotation.z = brow.userData.side * 0.2;
      brow.position.y += 0.022;
    }
  } else if (style === 'cool') {
    face.visor.visible = true;
    face.mouth.scale.set(1.15, 0.72, 1);
    face.mouth.rotation.z = -0.1;
    for (const brow of face.brows) brow.position.y += 0.008;
  }
}

// ---------------------------------------------------------------------------
// Custom crosshair (settings + live preview)
// ---------------------------------------------------------------------------

const CROSSHAIR_COLORS = [
  { id: 'white', name: 'Белый', value: '#ffffff' },
  { id: 'green', name: 'Зелёный', value: '#7dff6e' },
  { id: 'cyan', name: 'Голубой', value: '#6ee7ff' },
  { id: 'red', name: 'Красный', value: '#ff5247' },
  { id: 'yellow', name: 'Жёлтый', value: '#ffe14d' },
];

const DEFAULT_CROSSHAIR = { color: 'white', length: 7, thickness: 2, gap: 3, dot: true };
const DEFAULT_CROUCH_MODE = 'hold';

function sanitizeCrosshair(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const color = CROSSHAIR_COLORS.some((item) => item.id === source.color) ? source.color : DEFAULT_CROSSHAIR.color;
  const toInt = (value, min, max, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? clamp(parsed, min, max) : fallback;
  };
  return {
    color,
    length: toInt(source.length, 4, 24, DEFAULT_CROSSHAIR.length),
    thickness: toInt(source.thickness, 1, 6, DEFAULT_CROSSHAIR.thickness),
    gap: toInt(source.gap, 0, 14, DEFAULT_CROSSHAIR.gap),
    dot: source.dot !== false,
  };
}

function crosshairHex(id) {
  const entry = CROSSHAIR_COLORS.find((item) => item.id === id) || CROSSHAIR_COLORS[0];
  return entry.value;
}

// Shared AK-47 carry pose for the player and every bot.
// The rifle sits at upper-chest / right-shoulder height along the right side of
// the torso with yaw = 0, so the barrel points strictly forward (-Z, parallel
// to the character's gaze). Arm angles were solved for this straight angle so
// the right hand wraps the pistol grip from below and the left hand cups the
// handguard from the left-below, with no arm/gun intersections.
const FIGHTER_AK_CARRY = {
  // z = -0.06 shifts the whole rifle slightly forward so the stock does not
  // stick out far behind the character's back.
  gun: { x: 0.30, y: 1.44, z: -0.06, yaw: 0 },
  arms: [
    // Left arm (rig arms[0], side -1): hand cups the handguard from left-below.
    { shoulder: [87.847, -14.006, 55.606], elbowX: 17.396 },
    // Right arm (rig arms[1], side +1): hand wraps the pistol grip from below.
    { shoulder: [45.469, -20.055, 37.669], elbowX: -142.096 },
  ],
  // Relaxed pose for empty hotbar slots: both arms hang along the body.
  down: [
    { shoulder: [6, 0, -8], elbowX: 10 },
    { shoulder: [6, 0, 8], elbowX: 10 },
  ],
};

function applyFighterArmPose(arms, lowered = false, dt = 0) {
  const poses = lowered ? FIGHTER_AK_CARRY.down : FIGHTER_AK_CARRY.arms;
  for (let i = 0; i < arms.length; i += 1) {
    const arm = arms[i];
    const pose = poses[i];
    const sx = THREE.MathUtils.degToRad(pose.shoulder[0]);
    const sy = THREE.MathUtils.degToRad(pose.shoulder[1]);
    const sz = THREE.MathUtils.degToRad(pose.shoulder[2]);
    const ex = THREE.MathUtils.degToRad(pose.elbowX);
    if (dt > 0) {
      arm.pivot.rotation.x = dampAngle(arm.pivot.rotation.x, sx, 16, dt);
      arm.pivot.rotation.y = dampAngle(arm.pivot.rotation.y, sy, 16, dt);
      arm.pivot.rotation.z = dampAngle(arm.pivot.rotation.z, sz, 16, dt);
      arm.elbow.rotation.x = dampAngle(arm.elbow.rotation.x, ex, 16, dt);
      arm.elbow.rotation.y = 0;
      arm.elbow.rotation.z = 0;
    } else {
      arm.pivot.rotation.set(sx, sy, sz);
      arm.elbow.rotation.set(ex, 0, 0);
    }
  }
}

function applyFighterCarryPose(arms) {
  applyFighterArmPose(arms, false, 0);
}

// Shared AK-47 model (same rifle for the player and all bots).
function createAK47() {
  const gunMetal = material('#3b4241', { roughness: 0.58, metalness: 0.35 });
  const gunDark = material('#252b2a', { roughness: 0.5, metalness: 0.3 });
  const wood = material('#8b5b3d', { roughness: 0.88 });
  const woodLight = material('#a5704a', { roughness: 0.9 });

  const gun = new THREE.Group();
  gun.name = 'ak47';

  const receiver = roundedBox(0.085, 0.115, 0.44, 0.018, gunMetal, 0, 0, 0);
  gun.add(receiver);
  const topRail = box(0.06, 0.022, 0.33, gunDark, 0, 0.068, -0.02);
  gun.add(topRail);
  const stock = roundedBox(0.072, 0.11, 0.3, 0.02, wood, 0, -0.005, 0.32);
  stock.rotation.x = -0.07;
  gun.add(stock);
  const stockEnd = box(0.078, 0.145, 0.045, gunDark, 0, 0.005, 0.48);
  gun.add(stockEnd);
  const grip = box(0.06, 0.19, 0.085, gunDark, 0, -0.13, 0.12);
  grip.rotation.x = 0.25;
  gun.add(grip);
  const triggerGuard = new THREE.Mesh(new THREE.TorusGeometry(0.043, 0.011, 4, 8, Math.PI), gunDark);
  triggerGuard.rotation.set(0, Math.PI / 2, Math.PI / 2);
  triggerGuard.position.set(0, -0.08, 0.02);
  gun.add(triggerGuard);
  const handguard = roundedBox(0.075, 0.095, 0.27, 0.018, woodLight, 0, 0.002, -0.31);
  gun.add(handguard);
  const barrel = cylinder(0.019, 0.022, 0.46, 7, gunDark, 0, 0.012, -0.53);
  barrel.rotation.x = -Math.PI / 2;
  gun.add(barrel);
  const gasBlock = box(0.055, 0.07, 0.08, gunDark, 0, 0.065, -0.49);
  gun.add(gasBlock);
  const frontSight = box(0.018, 0.075, 0.025, gunDark, 0, 0.115, -0.48);
  gun.add(frontSight);
  const rearSight = box(0.055, 0.05, 0.025, gunDark, 0, 0.1, 0.09);
  gun.add(rearSight);

  const magazineTop = box(0.06, 0.17, 0.085, gunDark, 0, -0.13, -0.06);
  magazineTop.rotation.x = -0.13;
  gun.add(magazineTop);
  const magazineBottom = box(0.06, 0.16, 0.085, gunMetal, 0, -0.27, -0.115);
  magazineBottom.rotation.x = -0.32;
  gun.add(magazineBottom);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.012, -0.77);
  gun.add(muzzle);

  const ejectPort = new THREE.Object3D();
  ejectPort.position.set(0.075, 0.025, -0.06);
  gun.add(ejectPort);

  setShadow(gun, true, true);
  return { gun, muzzle, ejectPort };
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

class Player {
  constructor(game) {
    this.game = game;
    this.radius = 0.42;
    this.spawnPoint = new THREE.Vector3(0, 0, 12.5);
    this.root = new THREE.Group();
    this.root.name = 'player';
    this.visual = new THREE.Group();
    this.root.add(this.visual);
    this.visualAttached = true;
    this.game.scene.add(this.root);

    this.body = new CANNON.Body({
      mass: 72,
      material: game.materials.player,
      shape: new CANNON.Sphere(this.radius),
      fixedRotation: true,
      linearDamping: 0.02,
      allowSleep: false,
    });
    this.body.position.set(this.spawnPoint.x, this.radius + 0.02, this.spawnPoint.z);
    setCollisionFilters(
      this.body,
      GROUP.PLAYER,
      GROUP.WORLD | GROUP.CAR | GROUP.NPC | GROUP.PROP,
    );
    game.world.addBody(this.body);

    this.cameraYaw = 0;
    this.cameraPitch = -0.08;
    this.cameraPivot = new THREE.Vector3(this.spawnPoint.x, 1.75, this.spawnPoint.z);
    this.cameraDistanceBase = 4.25;
    this.cameraDistanceAim = 2.4;
    this.cameraDistance = this.cameraDistanceBase;
    this.cameraShoulder = 0.6;
    this.cameraCollisionRay = new THREE.Raycaster();
    this.aimRaycaster = new THREE.Raycaster();
    this.aimRaycaster.far = 130;
    this.groundRayResult = new CANNON.RaycastResult();

    this.moveDirection = new THREE.Vector3();
    this.strafe = 0;
    this.speed = 0;
    this.grounded = false;
    this.wasGrounded = true;
    this.phase = 0;
    this.stepTimer = 0;
    this.cameraRoll = 0;
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this.cameraShake = 0;
    this.fovKick = 0;
    this.fireCooldown = 0;
    this.gunKick = 0;
    this.muzzleTimer = 0;
    this.isAiming = false;
    this.visible = true;
    this.hp = 100;
    this.maxHp = 100;
    this.alive = true;
    this.slotIndex = 0;
    this.weaponDrawn = true;
    this.crouched = false;
    this.crouchBlend = 0;
    this.cameraCrouchOffset = 0;
    this.hitboxHeight = 1.75;

    this.buildModel();
    this.updateVisual(0);
    this.updateCamera(0, true);
  }

  buildModel() {
    // Shared fighter rig: the player uses the same model as every bot, only
    // the palette differs (dark graphite/blue hoodie, straight pants, sneakers).
    this.rig = createFighterRig(FIGHTER_PALETTES.player);
    this.visual.add(this.rig.group);
    this.torsoGroup = this.rig.torsoGroup;
    this.headGroup = this.rig.headGroup;
    this.leftArm = this.rig.arms[0];
    this.rightArm = this.rig.arms[1];
    this.leftLeg = this.rig.legs[0];
    this.rightLeg = this.rig.legs[1];
    applyFighterCarryPose(this.rig.arms);

    this.buildGun();
    applyFighterLook(this.rig, this.game.look);
    setShadow(this.root, true, true);
    this.rig.facePlate.castShadow = false;
    this.muzzleFlash.castShadow = false;
  }

  setLook(look) {
    applyFighterLook(this.rig, look);
  }

  setSlot(index) {
    this.slotIndex = index;
    this.weaponDrawn = index === 0;
    if (this.gun) this.gun.visible = this.weaponDrawn;
  }

  setAlive(alive) {
    this.alive = alive;
    this.root.visible = alive && !this.game.driving;
    if (!alive) {
      this.isAiming = false;
      this.shootHeld = false;
    }
  }

  buildGun() {
    const { gun, muzzle, ejectPort } = createAK47();
    const carry = FIGHTER_AK_CARRY.gun;
    gun.position.set(carry.x, carry.y, carry.z);
    gun.rotation.set(0, carry.yaw, 0);
    this.visual.add(gun);
    this.gun = gun;
    this.gunBasePosition = gun.position.clone();
    this.muzzle = muzzle;
    this.ejectPort = ejectPort;

    const flashMaterial = new THREE.SpriteMaterial({
      map: this.game.effects.glowTexture,
      color: 0xffdf9e,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.muzzleFlash = new THREE.Sprite(flashMaterial);
    this.muzzleFlash.scale.setScalar(0.52);
    this.muzzleFlash.visible = false;
    this.muzzleFlash.position.copy(this.muzzle.position);
    this.muzzleFlash.position.z -= 0.06;
    gun.add(this.muzzleFlash);

    this.muzzleLight = new THREE.PointLight(0xffb35f, 0, 6, 2);
    this.muzzleLight.position.copy(this.muzzle.position);
    gun.add(this.muzzleLight);

    this.muzzleFlash.castShadow = false;
  }

  setDriving(driving) {
    this.root.visible = !driving;
    this.visible = !driving;
    if (driving) this.isAiming = false;
  }

  // The main-menu showcase moves the rig into a separate scene/camera while
  // the real player stays parked in the world at its spawn point.
  setShowcase(active) {
    if (active) {
      if (this.visualAttached) {
        this.root.remove(this.visual);
        this.game.showcaseScene.add(this.visual);
        this.visualAttached = false;
      }
    } else if (!this.visualAttached) {
      this.game.showcaseScene.remove(this.visual);
      this.root.add(this.visual);
      this.root.visible = true;
      this.visualAttached = true;
      this.visual.position.set(0, 0, 0);
      this.visual.rotation.set(0, 0, 0);
    }
  }

  checkGrounded() {
    const start = new CANNON.Vec3(
      this.body.position.x,
      this.body.position.y - this.radius + 0.05,
      this.body.position.z,
    );
    const end = new CANNON.Vec3(
      this.body.position.x,
      this.body.position.y - this.radius - 0.16,
      this.body.position.z,
    );
    this.groundRayResult.reset();
    this.game.world.raycastClosest(start, end, { skipBackfaces: true }, this.groundRayResult);
    return this.groundRayResult.hasHit;
  }

  update(dt, input) {
    if (this.game.driving) {
      this.root.visible = false;
      this.isAiming = false;
      this.crouched = false;
      this.hitboxHeight = 1.75;
      return;
    }
    this.root.visible = this.alive;

    if (!this.alive) {
      this.root.visible = false;
      this.crouched = false;
      this.hitboxHeight = 1.75;
      this.body.velocity.x = 0;
      this.body.velocity.z = 0;
      return;
    }

    // Arcade crouch: instant state change, vertical hitbox shrinks right away.
    this.crouched = Boolean(input.crouch);
    this.hitboxHeight = this.crouched ? 1.15 : 1.75;

    const grounded = this.checkGrounded();
    this.grounded = grounded;
    if (grounded && !this.wasGrounded && this.body.velocity.y < -3.5) {
      this.game.effects.spawnParticles(
        new THREE.Vector3(this.body.position.x, 0.08, this.body.position.z),
        UP,
        'dust',
        5,
        0.45,
      );
    }
    this.wasGrounded = grounded;

    const forward = new THREE.Vector3(-Math.sin(this.cameraYaw), 0, -Math.cos(this.cameraYaw));
    const right = new THREE.Vector3(Math.cos(this.cameraYaw), 0, -Math.sin(this.cameraYaw));
    const move = new THREE.Vector3();
    if (input.forward) move.add(forward);
    if (input.backward) move.sub(forward);
    if (input.right) move.add(right);
    if (input.left) move.sub(right);
    if (move.lengthSq() > 0) move.normalize();

    this.moveDirection.copy(move);
    this.isAiming = input.shootHeld || input.aimHeld;
    const sprinting = input.sprint && !this.isAiming && !this.crouched && move.lengthSq() > 0;
    let targetSpeed = sprinting ? 7.1 : 4.4;
    if (this.crouched) targetSpeed = 2.5;
    else if (this.isAiming) targetSpeed = 3.2;
    if (!grounded) targetSpeed *= 0.82;

    const desiredX = move.x * targetSpeed;
    const desiredZ = move.z * targetSpeed;
    const acceleration = grounded ? (move.lengthSq() > 0 ? 16 : 12) : 3.5;
    const velocityBlend = 1 - Math.exp(-acceleration * dt);
    this.body.velocity.x = lerp(this.body.velocity.x, desiredX, velocityBlend);
    this.body.velocity.z = lerp(this.body.velocity.z, desiredZ, velocityBlend);

    if (grounded && input.consumeJump()) {
      this.body.velocity.y = 7.1;
      this.game.audio.jump();
      this.game.effects.spawnParticles(
        new THREE.Vector3(this.body.position.x, 0.09, this.body.position.z),
        UP,
        'dust',
        4,
        0.4,
      );
    }

    const horizontalSpeed = Math.hypot(this.body.velocity.x, this.body.velocity.z);
    this.speed = horizontalSpeed;
    this.strafe = input.left ? -1 : input.right ? 1 : 0;

    if (horizontalSpeed > 0.15) {
      this.phase += dt * (5.4 + horizontalSpeed * 1.55);
    } else {
      this.phase += dt * 1.4;
    }

    let desiredYaw = this.root.rotation.y;
    if (this.isAiming || this.game.elapsed - this.game.lastShotAt < 0.35) {
      desiredYaw = this.cameraYaw;
    } else if (move.lengthSq() > 0.01) {
      desiredYaw = Math.atan2(-move.x, -move.z);
    } else {
      desiredYaw = this.cameraYaw;
    }
    this.root.rotation.y = dampAngle(this.root.rotation.y, desiredYaw, 13, dt);

    if (horizontalSpeed > 0.6 && grounded) {
      this.stepTimer -= dt;
      if (this.stepTimer <= 0) {
        this.stepTimer = sprinting ? 0.27 : 0.38;
        this.game.effects.spawnParticles(
          new THREE.Vector3(
            this.body.position.x + rand(-0.12, 0.12),
            0.06,
            this.body.position.z + rand(-0.12, 0.12),
          ),
          UP,
          'dust',
          2,
          0.28,
        );
      }
    } else {
      this.stepTimer = 0;
    }

    if (this.body.position.y < -6 || Math.abs(this.body.position.x) > 48 || Math.abs(this.body.position.z) > 48) {
      this.respawn();
    }
  }

  updateVisual(dt) {
    if (this.game.driving || !this.visualAttached) return;

    const feetY = this.body.position.y - this.radius;
    this.root.position.set(this.body.position.x, feetY, this.body.position.z);

    const moveBlend = smoothstep(0.15, 3.8, this.speed);
    const sprintBlend = smoothstep(4.5, 7, this.speed);
    const swing = Math.sin(this.phase) * (0.58 + sprintBlend * 0.22) * moveBlend;
    const bounce = Math.abs(Math.sin(this.phase)) * (0.035 + sprintBlend * 0.025) * moveBlend;
    const idleBreath = Math.sin(this.game.elapsed * 1.7) * 0.006;

    this.crouchBlend = damp(this.crouchBlend, this.crouched ? 1 : 0, 18, dt);
    const crouch = this.crouchBlend;
    this.visual.position.y = bounce + idleBreath - crouch * 0.24;
    this.visual.rotation.x = damp(
      this.visual.rotation.x,
      0.085 * moveBlend + (this.isAiming ? 0.045 : 0) + crouch * 0.14,
      10,
      dt,
    );
    this.visual.rotation.z = damp(
      this.visual.rotation.z,
      -this.strafe * 0.022 * moveBlend,
      8,
      dt,
    );

    const walkScale = lerp(1, 0.55, crouch);
    const crouchHip = crouch * 0.85;
    const crouchKnee = crouch * -1.45;
    this.leftLeg.pivot.rotation.x = swing * walkScale + crouchHip;
    this.rightLeg.pivot.rotation.x = -swing * walkScale + crouchHip;
    const leftKnee = -Math.max(0, -Math.sin(this.phase)) * (0.62 + sprintBlend * 0.4) * moveBlend * walkScale + crouchKnee;
    const rightKnee = -Math.max(0, Math.sin(this.phase)) * (0.62 + sprintBlend * 0.4) * moveBlend * walkScale + crouchKnee;
    this.leftLeg.knee.rotation.x = damp(this.leftLeg.knee.rotation.x, leftKnee, 18, dt);
    this.rightLeg.knee.rotation.x = damp(this.rightLeg.knee.rotation.x, rightKnee, 18, dt);

    // Arms stay static on the AK-47; empty hotbar slots lower them along the body.
    applyFighterArmPose(this.rig.arms, !this.weaponDrawn, dt);

    this.headGroup.rotation.x = damp(
      this.headGroup.rotation.x,
      -this.visual.rotation.x * 0.55 + Math.sin(this.game.elapsed * 1.2) * 0.012,
      8,
      dt,
    );
    this.headGroup.rotation.z = damp(
      this.headGroup.rotation.z,
      this.strafe * -0.015,
      7,
      dt,
    );

    // The rifle never slides in the hands: hands stay locked on the grip and
    // handguard while shooting/walking (no twitchy arm animation).
    this.gunKick = damp(this.gunKick, 0, 16, dt);
    this.gun.position.copy(this.gunBasePosition);
    this.gun.rotation.set(0, FIGHTER_AK_CARRY.gun.yaw, 0);

    this.muzzleTimer = Math.max(0, this.muzzleTimer - dt);
    if (this.muzzleTimer > 0) {
      this.muzzleFlash.visible = true;
      this.muzzleFlash.scale.setScalar(rand(0.42, 0.62));
      this.muzzleFlash.material.rotation = rand(0, TAU);
      this.muzzleLight.intensity = rand(3.5, 6);
    } else {
      this.muzzleFlash.visible = false;
      this.muzzleLight.intensity = 0;
    }
  }

  updateWeapon(dt) {
    this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    if (!this.game.playing || this.game.driving) return;
    if (!this.alive) return;
    if (!this.weaponDrawn) return;
    if (this.game.input.shootHeld && this.fireCooldown <= 0) {
      this.shoot();
    }
  }

  shoot() {
    this.fireCooldown = 0.105;
    this.game.lastShotAt = this.game.elapsed;
    this.shotSeq = (this.shotSeq || 0) + 1;
    // Aim punch lives on the rifle model only: the camera stays perfectly
    // steady so every bullet follows the center of the reticle.
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this.cameraShake = 0;
    this.fovKick = Math.min(2.2, this.fovKick + 0.72);
    this.gunKick = 1;
    this.muzzleTimer = 0.055;
    this.game.audio.shoot();
    this.game.ui.fireFeedback();

    this.visual.updateMatrixWorld(true);
    const muzzlePosition = new THREE.Vector3();
    const ejectPosition = new THREE.Vector3();
    this.muzzle.getWorldPosition(muzzlePosition);
    this.ejectPort.getWorldPosition(ejectPosition);

    this.game.camera.rotation.set(
      clamp(this.cameraPitch, -1.15, 0.9),
      this.cameraYaw,
      0,
      'YXZ',
    );
    this.game.camera.updateMatrixWorld(true);

    const result = this.game.fireWeapon(muzzlePosition);
    if (result.hit) {
      this.game.ui.showHit(result.kill, result.isHead);
      this.game.ui.showDamage(result.damage, result.isHead);
      this.game.audio.hit(result.isHead);
    }
    if (this.game.net && this.game.net.active) {
      this.game.net.sendShot(muzzlePosition, result.endPoint, result.netHit || null);
    }

    const cameraRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.game.camera.quaternion);
    const cameraForward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.game.camera.quaternion);
    this.game.effects.spawnCasing(ejectPosition, cameraRight, cameraForward);
  }

  updateCamera(dt, immediate = false) {
    if (this.game.driving) return;

    // The camera is locked to the final visual transform of the player mesh,
    // not to the raw physics body. This keeps it perfectly steady at 144+ Hz.
    const root = this.root.position;
    const right = new THREE.Vector3(Math.cos(this.cameraYaw), 0, -Math.sin(this.cameraYaw));
    const targetCrouch = this.crouched ? 0.65 : 0;
    this.cameraCrouchOffset = immediate
      ? targetCrouch
      : damp(this.cameraCrouchOffset, targetCrouch, 20, dt);
    const targetPivot = new THREE.Vector3(
      root.x + right.x * 0.16,
      root.y + 1.75 - this.cameraCrouchOffset,
      root.z + right.z * 0.16,
    );

    // No pivot smoothing, no recoil offsets and no camera roll: the camera
    // follows the mouse in the exact same frame.
    this.cameraPivot.copy(targetPivot);
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this.cameraShake = 0;
    this.cameraRoll = 0;
    this.fovKick = damp(this.fovKick, 0, 11, dt);

    const aimDistance = this.isAiming ? this.cameraDistanceAim : this.cameraDistanceBase;
    this.cameraDistance = immediate
      ? aimDistance
      : damp(this.cameraDistance, aimDistance, 10, dt);

    const yaw = this.cameraYaw;
    const pitch = clamp(this.cameraPitch, -1.15, 0.9);
    const lookDirection = new THREE.Vector3(
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch),
    );
    const cameraRight = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const idealPosition = this.cameraPivot.clone()
      .addScaledVector(lookDirection, -this.cameraDistance)
      .addScaledVector(cameraRight, this.cameraShoulder);
    idealPosition.y = Math.max(idealPosition.y, 0.32);

    const collisionDirection = new THREE.Vector3().subVectors(idealPosition, this.cameraPivot);
    const wantedDistance = collisionDirection.length();
    collisionDirection.normalize();
    this.cameraCollisionRay.set(this.cameraPivot, collisionDirection);
    this.cameraCollisionRay.far = wantedDistance + 0.1;
    const collisions = this.cameraCollisionRay.intersectObjects(this.game.cameraBlockers, false);
    let finalDistance = wantedDistance;
    if (collisions.length > 0) {
      finalDistance = Math.max(0.7, collisions[0].distance - 0.24);
    }
    const finalPosition = this.cameraPivot.clone().addScaledVector(collisionDirection, finalDistance);

    this.game.camera.position.copy(finalPosition);
    this.game.camera.rotation.set(pitch, yaw, 0, 'YXZ');
    const targetFov = 58 + this.fovKick - (this.isAiming ? 3 : 0) + (this.speed > 5.6 && !this.isAiming ? 1.4 : 0);
    if (immediate) {
      this.game.camera.fov = targetFov;
    } else {
      this.game.camera.fov = damp(this.game.camera.fov, targetFov, 8, dt);
    }
    this.game.camera.updateProjectionMatrix();
    this.game.camera.updateMatrixWorld();
  }

  addRecoilFromHit() {
    this.recoilPitch = 0;
    this.recoilYaw = 0;
  }

  respawn() {
    this.body.position.set(this.spawnPoint.x, this.radius + 0.3, this.spawnPoint.z);
    this.body.velocity.set(0, 0, 0);
    this.body.angularVelocity.set(0, 0, 0);
    this.cameraYaw = 0;
    this.cameraPitch = -0.08;
    this.crouched = false;
    this.crouchBlend = 0;
    this.cameraCrouchOffset = 0;
    this.hitboxHeight = 1.75;
    this.leftLeg.pivot.rotation.x = 0;
    this.rightLeg.pivot.rotation.x = 0;
    this.leftLeg.knee.rotation.x = 0;
    this.rightLeg.knee.rotation.x = 0;
    applyFighterCarryPose(this.rig.arms);
    this.cameraPivot.set(this.spawnPoint.x, 1.75, this.spawnPoint.z);
    this.game.ui?.showToast?.('С возвращением во дворик');
  }
}

// ---------------------------------------------------------------------------
// Car
// ---------------------------------------------------------------------------

class Car {
  constructor(game) {
    this.game = game;
    this.spawn = new THREE.Vector3(6.4, 0.73, 7.4);
    this.spawnYaw = 0.06;
    this.root = new THREE.Group();
    this.root.name = 'car';
    game.scene.add(this.root);

    this.model = new THREE.Group();
    this.root.add(this.model);
    this.wheels = [];
    this.steering = 0;
    this.steerTarget = 0;
    this.forwardSpeed = 0;
    this.speedKmh = 0;
    this.previousSpeed = 0;
    this.wheelSpin = 0;
    this.lean = 0;
    this.pitch = 0;
    this.boost = 0;
    // A parked car is anchored in place so the player (or a stray barrel)
    // can't slowly shove it around the plaza. Released while driving.
    this.parked = true;
    this.parkX = this.spawn.x;
    this.parkZ = this.spawn.z;

    this.buildPhysics();
    this.buildVisual();
    this.syncTransform();
  }

  buildPhysics() {
    const body = new CANNON.Body({
      mass: 360,
      material: this.game.materials.car,
      linearDamping: 0.08,
      // Low angular damping so the yaw-rate damping in update() stays crisp
      // and yaw responds within a few frames.
      angularDamping: 0.4,
      allowSleep: false,
    });

    body.addShape(
      new CANNON.Box(new CANNON.Vec3(0.9, 0.32, 1.92)),
      new CANNON.Vec3(0, 0.02, 0),
    );

    const wheelOffsets = [
      [-0.94, -0.34, -1.3],
      [0.94, -0.34, -1.3],
      [-0.94, -0.34, 1.3],
      [0.94, -0.34, 1.3],
    ];
    for (const offset of wheelOffsets) {
      body.addShape(
        new CANNON.Sphere(0.37),
        new CANNON.Vec3(offset[0], offset[1], offset[2]),
      );
    }

    body.position.set(this.spawn.x, this.spawn.y, this.spawn.z);
    body.quaternion.setFromEuler(0, this.spawnYaw, 0);
    body.angularFactor.set(0, 1, 0);
    setCollisionFilters(body, GROUP.CAR, GROUP.WORLD | GROUP.PROP | GROUP.PLAYER);
    body.updateMassProperties();
    this.game.world.addBody(body);
    this.body = body;

    this.carRight = new CANNON.Vec3();
    this.carForward = new CANNON.Vec3();
  }

  buildVisual() {
    // Every material is declared up front, before any car geometry is built.
    const mats = {
      paint: material('#c9743f', { roughness: 0.42, metalness: 0.28 }),
      paintDark: material('#a85a2f', { roughness: 0.5, metalness: 0.22 }),
      carbon: material('#272d2b', { roughness: 0.58, metalness: 0.2 }),
      glass: material('#1f2b2c', { roughness: 0.12, metalness: 0.35, side: THREE.DoubleSide }),
      chrome: material('#d7d0bf', { roughness: 0.28, metalness: 0.72 }),
      headlight: material('#fff2c8', { emissive: '#ffcf78', emissiveIntensity: 1.5, roughness: 0.3 }),
      taillight: material('#c33a2e', { emissive: '#ff3b2e', emissiveIntensity: 1.15, roughness: 0.35 }),
      tire: material('#242827', { roughness: 0.95 }),
      rim: material('#c7c0ae', { roughness: 0.3, metalness: 0.68 }),
    };

    // Sleek Lamborghini-like side profile: low wedge nose, cab-forward
    // windshield, smooth roofline and a short high tail. Shape X is the car
    // length (positive = nose); after rotateY it maps to local -Z (forward).
    const bodyShape = new THREE.Shape();
    bodyShape.moveTo(-1.78, -0.38);
    bodyShape.lineTo(1.62, -0.38);
    bodyShape.lineTo(1.96, -0.26);
    bodyShape.lineTo(2.02, -0.13);
    bodyShape.lineTo(1.9, -0.01);
    bodyShape.quadraticCurveTo(1.5, 0.07, 1.0, 0.11);
    bodyShape.lineTo(0.44, 0.19);
    bodyShape.quadraticCurveTo(0.16, 0.44, -0.12, 0.57);
    bodyShape.quadraticCurveTo(-0.48, 0.62, -0.82, 0.54);
    bodyShape.quadraticCurveTo(-1.24, 0.42, -1.6, 0.23);
    bodyShape.lineTo(-1.9, 0.16);
    bodyShape.lineTo(-2.0, 0.02);
    bodyShape.lineTo(-1.96, -0.2);
    bodyShape.closePath();

    const bodyGeometry = new THREE.ExtrudeGeometry(bodyShape, {
      depth: 1.7,
      bevelEnabled: true,
      bevelThickness: 0.08,
      bevelSize: 0.07,
      bevelSegments: 4,
      curveSegments: 16,
      steps: 1,
    });
    bodyGeometry.translate(0, 0, -0.85);
    bodyGeometry.rotateY(Math.PI / 2);
    const shell = new THREE.Mesh(bodyGeometry, mats.paint);
    shell.castShadow = true;
    shell.receiveShadow = true;
    this.model.add(shell);

    const splitter = roundedBox(1.86, 0.06, 0.36, 0.025, mats.carbon, 0, -0.43, -1.94);
    this.model.add(splitter);
    const diffuser = roundedBox(1.7, 0.1, 0.34, 0.03, mats.carbon, 0, -0.4, 1.94);
    this.model.add(diffuser);
    for (const side of [-1, 1]) {
      const skirt = roundedBox(0.08, 0.09, 2.05, 0.03, mats.carbon, side * 0.93, -0.37, 0.02);
      this.model.add(skirt);
    }

    // Tinted side windows follow the cabin silhouette; windshield/rear glass
    // sit right on the sloped roofline.
    const windowShape = new THREE.Shape();
    windowShape.moveTo(0.32, 0.225);
    windowShape.lineTo(-0.1, 0.52);
    windowShape.lineTo(-0.64, 0.505);
    windowShape.lineTo(-1.18, 0.285);
    windowShape.lineTo(-0.98, 0.225);
    windowShape.lineTo(-0.24, 0.215);
    windowShape.closePath();
    const sideWindowGeometry = new THREE.ShapeGeometry(windowShape, 10);
    sideWindowGeometry.rotateY(Math.PI / 2);
    for (const side of [-1, 1]) {
      const sideWindow = new THREE.Mesh(sideWindowGeometry, mats.glass);
      sideWindow.position.x = side * 0.94;
      sideWindow.renderOrder = 1;
      this.model.add(sideWindow);
    }
    // The beveled shell sits ~0.07 above the raw profile, so the glass and
    // carbon roof are raised to rest on the finished roofline.
    const windshield = roundedBox(1.42, 0.035, 0.64, 0.016, mats.glass, 0, 0.482, -0.16);
    windshield.rotation.x = -0.61;
    this.model.add(windshield);
    const rearGlass = roundedBox(1.28, 0.035, 0.78, 0.016, mats.glass, 0, 0.482, 1.16);
    rearGlass.rotation.x = 0.39;
    this.model.add(rearGlass);
    const roofPanel = roundedBox(1.36, 0.03, 0.62, 0.1, mats.carbon, 0, 0.704, 0.38);
    this.model.add(roofPanel);

    // Slim angular headlights in dark housings on the low nose, plus a wide
    // dark lower intake.
    for (const side of [-1, 1]) {
      const housing = roundedBox(0.44, 0.085, 0.16, 0.03, mats.carbon, side * 0.54, -0.03, -2.01);
      housing.rotation.y = side * 0.16;
      this.model.add(housing);
      const lamp = roundedBox(0.33, 0.045, 0.07, 0.018, mats.headlight, side * 0.54, -0.012, -2.085);
      lamp.rotation.y = side * 0.16;
      this.model.add(lamp);
    }
    const intake = roundedBox(1.06, 0.085, 0.06, 0.025, mats.carbon, 0, -0.2, -2.075);
    this.model.add(intake);
    const intakeBar = roundedBox(0.96, 0.018, 0.07, 0.008, mats.chrome, 0, -0.185, -2.08);
    this.model.add(intakeBar);

    // Dark rear fascia with red light clusters, a small badge, twin exhausts
    // and the fixed carbon rear wing.
    const rearFascia = roundedBox(1.56, 0.23, 0.06, 0.035, mats.carbon, 0, 0.005, 2.075);
    this.model.add(rearFascia);
    const badge = roundedBox(0.17, 0.045, 0.025, 0.01, mats.chrome, 0, 0.035, 2.112);
    this.model.add(badge);
    for (const side of [-1, 1]) {
      const tail = roundedBox(0.48, 0.075, 0.06, 0.025, mats.taillight, side * 0.5, 0.045, 2.105);
      this.model.add(tail);
      const tailAccent = roundedBox(0.055, 0.15, 0.055, 0.02, mats.taillight, side * 0.76, 0.025, 2.095);
      this.model.add(tailAccent);
      const exhaust = cylinder(0.055, 0.065, 0.19, 8, mats.chrome, side * 0.34, -0.33, 1.99);
      exhaust.rotation.x = Math.PI / 2;
      this.model.add(exhaust);
    }
    const wingBlade = roundedBox(1.5, 0.05, 0.36, 0.025, mats.carbon, 0, 0.44, 1.76);
    wingBlade.rotation.x = -0.13;
    this.model.add(wingBlade);
    for (const side of [-1, 1]) {
      const support = box(0.06, 0.26, 0.12, mats.carbon, side * 0.52, 0.29, 1.78);
      this.model.add(support);
      const endPlate = box(0.025, 0.19, 0.38, mats.carbon, side * 0.76, 0.46, 1.76);
      this.model.add(endPlate);
    }

    for (const side of [-1, 1]) {
      const stalk = box(0.07, 0.03, 0.08, mats.carbon, side * 0.86, 0.23, -0.58);
      const mirror = roundedBox(0.16, 0.07, 0.11, 0.03, mats.paintDark, side * 0.96, 0.26, -0.58);
      mirror.rotation.y = side * 0.18;
      this.model.add(stalk, mirror);
    }

    // Four wheels aligned with the physics wheel spheres.
    const wheelPositions = [
      [-0.94, -0.34, -1.3, true],
      [0.94, -0.34, -1.3, true],
      [-0.94, -0.34, 1.3, false],
      [0.94, -0.34, 1.3, false],
    ];
    for (const [x, y, z, isFront] of wheelPositions) {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(x, y, z);
      this.root.add(steerPivot);
      const spinPivot = new THREE.Group();
      steerPivot.add(spinPivot);
      const tireMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.37, 0.37, 0.27, 18), mats.tire);
      tireMesh.rotation.z = Math.PI / 2;
      tireMesh.castShadow = true;
      tireMesh.receiveShadow = true;
      spinPivot.add(tireMesh);
      const rimMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.235, 0.235, 0.28, 14), mats.rim);
      rimMesh.rotation.z = Math.PI / 2;
      rimMesh.castShadow = true;
      spinPivot.add(rimMesh);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.31, 10), mats.chrome);
      cap.rotation.z = Math.PI / 2;
      spinPivot.add(cap);
      for (let i = 0; i < 5; i += 1) {
        const spoke = box(0.3, 0.34, 0.035, mats.carbon, 0, 0, 0);
        spoke.rotation.x = (i / 5) * TAU;
        spinPivot.add(spoke);
      }
      this.wheels.push({ steerPivot, spinPivot, isFront });
    }

    setShadow(this.model, true, true);
    this.model.traverse((child) => {
      if (child.isMesh) child.castShadow = true;
    });
  }

  syncTransform() {
    this.root.position.set(this.body.position.x, this.body.position.y, this.body.position.z);
    this.root.quaternion.set(
      this.body.quaternion.x,
      this.body.quaternion.y,
      this.body.quaternion.z,
      this.body.quaternion.w,
    );
  }

  getYaw() {
    return new THREE.Euler().setFromQuaternion(this.root.quaternion, 'YXZ').y;
  }

  update(dt, input) {
    if (this.game.driving) {
      this.parked = false;
    } else if (this.parked) {
      this.body.position.x = this.parkX;
      this.body.position.z = this.parkZ;
      this.body.velocity.x = 0;
      this.body.velocity.z = 0;
      this.body.angularVelocity.y = 0;
    }

    const forward = new CANNON.Vec3(0, 0, -1);
    this.body.quaternion.vmult(forward, this.carForward);
    const right = new CANNON.Vec3(1, 0, 0);
    this.body.quaternion.vmult(right, this.carRight);

    let throttle = 0;
    let steerInput = 0;
    if (this.game.driving) {
      throttle = (input.forward ? 1 : 0) - (input.backward ? 1 : 0);
      steerInput = (input.left ? 1 : 0) - (input.right ? 1 : 0);
    }

    this.forwardSpeed = this.body.velocity.dot(this.carForward);
    const lateralSpeed = this.body.velocity.dot(this.carRight);
    const absSpeed = Math.abs(this.forwardSpeed);

    // Simple arcade driving: punchy throttle, strong brakes, clean reverse
    // and no handbrake / uncontrolled slides.
    let targetSpeed = 0;
    let acceleration = 7;
    if (this.game.driving) {
      if (throttle > 0) {
        // Smooth, controlled acceleration (~30% gentler than before).
        targetSpeed = 24;
        acceleration = 15;
      } else if (throttle < 0) {
        if (this.forwardSpeed > 0.2) {
          // Powerful brake that sweeps straight through zero so the car stops
          // fast and rolls seamlessly into reverse.
          targetSpeed = -0.6;
          acceleration = 44;
        } else {
          targetSpeed = -9;
          acceleration = 16;
        }
      } else {
        targetSpeed = 0;
        acceleration = 9;
      }
    } else {
      targetSpeed = 0;
      acceleration = 8;
    }

    const newForwardSpeed = moveTowards(this.forwardSpeed, targetSpeed, acceleration * dt);
    // Very high lateral grip keeps the car planted through corners at any
    // speed — no sideways sliding, no drift.
    const lateralGrip = Math.exp(-(this.game.driving ? 36 : 12) * dt);
    this.body.velocity.x = this.carForward.x * newForwardSpeed + this.carRight.x * lateralSpeed * lateralGrip;
    this.body.velocity.z = this.carForward.z * newForwardSpeed + this.carRight.z * lateralSpeed * lateralGrip;

    // Generous steering lock with a snappy response; releasing A/D smoothly
    // snaps the wheel back to center.
    const maxSteer = 0.62;
    this.steerTarget = steerInput * maxSteer;
    const steerResponse = this.game.driving ? (steerInput !== 0 ? 15 : 17) : 7;
    this.steering = damp(this.steering, this.steerTarget, steerResponse, dt);

    let targetYawVelocity = 0;
    if (this.game.driving && absSpeed > 0.15) {
      const direction = this.forwardSpeed < 0 ? -1 : 1;
      const speedFactor = clamp(absSpeed / 3.2, 0.3, 1);
      const highSpeedDamping = 1 - clamp(absSpeed / 34, 0, 0.22);
      const steerAmount = this.steering / maxSteer;
      targetYawVelocity = steerAmount * 2.55 * speedFactor * highSpeedDamping * direction;
    }
    this.body.angularVelocity.y = damp(this.body.angularVelocity.y, targetYawVelocity, 15, dt);
    // Yaw-only rotation keeps the low sports car upright and impossible to flip.
    this.body.angularVelocity.x = 0;
    this.body.angularVelocity.z = 0;

    this.forwardSpeed = this.body.velocity.dot(this.carForward);
    this.speedKmh = Math.abs(this.forwardSpeed) * 3.6;
    if (
      !this.game.driving
      && !this.parked
      && Math.hypot(this.body.velocity.x, this.body.velocity.z) < 0.5
      && Math.abs(this.body.velocity.y) < 0.8
    ) {
      this.parked = true;
      this.parkX = this.body.position.x;
      this.parkZ = this.body.position.z;
    }
    const gear = this.forwardSpeed > 0.4 ? 'D' : this.forwardSpeed < -0.4 ? 'R' : 'P';
    this.game.ui.setSpeed(this.speedKmh, gear);
    this.game.audio.setEngine(this.game.driving, this.speedKmh);

    this.lean = damp(
      this.lean,
      this.game.driving ? -this.steering * clamp(absSpeed / 14, 0, 1) * 0.07 : 0,
      7,
      dt,
    );
    this.pitch = damp(
      this.pitch,
      this.game.driving ? (throttle > 0 ? -0.012 : throttle < 0 ? 0.02 : 0) : 0,
      6,
      dt,
    );
    this.previousSpeed = this.forwardSpeed;
  }

  updateVisual(dt) {
    this.syncTransform();
    this.model.rotation.z = this.lean;
    this.model.rotation.x = this.pitch;
    this.model.position.y = Math.sin(this.game.elapsed * 8) * clamp(this.speedKmh / 120, 0, 1) * 0.008;

    this.wheelSpin -= (this.forwardSpeed * dt) / 0.365;
    for (const wheel of this.wheels) {
      wheel.spinPivot.rotation.x = this.wheelSpin;
      if (wheel.isFront) {
        wheel.steerPivot.rotation.y = this.steering;
      }
    }
  }

  reset() {
    this.body.position.set(this.spawn.x, this.spawn.y, this.spawn.z);
    this.body.quaternion.setFromEuler(0, this.spawnYaw, 0);
    this.body.velocity.set(0, 0, 0);
    this.body.angularVelocity.set(0, 0, 0);
    this.steering = 0;
    this.steerTarget = 0;
    this.wheelSpin = 0;
    this.parked = true;
    this.parkX = this.spawn.x;
    this.parkZ = this.spawn.z;
    this.syncTransform();
    this.game.ui.showToast('Машина снова на месте');
  }
}

// ---------------------------------------------------------------------------
// Training bots (shared fighter rig, patrol + shootable)
// ---------------------------------------------------------------------------

class NPC {
  constructor(game, index, waypoints) {
    this.game = game;
    this.index = index;
    this.waypoints = waypoints.map(([x, z]) => new THREE.Vector3(x, 0, z));
    this.currentWaypoint = 1;
    this.alive = true;
    this.visible = true;
    this.root = new THREE.Group();
    this.root.name = `npc-${index}`;
    this.root.position.set(this.waypoints[0].x, 0.87, this.waypoints[0].z);
    game.scene.add(this.root);
    this.yaw = rand(0, TAU);
    this.phase = rand(0, TAU);
    this.moveSpeed = rand(1.05, 1.45);
    this.pauseTimer = 0;
    this.bob = 0;
    this.deadTime = 0;
    this.respawnTimer = 0;
    this.scale = 1;
    this.killCount = 0;
    this.hitMeshes = [];
    this.ragdollBody = null;
    this.kinematicBody = null;
    this.maxHp = 100;
    this.hp = this.maxHp;
    this.immortal = index === 0;
    this.totalDamage = 0;
    this.damageResetTimer = 0;

    // Every bot uses the same rig as the player; only the outfit palette differs.
    this.palette = this.immortal
      ? FIGHTER_PALETTES.immortal
      : FIGHTER_PALETTES.bots[(index - 1) % FIGHTER_PALETTES.bots.length];
    this.buildModel();
    this.buildLabel();
    this.createKinematicBody();
    this.syncVisual();
  }

  buildModel() {
    this.rig = createFighterRig(this.palette);
    // NPC root is anchored at the physical body centre (y = 0.87 while alive),
    // while the shared rig is authored with its origin at the feet.
    this.rig.group.position.y = -0.87;
    this.root.add(this.rig.group);
    this.head = this.rig.headGroup;
    this.arms = this.rig.arms;
    this.legs = this.rig.legs;
    applyFighterCarryPose(this.arms);

    // Every mesh of the head counts as a headshot zone.
    this.head.traverse((child) => {
      if (child.isMesh) child.userData.npcHead = true;
    });

    setShadow(this.root, true, true);
    this.rig.facePlate.castShadow = false;
    this.root.traverse((child) => {
      if (!child.isMesh) return;
      child.userData.npc = this;
      this.hitMeshes.push(child);
    });

    // Bots carry the exact same AK-47 in the same chest-ready pose as the
    // player. Added after hit-zone collection so damage zones stay unchanged.
    const ak = createAK47();
    const carry = FIGHTER_AK_CARRY.gun;
    ak.gun.position.set(carry.x, carry.y, carry.z);
    ak.gun.rotation.set(0, carry.yaw, 0);
    this.rig.group.add(ak.gun);
    this.gun = ak.gun;
  }

  buildLabel() {
    this.labelCanvas = document.createElement('canvas');
    this.labelCanvas.width = 512;
    this.labelCanvas.height = 256;
    this.labelContext = this.labelCanvas.getContext('2d');
    this.labelTexture = new THREE.CanvasTexture(this.labelCanvas);
    this.labelTexture.colorSpace = THREE.SRGBColorSpace;
    crispTexture(this.labelTexture);
    const labelMaterial = new THREE.SpriteMaterial({
      map: this.labelTexture,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    this.label = new THREE.Sprite(labelMaterial);
    this.label.position.set(0, 1.62, 0);
    this.label.scale.set(2.05, 1.025, 1);
    this.label.renderOrder = 3;
    this.root.add(this.label);
    this.updateLabel();
  }

  updateLabel() {
    if (!this.labelContext) return;
    const ctx = this.labelContext;
    const width = this.labelCanvas.width;
    const height = this.labelCanvas.height;
    const centerX = width / 2;
    const roundedPath = (x, y, w, h, radius) => {
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.lineTo(x + w - radius, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
      ctx.lineTo(x + w, y + h - radius);
      ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
      ctx.lineTo(x + radius, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
      ctx.lineTo(x, y + radius);
      ctx.quadraticCurveTo(x, y, x + radius, y);
      ctx.closePath();
    };

    ctx.clearRect(0, 0, width, height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    // Red nickname above the head.
    const name = this.immortal ? 'МАНЕКЕН · ∞' : `БОЛВАНЧИК ${this.index + 1}`;
    ctx.font = '800 46px "Manrope", "Segoe UI", sans-serif';
    ctx.lineWidth = 9;
    ctx.strokeStyle = 'rgba(36, 20, 17, 0.65)';
    ctx.strokeText(name, centerX, 48);
    ctx.fillStyle = '#e2463a';
    ctx.fillText(name, centerX, 48);

    // Health bar (always full for the immortal training dummy).
    const barW = 320;
    const barH = 26;
    const barX = (width - barW) / 2;
    const barY = 86;
    roundedPath(barX - 4, barY - 4, barW + 8, barH + 8, 16);
    ctx.fillStyle = 'rgba(29, 36, 31, 0.62)';
    ctx.fill();
    const ratio = this.immortal ? 1 : clamp(this.hp / this.maxHp, 0, 1);
    if (ratio > 0) {
      roundedPath(barX, barY, Math.max(12, barW * ratio), barH, 12);
      ctx.fillStyle = ratio > 0.5 ? '#9cc08f' : ratio > 0.25 ? '#e6b56d' : '#d96b57';
      ctx.fill();
    }
    ctx.font = '800 18px "Manrope", "Segoe UI", sans-serif';
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(29, 36, 31, 0.55)';
    const hpText = `${Math.round(this.hp)} HP`;
    ctx.strokeText(hpText, centerX, barY + barH / 2 + 1);
    ctx.fillStyle = '#fff8ea';
    ctx.fillText(hpText, centerX, barY + barH / 2 + 1);

    if (this.immortal) {
      ctx.font = '800 30px "Manrope", "Segoe UI", sans-serif';
      ctx.lineWidth = 6;
      ctx.strokeStyle = 'rgba(29, 36, 31, 0.55)';
      ctx.strokeText('СУММАРНЫЙ УРОН', centerX, 158);
      ctx.fillStyle = 'rgba(255, 244, 222, 0.86)';
      ctx.fillText('СУММАРНЫЙ УРОН', centerX, 158);
      ctx.font = '800 72px "Manrope", "Segoe UI", sans-serif';
      ctx.lineWidth = 10;
      ctx.strokeStyle = 'rgba(29, 36, 31, 0.55)';
      const damageText = String(this.totalDamage);
      ctx.strokeText(damageText, centerX, 214);
      ctx.fillStyle = this.totalDamage > 0 ? '#ffd27a' : 'rgba(255, 248, 234, 0.75)';
      ctx.fillText(damageText, centerX, 214);
    } else {
      ctx.font = '700 24px "Manrope", "Segoe UI", sans-serif';
      ctx.lineWidth = 5;
      ctx.strokeStyle = 'rgba(29, 36, 31, 0.45)';
      ctx.strokeText('ЦЕЛЬ', centerX, 164);
      ctx.fillStyle = 'rgba(255, 244, 222, 0.75)';
      ctx.fillText('ЦЕЛЬ', centerX, 164);
    }
    this.labelTexture.needsUpdate = true;
  }

  takeDamage(amount, isHead = false, direction = null, hitPoint = null) {
    if (!this.alive) return { damage: 0, killed: false, immortal: this.immortal };
    if (this.immortal) {
      this.totalDamage += amount;
      this.damageResetTimer = 3;
      this.updateLabel();
      if (hitPoint && direction) {
        this.game.effects.spawnParticles(hitPoint, direction.clone().negate(), 'robot', 4, 0.7);
      }
      return { damage: amount, killed: false, immortal: true };
    }
    this.hp = Math.max(0, this.hp - amount);
    this.updateLabel();
    if (this.hp <= 0) {
      this.kill(direction || new THREE.Vector3(0, 0, 1), null, hitPoint, false);
      return { damage: amount, killed: true, immortal: false };
    }
    if (hitPoint && direction) {
      this.game.effects.spawnParticles(hitPoint, direction.clone().negate(), 'robot', 4, 0.7);
    }
    return { damage: amount, killed: false, immortal: false };
  }

  createKinematicBody() {
    if (this.kinematicBody) return;
    const body = new CANNON.Body({
      mass: 0,
      type: CANNON.Body.KINEMATIC,
      material: this.game.materials.npc,
    });
    body.addShape(new CANNON.Box(new CANNON.Vec3(0.36, 0.82, 0.3)));
    body.position.set(this.root.position.x, 0.87, this.root.position.z);
    body.quaternion.setFromEuler(0, this.yaw, 0);
    setCollisionFilters(
      body,
      GROUP.NPC,
      GROUP.WORLD | GROUP.PLAYER | GROUP.PROP,
    );
    this.game.world.addBody(body);
    this.kinematicBody = body;
  }

  removeKinematicBody() {
    if (!this.kinematicBody) return;
    this.game.world.removeBody(this.kinematicBody);
    this.kinematicBody = null;
  }

  removeRagdollBody() {
    if (!this.ragdollBody) return;
    this.game.world.removeBody(this.ragdollBody);
    this.ragdollBody = null;
  }

  update(dt) {
    if (!this.visible) return;
    if (!this.alive) {
      this.updateDead(dt);
      return;
    }

    if (this.immortal && this.totalDamage > 0) {
      this.damageResetTimer -= dt;
      if (this.damageResetTimer <= 0) {
        this.totalDamage = 0;
        this.damageResetTimer = 0;
        this.updateLabel();
      }
    }

    const target = this.waypoints[this.currentWaypoint];
    const dx = target.x - this.root.position.x;
    const dz = target.z - this.root.position.z;
    const distance = Math.hypot(dx, dz);
    let moving = false;

    if (this.pauseTimer > 0) {
      this.pauseTimer -= dt;
    } else if (distance < 0.35) {
      this.currentWaypoint = (this.currentWaypoint + 1) % this.waypoints.length;
      this.pauseTimer = rand(0.2, 1.4);
    } else {
      const directionX = dx / distance;
      const directionZ = dz / distance;
      const desiredYaw = Math.atan2(-directionX, -directionZ);
      this.yaw = dampAngle(this.yaw, desiredYaw, 5.5, dt);
      const step = Math.min(distance, this.moveSpeed * dt);
      this.root.position.x += directionX * step;
      this.root.position.z += directionZ * step;
      moving = true;
    }

    this.phase += dt * (moving ? this.moveSpeed * 5.4 : 1.3);
    const swing = moving ? Math.sin(this.phase) * 0.48 : 0;
    this.legs[0].hip.rotation.x = swing;
    this.legs[1].hip.rotation.x = -swing;
    this.legs[0].knee.rotation.x = -Math.max(0, -Math.sin(this.phase)) * 0.52;
    this.legs[1].knee.rotation.x = -Math.max(0, Math.sin(this.phase)) * 0.52;
    // Identical AK-47 carry pose as the player.
    applyFighterCarryPose(this.arms);
    this.bob = moving ? Math.abs(Math.sin(this.phase * 2)) * 0.022 : Math.sin(this.game.elapsed * 1.8 + this.index) * 0.008;
    this.head.rotation.y = Math.sin(this.phase * 0.5) * 0.06;
    this.root.rotation.y = this.yaw;
    this.root.position.y = 0.87 + this.bob;
    this.root.scale.setScalar(1);

    if (this.kinematicBody) {
      this.kinematicBody.position.set(this.root.position.x, 0.87, this.root.position.z);
      this.kinematicBody.quaternion.setFromEuler(0, this.yaw, 0);
      this.kinematicBody.aabbNeedsUpdate = true;
    }
  }

  syncVisual() {
    if (!this.ragdollBody) return;
    this.root.position.set(
      this.ragdollBody.position.x,
      this.ragdollBody.position.y,
      this.ragdollBody.position.z,
    );
    this.root.quaternion.set(
      this.ragdollBody.quaternion.x,
      this.ragdollBody.quaternion.y,
      this.ragdollBody.quaternion.z,
      this.ragdollBody.quaternion.w,
    );
  }

  updateDead(dt) {
    this.deadTime += dt;
    if (this.ragdollBody) this.syncVisual();

    if (this.deadTime > 1.9) {
      this.scale = clamp(1 - (this.deadTime - 1.9) / 0.45, 0.01, 1);
      this.root.scale.setScalar(this.scale);
    }

    if (this.deadTime > 2.35) {
      this.visible = false;
      this.root.visible = false;
      this.removeRagdollBody();
      this.respawnTimer = 1.15;
      this.alive = false;
      this.state = 'respawning';
    }

    if (this.deadTime > 3.5 && this.state === 'respawning') {
      this.respawn();
    }
  }

  kill(direction, velocity = null, hitPoint = null, isCarHit = false) {
    if (!this.alive) return false;
    this.alive = false;
    this.visible = false;
    if (this.label) this.label.visible = false;
    this.state = 'dead';
    this.deadTime = 0;
    this.scale = 1;
    this.killCount += 1;
    this.removeKinematicBody();

    const body = new CANNON.Body({
      mass: 5.2,
      material: this.game.materials.npc,
      linearDamping: 0.04,
      angularDamping: 0.12,
    });
    body.addShape(new CANNON.Box(new CANNON.Vec3(0.34, 0.79, 0.29)));
    body.position.set(this.root.position.x, 0.88, this.root.position.z);
    body.quaternion.setFromEuler(0, this.yaw, 0);
    const directionNormalized = direction.clone().normalize();
    const impactSpeed = velocity ? Math.hypot(velocity.x, velocity.z) : 0;
    const launchSpeed = isCarHit ? clamp(4.6 + impactSpeed * 0.62, 4.6, 8.6) : 4.4;
    const launchUp = isCarHit ? 5.6 : 4;
    body.velocity.set(
      directionNormalized.x * launchSpeed + rand(-0.7, 0.7),
      launchUp,
      directionNormalized.z * launchSpeed + rand(-0.7, 0.7),
    );
    body.angularVelocity.set(
      rand(-5.5, 5.5) + directionNormalized.z * 5,
      rand(-4, 4),
      rand(-5.5, 5.5) - directionNormalized.x * 5,
    );
    this.game.world.addBody(body);
    this.ragdollBody = body;
    this.root.visible = true;
    this.root.scale.setScalar(1);
    this.legs[0].hip.rotation.x = rand(-0.3, 0.3);
    this.legs[1].hip.rotation.x = rand(-0.3, 0.3);
    this.arms[0].shoulder.rotation.set(rand(-0.8, 0.2), 0, 0.2);
    this.arms[1].shoulder.rotation.set(rand(-0.8, 0.2), 0, -0.2);
    this.arms[0].elbow.rotation.set(-0.25, 0, 0);
    this.arms[1].elbow.rotation.set(-0.25, 0, 0);

    if (hitPoint) {
      this.game.effects.spawnParticles(hitPoint, directionNormalized, 'robot', 10, 1.15);
      this.game.effects.spawnRing(new THREE.Vector3(hitPoint.x, 0.05, hitPoint.z), 0xf0c080, 0.7);
    }
    return true;
  }

  respawn() {
    const waypoint = this.waypoints[Math.floor(Math.random() * this.waypoints.length)];
    this.root.position.set(waypoint.x, 0.87, waypoint.z);
    this.root.quaternion.identity();
    this.root.visible = true;
    this.root.scale.setScalar(1);
    this.currentWaypoint = (this.waypoints.indexOf(waypoint) + 1) % this.waypoints.length;
    this.alive = true;
    this.visible = true;
    this.state = 'alive';
    this.deadTime = 0;
    this.respawnTimer = 0;
    this.pauseTimer = rand(0.4, 1.2);
    this.phase = rand(0, TAU);
    applyFighterCarryPose(this.arms);
    this.hp = this.maxHp;
    this.totalDamage = 0;
    this.damageResetTimer = 0;
    if (this.label) {
      this.label.visible = true;
      this.updateLabel();
    }
    this.removeRagdollBody();
    this.createKinematicBody();
    this.game.effects.spawnRing(new THREE.Vector3(waypoint.x, 0.05, waypoint.z), 0xf0c080, 0.8);
  }

  dispose() {
    this.removeKinematicBody();
    this.removeRagdollBody();
    this.game.scene.remove(this.root);
  }
}

// ---------------------------------------------------------------------------
// Remote player (another human in the online lobby)
// ---------------------------------------------------------------------------

const REMOTE_LERP = 16;
const RESPAWN_DELAY = 2.5;

class RemotePlayer {
  constructor(game, id, look = {}) {
    this.game = game;
    this.id = id;
    this.look = sanitizeLook(look);
    this.nickname = this.look.nickname;
    this.x = rand(-3, 3);
    this.y = 0.44;
    this.z = rand(8, 12);
    this.yaw = 0;
    this.cameraYaw = 0;
    this.pitch = 0;
    this.speed = 0;
    this.phase = 0;
    this.hp = 100;
    this.alive = true;
    this.frags = 0;
    this.deaths = 0;
    this.lastSeen = performance.now();
    this.driving = false;
    this.crouched = false;
    this.crouchBlend = 0;
    this.weaponDrawn = true;
    this.team = null;

    this.root = new THREE.Group();
    this.root.name = `remote-${id}`;
    this.visual = new THREE.Group();
    this.root.add(this.visual);
    this.game.scene.add(this.root);
    this.root.position.set(this.x, this.y, this.z);
    this.root.visible = false;

    this.rig = createFighterRig(FIGHTER_PALETTES.player);
    this.visual.add(this.rig.group);
    applyFighterLook(this.rig, this.look);
    applyFighterCarryPose(this.rig.arms);

    const ak = createAK47();
    const carry = FIGHTER_AK_CARRY.gun;
    ak.gun.position.set(carry.x, carry.y, carry.z);
    ak.gun.rotation.set(0, carry.yaw, 0);
    this.rig.group.add(ak.gun);
    this.gun = ak.gun;
    this.muzzle = ak.muzzle;
    this.gunBasePosition = ak.gun.position.clone();

    this.muzzleFlash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.game.effects.glowTexture,
      color: 0xffdf9e,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    }));
    this.muzzleFlash.scale.setScalar(0.5);
    this.muzzleFlash.visible = false;
    this.muzzleFlash.position.copy(ak.muzzle.position);
    this.muzzleFlash.position.z -= 0.06;
    ak.gun.add(this.muzzleFlash);
    this.muzzleTimer = 0;
    this.gunKick = 0;

    // Every mesh of the head counts as a headshot zone.
    this.headMeshes = [];
    this.bodyMeshes = [];
    this.rig.group.traverse((child) => {
      if (!child.isMesh) return;
      child.userData.remote = this;
      if (this.isDescendantOf(child, this.rig.headGroup)) {
        child.userData.remoteHead = true;
        this.headMeshes.push(child);
      } else {
        this.bodyMeshes.push(child);
      }
    });
    this.hitMeshes = this.headMeshes.concat(this.bodyMeshes);

    setShadow(this.root, true, true);
    this.rig.facePlate.castShadow = false;
    this.muzzleFlash.castShadow = false;
    this.buildLabel();
  }

  isDescendantOf(object, parent) {
    let current = object;
    while (current) {
      if (current === parent) return true;
      current = current.parent;
    }
    return false;
  }

  buildLabel() {
    this.labelCanvas = document.createElement('canvas');
    this.labelCanvas.width = 512;
    this.labelCanvas.height = 128;
    this.labelContext = this.labelCanvas.getContext('2d');
    this.labelTexture = new THREE.CanvasTexture(this.labelCanvas);
    this.labelTexture.colorSpace = THREE.SRGBColorSpace;
    crispTexture(this.labelTexture);
    this.label = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.labelTexture,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    }));
    this.label.position.set(0, 2.14, 0);
    this.label.scale.set(1.5, 0.375, 1);
    this.label.renderOrder = 4;
    this.root.add(this.label);
    this.updateLabel();
  }

  updateLabel() {
    const ctx = this.labelContext;
    const width = this.labelCanvas.width;
    const height = this.labelCanvas.height;
    ctx.clearRect(0, 0, width, height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.font = '800 46px "Manrope", "Segoe UI", sans-serif';
    ctx.lineWidth = 9;
    ctx.strokeStyle = 'rgba(22, 28, 24, 0.72)';
    ctx.strokeText(this.nickname, width / 2, 42);
    ctx.fillStyle = this.team === 'blue' ? '#9cc8ff' : this.team === 'red' ? '#ff9f8f' : '#f7f4ec';
    ctx.fillText(this.nickname, width / 2, 42);

    const barW = 300;
    const barH = 18;
    const barX = (width - barW) / 2;
    const barY = 82;
    ctx.fillStyle = 'rgba(22, 28, 24, 0.62)';
    ctx.fillRect(barX - 4, barY - 4, barW + 8, barH + 8);
    const ratio = clamp(this.hp / 100, 0, 1);
    if (ratio > 0) {
      ctx.fillStyle = ratio > 0.5 ? '#9cc08f' : ratio > 0.25 ? '#e6b56d' : '#d96b57';
      ctx.fillRect(barX, barY, barW * ratio, barH);
    }
    this.labelTexture.needsUpdate = true;
  }

  applyState(state) {
    this.x = state.x;
    this.y = state.y;
    this.z = state.z;
    this.yaw = state.yaw;
    this.cameraYaw = state.cy ?? state.yaw;
    this.pitch = state.p ?? 0;
    this.speed = state.sp ?? 0;
    this.phase = state.ph ?? 0;
    this.weaponDrawn = state.wd !== 0;
    this.crouched = state.cr === true || state.cr === 1;
    if (typeof state.hp === 'number' && state.al !== false) {
      this.hp = state.hp;
      this.updateLabel();
    }
    this.lastSeen = performance.now();
    // A fresh snapshot means the remote is in the world (unless hidden while
    // driving); show it right away instead of waiting for the next animation
    // frame in update().
    this.root.visible = this.alive && !this.driving;
    if (state.lk) {
      const nextLook = sanitizeLook(state.lk);
      const lookChanged = JSON.stringify(nextLook) !== JSON.stringify(this.look);
      const texturesPending = (nextLook.outfit && !isPhotoTextureReady(nextLook.outfit))
        || (nextLook.face === 'photo' && nextLook.photo && !isPhotoTextureReady(nextLook.photo));
      if (lookChanged || texturesPending) {
        this.look = nextLook;
        this.nickname = nextLook.nickname;
        applyFighterLook(this.rig, nextLook);
        this.updateLabel();
      }
    }
  }

  setTeam(team) {
    const next = team === 'blue' || team === 'red' ? team : null;
    if (next === this.team) return;
    this.team = next;
    this.updateLabel();
  }

  snapshot() {
    return {
      x: Math.round(this.x * 100) / 100,
      y: Math.round(this.y * 100) / 100,
      z: Math.round(this.z * 100) / 100,
      yaw: Math.round(this.yaw * 1000) / 1000,
      cy: Math.round(this.cameraYaw * 1000) / 1000,
      p: Math.round(this.pitch * 1000) / 1000,
      sp: Math.round(this.speed * 100) / 100,
      ph: Math.round(this.phase * 100) / 100,
      hp: Math.round(this.hp),
      al: this.alive,
      wd: this.weaponDrawn ? 1 : 0,
      cr: this.crouched ? 1 : 0,
    };
  }

  setAlive(alive, hp = 100) {
    this.alive = alive;
    this.hp = hp;
    this.root.visible = alive && !this.driving;
    this.updateLabel();
  }

  setDriving(driving) {
    this.driving = driving;
    this.root.visible = !driving && this.alive;
  }

  triggerShot() {
    this.muzzleTimer = 0.055;
    this.gunKick = 1;
  }

  update(dt) {
    if (!this.alive) {
      this.root.visible = false;
      return;
    }
    // Interpolate between the last network snapshots.
    const k = 1 - Math.exp(-REMOTE_LERP * dt);
    this.root.position.x = lerp(this.root.position.x, this.x, k);
    this.root.position.y = lerp(this.root.position.y, this.y, k);
    this.root.position.z = lerp(this.root.position.z, this.z, k);
    this.root.rotation.y = dampAngle(this.root.rotation.y, this.yaw, REMOTE_LERP, dt);
    this.root.visible = !this.driving && this.alive;

    const moveBlend = smoothstep(0.15, 3.8, this.speed);
    const sprintBlend = smoothstep(4.5, 7, this.speed);
    const swing = Math.sin(this.phase) * (0.58 + sprintBlend * 0.22) * moveBlend;
    const bounce = Math.abs(Math.sin(this.phase)) * (0.035 + sprintBlend * 0.025) * moveBlend;
    this.crouchBlend = damp(this.crouchBlend, this.crouched ? 1 : 0, 18, dt);
    const crouch = this.crouchBlend;
    this.visual.position.y = bounce + Math.sin(this.game.elapsed * 1.7 + this.x) * 0.006 - crouch * 0.24;
    this.visual.rotation.x = damp(this.visual.rotation.x, 0.085 * moveBlend + crouch * 0.14, 10, dt);
    const walkScale = lerp(1, 0.55, crouch);
    const crouchHip = crouch * 0.85;
    const crouchKnee = crouch * -1.45;
    this.rig.legs[0].hip.rotation.x = swing * walkScale + crouchHip;
    this.rig.legs[1].hip.rotation.x = -swing * walkScale + crouchHip;
    const leftKnee = -Math.max(0, -Math.sin(this.phase)) * (0.62 + sprintBlend * 0.4) * moveBlend * walkScale + crouchKnee;
    const rightKnee = -Math.max(0, Math.sin(this.phase)) * (0.62 + sprintBlend * 0.4) * moveBlend * walkScale + crouchKnee;
    this.rig.legs[0].knee.rotation.x = damp(this.rig.legs[0].knee.rotation.x, leftKnee, 18, dt);
    this.rig.legs[1].knee.rotation.x = damp(this.rig.legs[1].knee.rotation.x, rightKnee, 18, dt);
    applyFighterArmPose(this.rig.arms, !this.weaponDrawn, dt);
    this.gun.visible = this.weaponDrawn;
    // Head looks where the remote player is aiming.
    const headYaw = clamp(this.cameraYaw - this.yaw, -1.1, 1.1);
    this.rig.headGroup.rotation.y = damp(this.rig.headGroup.rotation.y, headYaw, 10, dt);
    this.rig.headGroup.rotation.x = damp(this.rig.headGroup.rotation.x, clamp(this.pitch * 0.45, -0.35, 0.35), 8, dt);

    this.gunKick = damp(this.gunKick, 0, 16, dt);
    this.gun.position.copy(this.gunBasePosition);
    this.gun.rotation.set(0, FIGHTER_AK_CARRY.gun.yaw, 0);
    this.muzzleTimer = Math.max(0, this.muzzleTimer - dt);
    this.muzzleFlash.visible = this.muzzleTimer > 0;
    if (this.muzzleFlash.visible) {
      this.muzzleFlash.scale.setScalar(rand(0.4, 0.6));
      this.muzzleFlash.material.rotation = rand(0, TAU);
    }
  }

  dispose() {
    this.game.scene.remove(this.root);
    if (this.labelTexture) this.labelTexture.dispose();
  }
}

// ---------------------------------------------------------------------------
// WebSocket relay networking: host-authoritative lobby
// ---------------------------------------------------------------------------
//
// All signaling and gameplay packets go through a tiny relay server (server/)
// that is reachable from RU/BY ISPs without WebRTC/STUN/TURN. The relay only
// routes JSON frames between peers of the same 5-character room; message flow
// above the transport stays the same as before:
//   guest -> host : hello{look}, state{s}, shot{o,e}, hit{target,damage,head},
//                   respawned{s}
//   host  -> all  : join{id,look,frags,deaths}, leave{id}, state{id,s},
//                   shot{id,o,e}, kill{id,by}, respawn{id,s}
//   host  -> one  : welcome{...}, reject{reason}, hurt{damage,head,by}
//
// Scores are kept as a plain map id -> {frags, deaths} on every peer and
// updated by the broadcast `kill` packet, so the Tab table stays in sync.

// URL relay-сервера: по умолчанию WS_SERVER_URL.
// Для локального теста можно переопределить через ?ws=ws://127.0.0.1:7860
// (или ?relay=..., localStorage.setItem('obezyanki_relay_url', '...')).
const NET_RELAY_URL = (() => {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('relay') || params.get('ws');
    if (fromQuery) return fromQuery;
    const saved = window.localStorage.getItem('obezyanki_relay_url');
    if (saved) return saved;
  } catch (error) { /* ignore storage / URL errors */ }
  if (typeof window !== 'undefined' && window.OBEZYANKI_RELAY_URL) {
    return window.OBEZYANKI_RELAY_URL;
  }
  return WS_SERVER_URL;
})();
const NET_JOIN_TIMEOUT_MS = 15000;

const normalizeRoomCode = (raw) => String(raw || '')
  .trim()
  .toUpperCase()
  .replace(/[^A-Z0-9]/g, '')
  .slice(0, 5);

class Net {
  constructor(game) {
    this.game = game;
    this.socket = null;
    this.connections = new Set();
    this.remotes = new Map();
    this.scores = new Map();
    this.active = false;
    this.role = null;
    this.roomCode = '';
    this.hostId = '';
    this.localId = '';
    this.roomConfig = { maxPlayers: 4, map: 'Дворик', mode: 'FFA' };
    this.localTeam = null;
    this.tickTimer = 0;
    this.deathTimer = 0;
    this.spectating = false;
    this.connecting = false;
    this.selfFrags = 0;
    this.selfDeaths = 0;
    this.joinTimer = 0;
  }

  setStatus(text, isError = false) {
    this.game.ui.setLobbyStatus(text, isError);
  }

  hasWebSocket() {
    return typeof window !== 'undefined' && typeof window.WebSocket === 'function';
  }

  destroyRoom() {
    if (this.joinTimer) {
      clearTimeout(this.joinTimer);
      this.joinTimer = 0;
    }
    this.connections.clear();
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch (error) { /* ignore */ }
    }
    for (const remote of this.remotes.values()) remote.dispose();
    this.remotes.clear();
  }

  resetState() {
    this.destroyRoom();
    this.active = false;
    this.role = null;
    this.roomCode = '';
    this.hostId = '';
    this.localTeam = null;
    this.connecting = false;
    this.spectating = false;
    this.deathTimer = 0;
    this.scores.clear();
    this.game.ui.hideRoom();
    this.game.ui.setScoreboardVisible(false);
  }

  leave(silent = false) {
    this.resetState();
    this.game.ui.setOnlineMode(false);
    this.game.ui.setLobbyStatus('');
    if (!silent) this.game.ui.showToast('Ты покинул лобби', 1600);
  }

  generateCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 5; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    return code;
  }

  describeError(error) {
    if (error && error.name === 'NotSupportedError') return 'Браузер не поддерживает WebSocket';
    return 'Ошибка подключения к серверу';
  }

  // ---- WebSocket relay transport -----------------------------------------

  openSocket(onOpen) {
    let socket;
    try {
      socket = new WebSocket(NET_RELAY_URL);
    } catch (error) {
      this.setStatus(this.describeError(error), true);
      return null;
    }
    this.socket = socket;
    let opened = false;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      opened = true;
      onOpen();
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (message && typeof message === 'object') this.handleServerMessage(message);
    };

    socket.onerror = () => {
      if (this.socket !== socket) return;
      if (!opened && this.connecting) {
        this.connecting = false;
        this.setStatus('Не удалось подключиться к серверу', true);
        this.resetState();
      }
    };

    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      const wasConnecting = this.connecting;
      const wasActive = this.active;
      const previousRole = this.role;
      if (wasConnecting) {
        this.connecting = false;
        this.setStatus('Не удалось подключиться к серверу', true);
        this.resetState();
        return;
      }
      if (!wasActive) return;
      if (previousRole === 'guest') {
        this.game.ui.showToast('Соединение с сервером потеряно', 2200);
        this.leave(true);
        this.setStatus('Соединение с сервером потеряно', true);
        this.game.returnToMainMenu(true);
      } else {
        this.leave(true);
        this.setStatus('Соединение с сервером потеряно', true);
        this.game.returnToMainMenu(true);
      }
    };

    return socket;
  }

  sendServer(message) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      return false;
    }
  }

  handleServerMessage(message) {
    const type = message.type;
    if (type === 'created') {
      if (this.role !== 'host') return;
      const code = normalizeRoomCode(message.roomId || this.roomCode);
      this.roomCode = code;
      this.localId = message.peerId || '';
      this.hostId = this.localId;
      this.connecting = false;
      this.active = true;
      this.scores.clear();
      this.scores.set(this.localId, {
        frags: 0,
        deaths: 0,
        look: this.game.look,
        host: true,
        team: this.localTeam,
      });
      this.game.ui.showRoom(code);
      this.setStatus(`Комната создана · в лобби 1/${this.roomConfig.maxPlayers}`);
      this.startMatch({ bots: false, online: true });
      return;
    }
    if (type === 'joined') {
      if (this.role !== 'guest') return;
      this.localId = message.peerId || '';
      this.roomCode = normalizeRoomCode(message.roomId || this.roomCode);
      this.markJoined();
      this.connecting = false;
      this.setStatus('Установка связи с лобби…');
      // Broadcast hello: the host answers with `welcome`, other guests ignore it.
      this.sendRaw({ t: 'hello', look: this.game.look });
      return;
    }
    if (type === 'peer-join') {
      const peerId = message.peerId;
      if (!peerId || peerId === this.localId) return;
      if (this.role === 'guest') this.setStatus('Установка связи с лобби…');
      return;
    }
    if (type === 'peer-leave') {
      const peerId = message.peerId;
      if (!peerId || peerId === this.localId) return;
      if (this.role === 'host') {
        this.handleDisconnect(peerId);
      } else if (this.role === 'guest' && peerId === this.hostId) {
        this.handleHostClosed();
      }
      return;
    }
    if (type === 'msg') {
      const fromId = message.fromId;
      if (!fromId || fromId === this.localId) return;
      const payload = message.payload;
      if (this.role === 'host') this.handleHostData(fromId, payload);
      else if (this.role === 'guest') this.handleGuestData(payload, fromId);
      return;
    }
    if (type === 'error') {
      if (this.role === 'guest' && message.reason === 'not-found') {
        this.connecting = false;
        this.setStatus('Комната не найдена — проверь код', true);
        this.resetState();
      } else if (message.reason === 'already-exists') {
        this.connecting = false;
        this.setStatus('Код комнаты уже занят, попробуй ещё раз', true);
        this.resetState();
      } else {
        this.connecting = false;
        this.setStatus('Ошибка сервера комнат', true);
        this.resetState();
      }
    }
  }

  sendRaw(data, targetId = null) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const message = { type: 'msg', payload: data };
    if (targetId) message.targetId = targetId;
    this.sendServer(message);
  }

  sendTo(peerId, data) {
    if (!peerId || peerId === this.localId) return;
    this.sendRaw(data, peerId);
  }

  // ---- Hosting -----------------------------------------------------------

  createRoom(config = {}) {
    if (this.connecting || this.active) return;
    if (!this.hasWebSocket()) {
      this.setStatus('Браузер не поддерживает WebSocket', true);
      return;
    }
    this.resetState();
    this.role = 'host';
    const mode = config.mode === 'TDM' ? 'TDM' : 'FFA';
    this.roomConfig = {
      maxPlayers: clamp(Number.parseInt(config.maxPlayers, 10) || 4, 2, 8),
      map: 'Дворик',
      mode,
    };
    this.localTeam = mode === 'TDM' ? (config.team === 'red' ? 'red' : 'blue') : null;
    this.connecting = true;
    this.setStatus('Подключение к серверу…');
    const code = this.generateCode();
    this.roomCode = code;
    const socket = this.openSocket(() => {
      this.setStatus('Создание комнаты…');
      this.sendServer({ type: 'create', roomId: code });
    });
    if (!socket) {
      this.connecting = false;
      return;
    }
  }

  startMatch() {
    this.game.startOnlineMatch();
  }

  pickTeam() {
    let blue = 0;
    let red = 0;
    for (const score of this.scores.values()) {
      if (score.team === 'blue') blue += 1;
      else if (score.team === 'red') red += 1;
    }
    return blue <= red ? 'blue' : 'red';
  }

  isFriendly(firstId, secondId) {
    if (this.roomConfig.mode !== 'TDM') return false;
    if (!firstId || !secondId) return false;
    if (firstId === secondId) return true;
    const first = this.scores.get(firstId);
    const second = this.scores.get(secondId);
    return Boolean(first && second && first.team && first.team === second.team);
  }

  registerGuest(peerId, look) {
    const id = peerId;
    const safeLook = sanitizeLook(look);
    const team = this.roomConfig.mode === 'TDM' ? this.pickTeam() : null;
    this.connections.add(id);
    this.scores.set(id, { frags: 0, deaths: 0, look: safeLook, host: false, team });
    const players = [];
    for (const [playerId, score] of this.scores) {
      if (playerId === id) continue;
      players.push({
        id: playerId,
        look: score.look,
        frags: score.frags,
        deaths: score.deaths,
        team: score.team || null,
      });
    }
    this.sendTo(id, {
      t: 'welcome',
      id,
      room: this.roomConfig,
      hostId: this.hostId,
      players,
      team,
    });
    this.sendTo(id, { t: 'config', room: this.roomConfig });
    const hostState = this.game.netSnapshot();
    this.sendTo(id, { t: 'state', id: this.hostId, s: hostState });
    for (const [remoteId, remote] of this.remotes) {
      this.sendTo(id, { t: 'state', id: remoteId, s: remote.snapshot() });
    }
    this.broadcast({ t: 'join', id, look: safeLook, frags: 0, deaths: 0, team }, id);
    this.game.ui.setLobbyStatus(`В лобби: ${this.connections.size + 1}/${this.roomConfig.maxPlayers}`);
    this.game.ui.showToast(`${safeLook.nickname} подключился к лобби`, 1600);
    this.refreshScoreboard();
  }

  handleDisconnect(id) {
    if (!this.connections.has(id)) return;
    this.connections.delete(id);
    const remote = this.remotes.get(id);
    if (remote) {
      this.game.ui.showToast(`${remote.nickname} покинул лобби`, 1600);
      remote.dispose();
      this.remotes.delete(id);
    }
    this.scores.delete(id);
    if (this.role === 'host' && this.active) {
      this.game.ui.setLobbyStatus(`В лобби: ${this.connections.size + 1}/${this.roomConfig.maxPlayers}`);
      this.broadcast({ t: 'leave', id });
      this.refreshScoreboard();
    }
  }

  // ---- Joining -----------------------------------------------------------

  joinRoom(rawCode) {
    if (this.connecting || this.active) return;
    const code = normalizeRoomCode(rawCode);
    if (code.length < 4) {
      this.setStatus('Введи код комнаты', true);
      return;
    }
    if (!this.hasWebSocket()) {
      this.setStatus('Браузер не поддерживает WebSocket', true);
      return;
    }
    this.resetState();
    this.role = 'guest';
    this.roomCode = code;
    this.connecting = true;
    this.setStatus('Подключение к серверу…');
    const socket = this.openSocket(() => {
      this.setStatus('Поиск комнаты…');
      this.sendServer({ type: 'join', roomId: code });
    });
    if (!socket) {
      this.connecting = false;
      return;
    }
    this.joinTimer = window.setTimeout(() => {
      if (!this.socket || this.role !== 'guest' || this.active) return;
      this.joinTimer = 0;
      this.connecting = false;
      this.setStatus('Комната не найдена — проверь код', true);
      this.resetState();
    }, NET_JOIN_TIMEOUT_MS);
  }

  markJoined() {
    if (this.joinTimer) {
      clearTimeout(this.joinTimer);
      this.joinTimer = 0;
    }
    this.connecting = false;
  }

  handleHostClosed() {
    if (this.role !== 'guest' || !this.active) return;
    this.game.ui.showToast('Хост закрыл комнату', 2200);
    this.leave(true);
    this.setStatus('Хост закрыл комнату', true);
    this.game.returnToMainMenu(true);
  }

  // ---- Messaging ---------------------------------------------------------

  broadcast(message, exceptId = null) {
    for (const id of this.connections) {
      if (id === exceptId || id === this.localId) continue;
      this.sendRaw(message, id);
    }
  }

  // ---- Host message handlers --------------------------------------------

  handleHostData(peerId, data) {
    if (!data || typeof data !== 'object') return;
    const id = peerId;
    if (data.t === 'hello') {
      if (this.connections.has(id)) return;
      if (this.connections.size >= this.roomConfig.maxPlayers - 1) {
        this.sendTo(id, { t: 'reject', reason: 'full' });
        return;
      }
      this.registerGuest(id, data.look);
      return;
    }
    const remote = this.remotes.get(id);
    if (!this.connections.has(id)) return;
    if (data.t === 'state') {
      if (!remote) {
        const score = this.scores.get(id);
        const created = new RemotePlayer(this.game, id, score ? score.look : {});
        created.setTeam(score ? score.team : null);
        this.remotes.set(id, created);
      }
      const target = this.remotes.get(id);
      target.applyState(data.s);
      this.broadcast({ t: 'state', id, s: data.s }, id);
      return;
    }
    if (data.t === 'shot') {
      if (!remote) return;
      this.playRemoteShot(remote, data);
      this.broadcast({ t: 'shot', id, o: data.o, e: data.e }, id);
      return;
    }
    if (data.t === 'hit' || data.t === 'hurt') {
      const damage = data.head === true ? 20 : 15;
      this.applyHitFromGuest(id, data.target, damage, data.head === true);
      return;
    }
    if (data.t === 'respawned') {
      if (!remote) return;
      remote.setAlive(true, 100);
      if (data.s) remote.applyState(data.s);
      this.broadcast({ t: 'respawn', id, s: data.s }, id);
    }
  }

  // Host: a guest's shot hit `targetId` (host itself or another guest).
  applyHitFromGuest(killerId, targetId, damage, isHead) {
    const killer = this.scores.get(killerId);
    if (!killer) return;
    // Friendly fire is disabled in TDM.
    if (this.isFriendly(killerId, targetId)) return;
    if (targetId === this.hostId) {
      const player = this.game.player;
      if (!player.alive || this.spectating) return;
      player.hp = Math.max(0, player.hp - damage);
      this.game.updateOnlineHud();
      this.game.ui.showDamage(damage, isHead);
      this.game.audio.hit(isHead);
      if (player.hp <= 0) {
        this.broadcast({ t: 'kill', id: this.hostId, by: killerId });
        this.applyDeathScores(this.hostId, killerId);
        this.startLocalDeath(killerId);
      }
      return;
    }
    const victim = this.remotes.get(targetId);
    if (!victim || !victim.alive) return;
    victim.hp = Math.max(0, victim.hp - damage);
    victim.updateLabel();
    if (this.connections.has(targetId)) {
      this.sendTo(targetId, { t: 'hurt', damage, head: isHead, by: killerId });
    }
    if (victim.hp <= 0) {
      victim.setAlive(false, 0);
      this.broadcast({ t: 'kill', id: targetId, by: killerId });
      this.applyDeathScores(targetId, killerId);
      this.broadcast({ t: 'state', id: targetId, s: victim.snapshot() });
      window.setTimeout(() => this.hostRespawnRemote(targetId), RESPAWN_DELAY * 1000);
    } else {
      this.broadcast({ t: 'state', id: targetId, s: victim.snapshot() });
    }
  }

  hostRespawnRemote(id) {
    if (!this.active || this.role !== 'host') return;
    const remote = this.remotes.get(id);
    if (!remote || remote.alive) return;
    remote.hp = 100;
    remote.x = rand(-4, 4);
    remote.z = rand(9, 13);
    remote.y = 0.44;
    remote.setAlive(true, 100);
    this.broadcast({ t: 'respawn', id, s: remote.snapshot() });
  }

  playRemoteShot(remote, data) {
    if (!Array.isArray(data.o) || !Array.isArray(data.e)) return;
    remote.triggerShot();
    const start = new THREE.Vector3(data.o[0], data.o[1], data.o[2]);
    const end = new THREE.Vector3(data.e[0], data.e[1], data.e[2]);
    this.game.effects.spawnTracer(start, end);
    this.game.audio.shoot();
  }

  // ---- Guest message handlers -------------------------------------------

  handleGuestData(data, fromId = '') {
    if (!data || typeof data !== 'object') return;
    if (data.t === 'welcome') {
      if (this.role !== 'guest' || this.active) return;
      this.active = true;
      this.markJoined();
      if (data.id) this.localId = data.id;
      this.hostId = data.hostId || fromId;
      this.roomConfig = data.room || this.roomConfig;
      this.localTeam = this.roomConfig.mode === 'TDM'
        ? (data.team === 'red' ? 'red' : 'blue')
        : null;
      this.scores.clear();
      for (const player of data.players || []) {
        this.scores.set(player.id, {
          frags: player.frags || 0,
          deaths: player.deaths || 0,
          look: sanitizeLook(player.look),
          host: player.id === this.hostId,
          team: player.team || null,
        });
        if (player.id === this.localId) continue;
        this.addGuestRemote(player.id, player.look, player.team);
      }
      this.scores.set(this.localId, {
        frags: 0,
        deaths: 0,
        look: this.game.look,
        host: false,
        team: this.localTeam,
      });
      this.game.ui.showRoom(this.roomCode);
      this.setStatus(`В лобби: ${this.remotes.size + 1}/${this.roomConfig.maxPlayers}`);
      this.startMatch();
      return;
    }
    if (data.t === 'config') {
      if (data.room && this.role === 'guest') this.roomConfig = data.room;
      return;
    }
    if (data.t === 'reject') {
      this.setStatus(data.reason === 'full' ? 'Комната заполнена' : 'Хост отклонил вход', true);
      this.resetState();
      return;
    }
    if (data.t === 'join') {
      if (data.id === this.localId) return;
      this.scores.set(data.id, {
        frags: data.frags || 0,
        deaths: data.deaths || 0,
        look: sanitizeLook(data.look),
        host: false,
        team: data.team || null,
      });
      if (this.active && data.id !== this.hostId) {
        const remote = this.addGuestRemote(data.id, data.look, data.team);
        this.game.ui.showToast(`${remote.nickname} подключился к лобби`, 1600);
      }
      this.updateLobbyCount();
      return;
    }
    if (data.t === 'leave') {
      const remote = this.remotes.get(data.id);
      if (remote) {
        this.game.ui.showToast(`${remote.nickname} покинул лобби`, 1600);
        remote.dispose();
        this.remotes.delete(data.id);
      }
      this.scores.delete(data.id);
      this.updateLobbyCount();
      return;
    }
    if (data.t === 'state') {
      if (data.id === this.localId) return;
      let remote = this.remotes.get(data.id);
      if (!remote && data.id !== this.localId && this.active) {
        const score = this.scores.get(data.id);
        remote = this.addGuestRemote(data.id, score ? score.look : {}, score ? score.team : null);
      }
      if (remote) remote.applyState(data.s);
      return;
    }
    if (data.t === 'shot') {
      const remote = this.remotes.get(data.id);
      if (remote) this.playRemoteShot(remote, data);
      return;
    }
    if (data.t === 'hurt') {
      const player = this.game.player;
      if (!player.alive || this.spectating) return;
      player.hp = Math.max(0, player.hp - (data.damage || 0));
      this.game.updateOnlineHud();
      this.game.ui.showDamage(data.damage || 0, data.head === true);
      if (player.hp <= 0) {
        this.startLocalDeath(data.by || '');
      }
      return;
    }
    if (data.t === 'death' || data.t === 'kill') {
      const victim = data.id;
      const killer = data.by;
      if (victim === this.localId) {
        // Our death was confirmed by the host (already handled by `hurt`).
        this.applyDeathScores(victim, killer);
        return;
      }
      if (killer === this.localId) {
        this.game.ui.showHit(true, false);
        const remote = this.remotes.get(victim);
        this.game.ui.showToast(`Ты убил ${remote ? remote.nickname : 'противника'}`, 1500);
      }
      const remote = this.remotes.get(victim);
      if (remote) remote.setAlive(false, 0);
      this.applyDeathScores(victim, killer);
      return;
    }
    if (data.t === 'respawn') {
      const remote = this.remotes.get(data.id);
      if (remote) {
        remote.setAlive(true, 100);
        if (data.s) remote.applyState(data.s);
      }
      return;
    }
  }

  updateLobbyCount() {
    this.game.ui.setLobbyStatus(`В лобби: ${this.remotes.size + 1}/${this.roomConfig.maxPlayers}`);
  }

  addGuestRemote(id, look, team = null) {
    if (this.remotes.has(id)) {
      const existing = this.remotes.get(id);
      existing.setTeam(team);
      return existing;
    }
    const remote = new RemotePlayer(this.game, id, look);
    remote.setTeam(team);
    this.remotes.set(id, remote);
    return remote;
  }

  // ---- Shared score helpers ---------------------------------------------

  ensureScore(id) {
    if (!this.scores.has(id)) {
      const remote = this.remotes.get(id);
      this.scores.set(id, {
        frags: 0,
        deaths: 0,
        look: remote ? remote.look : id === this.localId ? this.game.look : sanitizeLook({}),
        host: id === this.hostId,
        team: remote ? remote.team : id === this.localId ? this.localTeam : null,
      });
    }
    return this.scores.get(id);
  }

  applyDeathScores(victimId, killerId) {
    const victim = this.ensureScore(victimId);
    victim.deaths += 1;
    if (killerId && killerId !== victimId) {
      const killer = this.ensureScore(killerId);
      killer.frags += 1;
      // FFA: a kill instantly restores the killer's HP to 100.
      if (killerId === this.localId && this.roomConfig.mode !== 'TDM') {
        this.game.restoreHpOnKill();
      }
    }
    if (victimId === this.localId) this.selfDeaths = victim.deaths;
    if (killerId === this.localId) this.selfFrags = this.ensureScore(killerId).frags;
    this.refreshScoreboard();
    this.game.updateOnlineHud();
  }

  playerName(id) {
    if (id === this.localId) return this.game.look.nickname;
    const remote = this.remotes.get(id);
    if (remote) return remote.nickname;
    const score = this.scores.get(id);
    if (score && score.look) return score.look.nickname;
    if (id === this.hostId) return 'Хост';
    return 'Противник';
  }

  // ---- Local death / respawn ---------------------------------------------

  startLocalDeath(killerId) {
    if (this.spectating) return;
    const game = this.game;
    game.player.setAlive(false);
    game.input.reset();
    this.spectating = true;
    this.deathTimer = RESPAWN_DELAY;
    game.ui.setSpectating(true);
    game.ui.showDeathBanner(this.playerName(killerId));
    game.updateOnlineHud();
  }

  finishLocalRespawn() {
    const game = this.game;
    this.spectating = false;
    game.ui.setSpectating(false);
    game.ui.hideDeathBanner();
    game.player.hp = 100;
    game.player.setAlive(true);
    game.player.respawn();
    game.player.body.position.set(0, game.player.radius + 0.3, 12.5);
    game.player.cameraYaw = 0;
    game.player.cameraPitch = -0.08;
    game.player.cameraPivot.set(0, 1.75, 12.5);
    game.input.reset();
    game.updateOnlineHud();
    game.ui.showToast('В бой!', 900);
    const state = game.netSnapshot();
    if (this.role === 'guest') {
      if (this.hostId) this.sendTo(this.hostId, { t: 'respawned', s: state });
    } else if (this.role === 'host') {
      this.broadcast({ t: 'respawn', id: this.localId, s: state });
      this.broadcast({ t: 'state', id: this.localId, s: state });
    }
  }

  // ---- Per-frame update --------------------------------------------------

  update(dt) {
    if (!this.active) return;
    if (this.spectating) {
      this.deathTimer -= dt;
      this.game.ui.updateDeathTimer(Math.max(0, this.deathTimer));
      if (this.deathTimer <= 0) this.finishLocalRespawn();
    }
    this.tickTimer -= dt * 1000;
    if (this.tickTimer <= 0) {
      this.tickTimer = 66;
      this.sendState();
    }
  }

  sendState() {
    if (!this.active) return;
    const state = this.game.netSnapshot();
    if (this.role === 'host') {
      this.broadcast({ t: 'state', id: this.localId, s: state });
    } else if (this.hostId) {
      this.sendTo(this.hostId, { t: 'state', s: state });
    }
  }

  sendShot(muzzle, endPoint, netHit) {
    if (!this.active) return;
    const o = [Math.round(muzzle.x * 100) / 100, Math.round(muzzle.y * 100) / 100, Math.round(muzzle.z * 100) / 100];
    const e = [Math.round(endPoint.x * 100) / 100, Math.round(endPoint.y * 100) / 100, Math.round(endPoint.z * 100) / 100];
    if (this.role === 'host') {
      this.broadcast({ t: 'shot', id: this.localId, o, e });
      if (netHit) {
        if (netHit.id === this.localId) return;
        this.applyHostHitOnRemote(netHit.id, netHit.damage, netHit.head, this.localId);
      }
    } else if (this.hostId) {
      this.sendTo(this.hostId, { t: 'shot', o, e });
      if (netHit) {
        this.sendTo(this.hostId, { t: 'hit', target: netHit.id, damage: netHit.damage, head: netHit.head });
      }
    }
  }

  // Host: local host player's shot hit a remote guest.
  applyHostHitOnRemote(targetId, damage, isHead, killerId) {
    const victim = this.remotes.get(targetId);
    if (!victim || !victim.alive) return;
    if (this.isFriendly(killerId, targetId)) return;
    victim.hp = Math.max(0, victim.hp - damage);
    victim.updateLabel();
    if (this.connections.has(targetId)) {
      this.sendTo(targetId, { t: 'hurt', damage, head: isHead, by: killerId });
    }
    if (victim.hp <= 0) {
      victim.setAlive(false, 0);
      this.broadcast({ t: 'kill', id: targetId, by: killerId });
      this.applyDeathScores(targetId, killerId);
      this.broadcast({ t: 'state', id: targetId, s: victim.snapshot() });
      window.setTimeout(() => this.hostRespawnRemote(targetId), RESPAWN_DELAY * 1000);
    } else {
      this.broadcast({ t: 'state', id: targetId, s: victim.snapshot() });
    }
  }

  refreshScoreboard() {
    if (!this.game.ui.isScoreboardVisible()) return;
    this.game.ui.updateScoreboard(this.scoreRows());
  }

  scoreRows() {
    const rows = [];
    for (const [id, score] of this.scores) {
      rows.push({
        id,
        name: score.look ? score.look.nickname : this.playerName(id),
        frags: score.frags,
        deaths: score.deaths,
        self: id === this.localId,
        host: score.host,
        team: score.team || null,
      });
    }
    rows.sort((a, b) => b.frags - a.frags || a.deaths - b.deaths);
    return rows;
  }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

class InputManager {
  constructor(game) {
    this.game = game;
    this.keys = new Set();
    this.shootHeld = false;
    this.aimHeld = false;
    this.jumpRequested = false;
    this.crouchToggled = false;
    this.bound = false;
    this.bind();
  }

  get forward() {
    return this.keys.has('KeyW') || this.keys.has('ArrowUp');
  }

  get backward() {
    return this.keys.has('KeyS') || this.keys.has('ArrowDown');
  }

  get left() {
    return this.keys.has('KeyA') || this.keys.has('ArrowLeft');
  }

  get right() {
    return this.keys.has('KeyD') || this.keys.has('ArrowRight');
  }

  get sprint() {
    return this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
  }

  get crouch() {
    if (this.game.settings.crouchMode === 'toggle') return this.crouchToggled;
    return this.keys.has('ControlLeft') || this.keys.has('ControlRight') || this.keys.has('KeyC');
  }

  consumeJump() {
    const requested = this.jumpRequested;
    this.jumpRequested = false;
    return requested;
  }

  reset() {
    this.keys.clear();
    this.shootHeld = false;
    this.aimHeld = false;
    this.jumpRequested = false;
    this.crouchToggled = false;
  }

  bind() {
    if (this.bound) return;
    this.bound = true;

    window.addEventListener('keydown', (event) => {
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.code)) {
        event.preventDefault();
      }
      const game = this.game;
      if (event.code === 'Tab' && game.playing && game.net.active) {
        if (game.ui.isModalOpen()) return;
        event.preventDefault();
        if (!event.repeat) {
          game.ui.setScoreboardVisible(true);
          game.refreshScoreboard();
        }
        return;
      }
      if (event.code === 'Escape' && game.ui.isModalOpen()) {
        if (!event.repeat) game.closeOpenModal();
        return;
      }
      if (game.ui.isModalOpen() || (event.code === 'Tab' && game.ui.isScoreboardVisible())) {
        if (event.code === 'Tab') event.preventDefault();
        return;
      }
      if (!event.repeat) {
        const crouchKey = event.code === 'ControlLeft' || event.code === 'ControlRight' || event.code === 'KeyC';
        if (crouchKey && game.playing && game.settings.crouchMode === 'toggle') {
          this.crouchToggled = !this.crouchToggled;
        }
        if (event.code === 'Space' && game.playing) {
          this.jumpRequested = true;
          if (game.settings.crouchMode === 'toggle') this.crouchToggled = false;
        }
        if (event.code === 'KeyE' && game.playing) game.handleInteract();
        if (event.code === 'KeyR' && game.playing) game.handleCarReset();
        if (event.code === 'KeyM') game.toggleSound();
        if (game.playing) {
          const slot = ['Digit1', 'Digit2', 'Digit3', 'Digit4'].indexOf(event.code);
          if (slot >= 0) game.selectSlot(slot);
        }
        if (event.code === 'Escape' && game.playing) {
          if (game.pointerLockFallback || game.pointerLocked) {
            game.pauseFallback();
          }
        }
      }
      // Never let a key stay "held" while the tab is paused/hidden.
      if (game.playing) this.keys.add(event.code);
    });

    window.addEventListener('keyup', (event) => {
      this.keys.delete(event.code);
      if (event.code === 'Tab') this.game.ui.setScoreboardVisible(false);
    });

    window.addEventListener('wheel', (event) => {
      const game = this.game;
      if (!game.playing || game.driving || game.ui.isModalOpen() || !game.player.alive) return;
      if (event.deltaY === 0) return;
      const direction = event.deltaY > 0 ? 1 : -1;
      game.selectSlot((game.player.slotIndex + direction + 4) % 4);
    }, { passive: true });

    window.addEventListener('mousedown', (event) => {
      const game = this.game;
      if (!game.playing || game.ui.isModalOpen()) return;
      if (event.button === 2) event.preventDefault();
      if (game.driving) return;
      if (!game.player.alive || !game.player.weaponDrawn) return;
      if (event.button === 0) this.shootHeld = true;
      if (event.button === 2) this.aimHeld = true;
    });

    window.addEventListener('mouseup', (event) => {
      if (event.button === 0) this.shootHeld = false;
      if (event.button === 2) this.aimHeld = false;
    });

    window.addEventListener('mousemove', (event) => {
      if (!this.game.playing) return;
      if (!this.game.pointerLocked && !this.game.pointerLockFallback) return;
      const movementX = event.movementX || 0;
      const movementY = event.movementY || 0;
      // CS2-style sensitivity: movement in pixels * sensitivity value.
      const sensitivity = this.game.settings.sens * 0.022 * (Math.PI / 180);
      if (this.game.driving) {
        this.game.driveOrbitYaw -= movementX * sensitivity;
        this.game.drivePitch = clamp(
          this.game.drivePitch - movementY * sensitivity,
          -0.85,
          0.45,
        );
      } else {
        this.game.player.cameraYaw -= movementX * sensitivity;
        this.game.player.cameraPitch = clamp(
          this.game.player.cameraPitch - movementY * sensitivity,
          -1.08,
          0.72,
        );
      }
    });

    window.addEventListener('blur', () => {
      this.reset();
    });

    this.game.canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    document.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      if (!this.game.playing) return;
    });
  }
}

// ---------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------

class Game {
  constructor() {
    this.canvas = document.querySelector('#game');
    this.settings = { sens: 2.3, aspect: '16:9' };
    this.loadSettings();
    this.look = null;
    this.loadLook();
    this.ui = new UI();
    this.audio = new AudioEngine();
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#d9e5dc');
    // Linear fog pushed far back: distant houses stay crisp and readable,
    // only a faint haze remains near the horizon.
    this.scene.fog = new THREE.Fog('#d9e4da', 200, 900);
    this.camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 320);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    this.elapsed = 0;
    this.playing = false;
    this.started = false;
    this.menuMode = true;
    this.driving = false;
    this.pointerLocked = false;
    this.pointerLockFallback = false;
    this.settingsResume = false;
    this.pointerLockTimer = 0;
    this.botsEnabled = true;
    this.score = 0;
    this.lastShotAt = -10;
    this.scoreCount = 0;
    this.ready = false;
    this.impactRing = null;

    // Main-menu showcase: the player character stands in its own scene that
    // is composited over the live courtyard render.
    this.showcaseScene = new THREE.Scene();
    this.showcaseCamera = new THREE.PerspectiveCamera(
      32,
      window.innerWidth / window.innerHeight,
      0.1,
      60,
    );
    // Face the camera by default so the face and chest print are visible.
    this.showcaseYaw = Math.PI + 0.35;
    this.showcaseDragging = false;
    this.showcaseLastX = 0;

    this.driveOrbitYaw = 0;
    this.drivePitch = -0.16;
    this.driveLookCooldown = 0;
    this.driveRaycaster = new THREE.Raycaster();
    this.controlRaycaster = new THREE.Raycaster();
    this.enterRange = 3.8;
    this.cameraBlockers = [];
    this.shootStaticTargets = [];
    this.carHitMeshes = [];
    this.barrels = [];
    this.treeSway = [];
    this.clouds = [];
    this.envParticles = [];
    this.lastAliveCount = -1;
    this.promptNear = false;

    this.setupRenderer();
    this.setupPhysics();
    this.setupShowcase();
    this.effects = new Effects(this.scene);
    this.buildWorld();
    this.player = new Player(this);
    this.car = new Car(this);
    this.setupNPCs();
    this.net = new Net(this);
    this.carHitMeshes = [];
    this.car.model.traverse((child) => {
      if (child.isMesh) {
        child.userData.surface = 'car';
        this.carHitMeshes.push(child);
      }
    });
    this.shootStaticTargets = [];
    this.worldGroup.traverse((child) => {
      if (child.isMesh && !child.userData.noShoot) this.shootStaticTargets.push(child);
    });
    this.input = new InputManager(this);
    this.setupUI();
    this.clock = new THREE.Clock();
    this.updateEnvironment(0);
    this.renderer.setAnimationLoop(() => this.loop());
    window.setTimeout(() => this.ui.hideLoading(), 420);
  }

  setupRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    // Native display resolution: never render below the device pixel ratio
    // (capped at 2 for very high-DPI screens), and never let three.js rewrite
    // the canvas CSS size.
    maxAnisotropy = Math.min(16, this.renderer.capabilities.getMaxAnisotropy());
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.07;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0xd9e4da, 1);
  }

  setupPhysics() {
    this.world = new CANNON.World({
      gravity: new CANNON.Vec3(0, -19.5, 0),
      allowSleep: true,
    });
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    this.world.solver.iterations = 12;
    this.world.solver.tolerance = 0.001;
    this.world.defaultContactMaterial.friction = 0.38;
    this.world.defaultContactMaterial.restitution = 0.04;

    this.materials = {
      world: new CANNON.Material('world'),
      player: new CANNON.Material('player'),
      car: new CANNON.Material('car'),
      npc: new CANNON.Material('npc'),
      prop: new CANNON.Material('prop'),
    };

    const contact = (a, b, friction, restitution) => {
      this.world.addContactMaterial(new CANNON.ContactMaterial(a, b, {
        friction,
        restitution,
        contactEquationStiffness: 1e7,
        contactEquationRelaxation: 4,
      }));
    };
    // Car and player movement are driven manually, so their ground friction is zeroed.
    // Prop/ragdoll friction is kept very low: cannon-es clamps friction against raw
    // solver impulse, which makes small coefficients behave many times stronger.
    contact(this.materials.player, this.materials.world, 0, 0);
    contact(this.materials.player, this.materials.prop, 0, 0);
    contact(this.materials.player, this.materials.npc, 0, 0);
    contact(this.materials.player, this.materials.car, 0, 0);
    contact(this.materials.car, this.materials.world, 0, 0);
    contact(this.materials.car, this.materials.prop, 0.0008, 0.04);
    contact(this.materials.car, this.materials.npc, 0, 0);
    contact(this.materials.npc, this.materials.world, 0.0012, 0.08);
    contact(this.materials.npc, this.materials.prop, 0.0008, 0.08);
    contact(this.materials.prop, this.materials.world, 0.0005, 0.08);
    contact(this.materials.prop, this.materials.prop, 0.001, 0.08);
  }

  loadSettings() {
    const settings = {
      sens: 2.3,
      aspect: '16:9',
      crosshair: { ...DEFAULT_CROSSHAIR },
      crouchMode: DEFAULT_CROUCH_MODE,
    };
    try {
      const savedSens = window.localStorage.getItem('game_sens');
      if (savedSens !== null) {
        const parsed = Number.parseFloat(String(savedSens).replace(',', '.'));
        if (Number.isFinite(parsed)) {
          settings.sens = Math.round(clamp(parsed, 0.2, 8.0) * 10) / 10;
        }
      }
      const savedAspect = window.localStorage.getItem('game_aspect');
      if (savedAspect === '4:3' || savedAspect === '16:9') settings.aspect = savedAspect;
      const savedCrosshair = window.localStorage.getItem('game_crosshair');
      if (savedCrosshair) settings.crosshair = sanitizeCrosshair(JSON.parse(savedCrosshair));
      const savedCrouchMode = window.localStorage.getItem('game_crouch_mode');
      if (savedCrouchMode === 'toggle' || savedCrouchMode === 'hold') {
        settings.crouchMode = savedCrouchMode;
      }
    } catch (error) {
      // localStorage may be unavailable on some file:// contexts
    }
    this.settings = settings;
  }

  loadLook() {
    if (!this.look) {
      try {
        const parsed = JSON.parse(window.localStorage.getItem('quiet_look') || 'null');
        if (parsed && typeof parsed === 'object') this.look = sanitizeLook(parsed);
      } catch (error) {
        // ignore broken storage
      }
    }
    if (!this.look) this.look = defaultLook();
    return this.look;
  }

  saveLook() {
    try {
      window.localStorage.setItem('quiet_look', JSON.stringify(this.look));
    } catch (error) {
      // Storage may be full (photo) or unavailable; keep the look in memory.
    }
  }

  applyLookToPlayer() {
    if (this.menuPlayer) this.menuPlayer.setLook(this.look);
    if (this.player) this.player.setLook(this.look);
    // Asynchronously decoded photos (face / outfit) must also land on remote
    // players in the lobby as soon as their texture finishes loading.
    if (this.net) {
      for (const remote of this.net.remotes.values()) {
        if (remote && remote.rig && remote.look) applyFighterLook(remote.rig, remote.look);
      }
    }
  }

  getSavedSensitivity() {
    try {
      const saved = window.localStorage.getItem('game_sens');
      if (saved !== null) {
        const parsed = Number.parseFloat(String(saved).replace(',', '.'));
        if (Number.isFinite(parsed)) {
          return Math.round(clamp(parsed, 0.2, 8.0) * 10) / 10;
        }
      }
    } catch (error) {
      // ignore storage exceptions
    }
    return 2.3;
  }

  setSensitivity(value) {
    const parsed = Number.parseFloat(String(value).replace(',', '.'));
    if (Number.isFinite(parsed)) {
      this.settings.sens = Math.round(clamp(parsed, 0.2, 8.0) * 10) / 10;
    }
    return this.settings.sens;
  }

  setCrouchMode(mode) {
    this.settings.crouchMode = mode === 'toggle' ? 'toggle' : 'hold';
    if (this.settings.crouchMode !== 'toggle' && this.input) {
      this.input.crouchToggled = false;
    }
    this.syncCrouchModeUI();
    try {
      window.localStorage.setItem('game_crouch_mode', this.settings.crouchMode);
    } catch (error) {
      // ignore storage exceptions
    }
  }

  syncCrouchModeUI() {
    const mode = this.settings.crouchMode === 'toggle' ? 'toggle' : 'hold';
    for (const button of this.crouchModeButtons || []) {
      button.classList.toggle('is-active', button.dataset.crouchMode === mode);
    }
  }

  setupSettingsUI() {
    this.sensRange = document.querySelector('#sensRange');
    this.sensNumber = document.querySelector('#sensNumber');
    this.settingsStatus = document.querySelector('#settingsStatus');
    this.saveSettingsButton = document.querySelector('#saveSettings');
    this.aspectButtons = Array.from(document.querySelectorAll('.aspect-button[data-aspect]'));
    this.crouchModeToggle = document.querySelector('#crouchModeToggle');
    this.crouchModeButtons = this.crouchModeToggle
      ? Array.from(this.crouchModeToggle.querySelectorAll('.aspect-button'))
      : [];
    this.chLength = document.querySelector('#chLength');
    this.chThickness = document.querySelector('#chThickness');
    this.chGap = document.querySelector('#chGap');
    this.chDot = document.querySelector('#chDot');
    this.chLengthValue = document.querySelector('#chLengthValue');
    this.chThicknessValue = document.querySelector('#chThicknessValue');
    this.chGapValue = document.querySelector('#chGapValue');
    this.chColorButtons = [];
    if (!this.sensRange || !this.sensNumber) return;

    this.settingsStatusTimer = 0;

    // Crosshair colour swatches.
    const colorsHost = document.querySelector('#crosshairColors');
    if (colorsHost) {
      for (const entry of CROSSHAIR_COLORS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ch-color';
        button.dataset.color = entry.id;
        button.title = entry.name;
        button.setAttribute('aria-label', entry.name);
        button.style.setProperty('--ch-swatch', entry.value);
        button.addEventListener('click', () => {
          this.setCrosshair({ color: entry.id });
        });
        colorsHost.appendChild(button);
        this.chColorButtons.push(button);
      }
    }

    if (this.chLength) this.chLength.addEventListener('input', () => this.setCrosshair({ length: this.chLength.value }));
    if (this.chThickness) this.chThickness.addEventListener('input', () => this.setCrosshair({ thickness: this.chThickness.value }));
    if (this.chGap) this.chGap.addEventListener('input', () => this.setCrosshair({ gap: this.chGap.value }));
    if (this.chDot) this.chDot.addEventListener('change', () => this.setCrosshair({ dot: this.chDot.checked }));

    this.sensRange.addEventListener('input', () => {
      const value = Math.round(clamp(Number.parseFloat(this.sensRange.value) || 2.3, 0.2, 8.0) * 10) / 10;
      this.settings.sens = value;
      this.sensNumber.value = value.toFixed(1);
    });

    this.sensNumber.addEventListener('input', () => {
      const normalized = this.sensNumber.value.replace(/,/g, '.');
      if (normalized !== this.sensNumber.value) this.sensNumber.value = normalized;
      const parsed = Number.parseFloat(normalized);
      if (!Number.isFinite(parsed)) return;
      const value = Math.round(clamp(parsed, 0.2, 8.0) * 10) / 10;
      this.settings.sens = value;
      this.sensRange.value = String(value);
    });

    const normalizeNumber = () => {
      const parsed = Number.parseFloat(this.sensNumber.value.replace(/,/g, '.'));
      const value = Number.isFinite(parsed)
        ? Math.round(clamp(parsed, 0.2, 8.0) * 10) / 10
        : this.settings.sens;
      this.settings.sens = value;
      this.sensNumber.value = value.toFixed(1);
      this.sensRange.value = String(value);
    };
    this.sensNumber.addEventListener('change', normalizeNumber);
    this.sensNumber.addEventListener('blur', normalizeNumber);

    for (const button of this.aspectButtons) {
      button.addEventListener('click', () => {
        this.applyAspectMode(button.dataset.aspect === '4:3' ? '4:3' : '16:9');
      });
    }

    for (const button of this.crouchModeButtons) {
      button.addEventListener('click', () => {
        this.setCrouchMode(button.dataset.crouchMode);
      });
    }

    if (this.saveSettingsButton) {
      this.saveSettingsButton.addEventListener('click', () => {
        normalizeNumber();
        this.settings.sens = this.setSensitivity(this.sensNumber.value);
        try {
          window.localStorage.setItem('game_sens', String(this.settings.sens));
          window.localStorage.setItem('game_aspect', this.settings.aspect);
          window.localStorage.setItem('game_crosshair', JSON.stringify(this.settings.crosshair));
          window.localStorage.setItem('game_crouch_mode', this.settings.crouchMode);
        } catch (error) {
          // ignore storage exceptions
        }
        this.syncSettingsUI();
        if (this.settingsStatus) {
          this.settingsStatus.textContent = 'Сохранено';
          this.settingsStatus.classList.add('show');
          clearTimeout(this.settingsStatusTimer);
          this.settingsStatusTimer = window.setTimeout(() => {
            this.settingsStatus.classList.remove('show');
          }, 1600);
        }
      });
    }

    this.syncSettingsUI();
    this.applyAspectMode(this.settings.aspect);
  }

  setCrosshair(patch = {}) {
    this.settings.crosshair = sanitizeCrosshair({ ...this.settings.crosshair, ...patch });
    this.ui.applyCrosshair(this.settings.crosshair);
    this.syncCrosshairUI();
    try {
      window.localStorage.setItem('game_crosshair', JSON.stringify(this.settings.crosshair));
    } catch (error) {
      // ignore storage exceptions
    }
  }

  syncCrosshairUI() {
    const crosshair = this.settings.crosshair;
    if (this.chLength) this.chLength.value = String(crosshair.length);
    if (this.chThickness) this.chThickness.value = String(crosshair.thickness);
    if (this.chGap) this.chGap.value = String(crosshair.gap);
    if (this.chDot) this.chDot.checked = crosshair.dot;
    if (this.chLengthValue) this.chLengthValue.textContent = String(crosshair.length);
    if (this.chThicknessValue) this.chThicknessValue.textContent = String(crosshair.thickness);
    if (this.chGapValue) this.chGapValue.textContent = String(crosshair.gap);
    for (const button of this.chColorButtons) {
      button.classList.toggle('is-active', button.dataset.color === crosshair.color);
    }
    this.ui.applyCrosshair(crosshair);
  }

  syncSettingsUI() {
    // Whenever the cream start/pause menu opens, always show the stored value.
    const savedSens = this.getSavedSensitivity();
    this.settings.sens = savedSens;
    if (this.sensRange) this.sensRange.value = savedSens.toFixed(1);
    if (this.sensNumber) this.sensNumber.value = savedSens.toFixed(1);
    if (this.settingsStatus) this.settingsStatus.classList.remove('show');
    this.updateAspectButtons();
    this.syncCrosshairUI();
    this.syncCrouchModeUI();
  }

  updateAspectButtons() {
    if (!this.aspectButtons) return;
    for (const button of this.aspectButtons) {
      const mode = button.dataset.aspect === '4:3' ? '4:3' : '16:9';
      button.classList.toggle('is-active', mode === this.settings.aspect);
    }
  }

  applyAspectMode(mode) {
    this.settings.aspect = mode === '4:3' ? '4:3' : '16:9';
    this.updateAspectButtons();
    this.applyAspect();
  }

  applyAspect() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (this.settings.aspect === '4:3') {
      this.camera.aspect = 4 / 3;
    } else {
      this.camera.aspect = width / height;
    }
    this.camera.updateProjectionMatrix();
    if (this.showcaseCamera) {
      this.showcaseCamera.aspect = this.camera.aspect;
      this.showcaseCamera.updateProjectionMatrix();
    }
    // Keep the render buffer at the full native screen resolution in every
    // aspect mode; only the camera projection changes for 4:3.
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    // The canvas always stretches over the full viewport; in 4:3 mode the
    // 4:3 image is stretched across 100vw/100vh.
    this.canvas.style.width = '100vw';
    this.canvas.style.height = '100vh';
  }

  setupUI() {
    this.setupSettingsUI();
    this.ui.setDummyCount(this.npcs.length);
    this.ui.setScore(0);
    this.ui.setSoundMuted(false);
    this.ui.setMainMenu(true);
    this.ui.setOnlineMode(false);
    document.body.classList.add('in-main-menu');
    this.setupMenuUI();
    this.ui.onOverlayOpen = (mode) => {
      if (mode === 'pause') this.syncPauseLobby();
    };

    document.querySelector('#playButton').addEventListener('click', () => {
      this.audio.init();
      if (this.pointerLockFallback) {
        this.resumeFallback();
        return;
      }
      this.resumeGame();
    });
    document.querySelector('#pauseSettingsButton').addEventListener('click', () => this.openSettings());
    document.querySelector('#leaveToMenuButton').addEventListener('click', () => this.leaveToMenu());
    const pauseCopyLink = document.querySelector('#pauseCopyLink');
    if (pauseCopyLink) {
      pauseCopyLink.addEventListener('click', () => {
        const code = this.net && this.net.roomCode;
        if (!code) return;
        this.copyWithFeedback(
          `${location.origin}${location.pathname}?room=${encodeURIComponent(code)}`,
          pauseCopyLink,
          'Ссылка приглашения скопирована',
        );
      });
    }
    const pauseCopyCode = document.querySelector('#pauseCopyCode');
    if (pauseCopyCode) {
      pauseCopyCode.addEventListener('click', () => {
        const code = this.net && this.net.roomCode;
        if (!code) return;
        this.copyWithFeedback(code, pauseCopyCode, 'Код комнаты скопирован');
      });
    }

    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === this.canvas;
      this.pointerLocked = locked;
      if (locked) {
        clearTimeout(this.pointerLockTimer);
        this.pointerLockFallback = false;
        this.started = true;
        this.playing = true;
        this.input.reset();
        this.ui.hideOverlay();
        document.body.classList.add('playing');
        this.clock.getDelta();
      } else if (this.started && this.playing && !this.pointerLockFallback) {
        if (this.ui.isModalOpen()) return;
        this.playing = false;
        this.input.reset();
        this.ui.setOverlay('pause');
        this.audio.setEngine(false, 0);
        document.body.classList.remove('playing');
      }
    });

    document.addEventListener('pointerlockerror', () => {
      this.enablePointerFallback();
    });

    // Hotbar slots are clickable too.
    if (this.ui.el.hotbar) {
      this.ui.el.hotbar.querySelectorAll('.hotbar-slot').forEach((slotButton, index) => {
        slotButton.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!this.playing || this.ui.isModalOpen()) return;
          this.selectSlot(index);
        });
      });
    }

    // Drag anywhere on the live background to rotate the menu character.
    this.canvas.addEventListener('pointerdown', (event) => {
      if (!this.menuMode || this.ui.isModalOpen() || event.button !== 0) return;
      if (event.target !== this.canvas) return;
      this.showcaseDragging = true;
      this.showcaseLastX = event.clientX;
      try { this.canvas.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
    });
    window.addEventListener('pointermove', (event) => {
      if (!this.showcaseDragging) return;
      const dx = event.clientX - this.showcaseLastX;
      this.showcaseLastX = event.clientX;
      this.showcaseYaw += dx * 0.008;
    });
    const stopShowcaseDrag = () => {
      this.showcaseDragging = false;
    };
    window.addEventListener('pointerup', stopShowcaseDrag);
    window.addEventListener('pointercancel', stopShowcaseDrag);

    window.addEventListener('resize', () => this.onResize());
    this.menuMode = true;
    this.ensureShowcaseAttached();
    this.applyAspect();
    this.onResize();
  }

  setupMenuUI() {
    this.nicknameInput = document.querySelector('#nicknameInput');
    this.openCreateLobby = document.querySelector('#openCreateLobby');
    this.lobbyModal = document.querySelector('#lobbyModal');
    this.closeLobbyModalButton = document.querySelector('#closeLobbyModal');
    this.cancelLobbyButton = document.querySelector('#cancelLobbyButton');
    this.lobbyModeToggle = document.querySelector('#lobbyModeToggle');
    this.lobbyTeamToggle = document.querySelector('#lobbyTeamToggle');
    this.lobbyModeDescription = document.querySelector('#lobbyModeDescription');
    this.lobbyModeDescriptionTDM = document.querySelector('#lobbyModeDescriptionTDM');
    this.lobbyMapSelect = document.querySelector('#lobbyMapSelect');
    this.maxPlayersSelect = document.querySelector('#maxPlayersSelect');
    this.startRoomButton = document.querySelector('#startRoomButton');
    this.roomCodeInput = document.querySelector('#roomCodeInput');
    this.joinLobbyButton = document.querySelector('#joinLobbyButton');
    this.facePhotoInput = document.querySelector('#facePhotoInput');
    this.clearPhotoButton = document.querySelector('#clearPhotoButton');
    this.clothesPhotoInput = document.querySelector('#clothesPhotoInput');
    this.clearClothesPhotoButton = document.querySelector('#clearClothesPhotoButton');
    this.lobbyDraft = { mode: 'FFA', team: 'blue' };

    // Nickname
    if (this.nicknameInput) {
      this.nicknameInput.value = this.look.nickname;
      this.nicknameInput.addEventListener('input', () => {
        const cleaned = this.nicknameInput.value.replace(/[\r\n\t]/g, ' ').slice(0, 16);
        this.look.nickname = cleaned.trim() || 'Игрок';
        this.saveLook();
        this.applyLookToPlayer();
      });
      this.nicknameInput.addEventListener('blur', () => {
        this.nicknameInput.value = this.look.nickname;
      });
    }

    // Hoodie / pants swatches
    const buildSwatches = (hostId, list, key) => {
      const host = document.querySelector(hostId);
      if (!host) return;
      list.forEach((entry, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'swatch';
        button.dataset.index = String(index);
        button.title = entry.name;
        button.setAttribute('aria-label', entry.name);
        button.style.setProperty('--swatch', entry.color);
        button.addEventListener('click', () => {
          this.look[key] = index;
          this.saveLook();
          this.applyLookToPlayer();
          this.syncLookUI();
        });
        host.appendChild(button);
      });
    };
    buildSwatches('#hoodieSwatches', LOOK.hoodies, 'hoodie');
    buildSwatches('#pantsSwatches', LOOK.pants, 'pants');

    // Face styles
    const faceHost = document.querySelector('#faceOptions');
    if (faceHost) {
      for (const entry of LOOK.faces) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'face-option';
        button.dataset.face = entry.id;
        button.textContent = entry.name;
        button.addEventListener('click', () => {
          this.look.face = entry.id;
          this.saveLook();
          this.applyLookToPlayer();
          this.syncLookUI();
        });
        faceHost.appendChild(button);
      }
    }

    // Photo upload -> face plate texture
    if (this.facePhotoInput) {
      this.facePhotoInput.addEventListener('change', () => {
        const file = this.facePhotoInput.files && this.facePhotoInput.files[0];
        this.facePhotoInput.value = '';
        if (!file) return;
        if (!/^image\//.test(file.type)) {
          this.ui.showToast('Нужен файл-картинка', 1600);
          return;
        }
        this.loadFacePhotoFile(file);
      });
    }
    if (this.clearPhotoButton) {
      this.clearPhotoButton.addEventListener('click', () => {
        this.look.photo = null;
        if (this.look.face === 'photo') this.look.face = 'classic';
        this.saveLook();
        this.applyLookToPlayer();
        this.syncLookUI();
      });
    }

    // Photo upload -> print on the hoodie (saved in localStorage with the look)
    if (this.clothesPhotoInput) {
      this.clothesPhotoInput.addEventListener('change', () => {
        const file = this.clothesPhotoInput.files && this.clothesPhotoInput.files[0];
        this.clothesPhotoInput.value = '';
        if (!file) return;
        if (!/^image\//.test(file.type)) {
          this.ui.showToast('Нужен файл-картинка', 1600);
          return;
        }
        this.loadClothesPhotoFile(file);
      });
    }
    if (this.clearClothesPhotoButton) {
      this.clearClothesPhotoButton.addEventListener('click', () => {
        this.look.outfit = null;
        this.saveLook();
        this.applyLookToPlayer();
        this.syncLookUI();
      });
    }

    // Match weapon
    for (const button of document.querySelectorAll('#weaponOptions .choice-button')) {
      button.addEventListener('click', () => {
        this.look.weapon = button.dataset.weapon === 'ak47' ? 'ak47' : 'standard';
        this.saveLook();
        this.syncLookUI();
      });
    }
    if (!this.look.weapon) this.look.weapon = 'standard';

    // Training
    const trainingButton = document.querySelector('#trainingButton');
    if (trainingButton) trainingButton.addEventListener('click', () => this.startTraining());

    // Settings from menu
    const openSettings = document.querySelector('#openSettingsFromMenu');
    if (openSettings) openSettings.addEventListener('click', () => this.openSettings());

    // Lobby creation modal
    if (this.openCreateLobby) {
      this.openCreateLobby.addEventListener('click', () => this.openLobbyModal());
    }
    if (this.closeLobbyModalButton) {
      this.closeLobbyModalButton.addEventListener('click', () => this.closeLobbyModal());
    }
    if (this.cancelLobbyButton) {
      this.cancelLobbyButton.addEventListener('click', () => this.closeLobbyModal());
    }
    if (this.lobbyModal) {
      this.lobbyModal.addEventListener('mousedown', (event) => {
        if (event.target === this.lobbyModal) this.closeLobbyModal();
      });
    }
    if (this.lobbyModeToggle) {
      for (const button of this.lobbyModeToggle.querySelectorAll('.mode-button')) {
        button.addEventListener('click', () => {
          this.lobbyDraft.mode = button.dataset.mode === 'TDM' ? 'TDM' : 'FFA';
          this.syncLobbyModalUI();
        });
      }
    }
    if (this.lobbyTeamToggle) {
      for (const button of this.lobbyTeamToggle.querySelectorAll('.team-button')) {
        button.addEventListener('click', () => {
          this.lobbyDraft.team = button.dataset.team === 'red' ? 'red' : 'blue';
          this.syncLobbyModalUI();
        });
      }
    }
    if (this.startRoomButton) {
      this.startRoomButton.addEventListener('click', () => {
        this.audio.init();
        const mode = this.lobbyDraft.mode;
        const team = mode === 'TDM' ? this.lobbyDraft.team : null;
        const maxPlayers = this.maxPlayersSelect ? Number(this.maxPlayersSelect.value) : 4;
        const map = this.lobbyMapSelect ? this.lobbyMapSelect.value : 'Дворик';
        this.closeLobbyModal();
        this.net.createRoom({ maxPlayers, mode, team, map });
      });
    }
    if (this.joinLobbyButton) {
      this.joinLobbyButton.addEventListener('click', () => {
        this.audio.init();
        this.net.joinRoom(this.roomCodeInput ? this.roomCodeInput.value : '');
      });
    }
    if (this.roomCodeInput) {
      this.roomCodeInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') this.net.joinRoom(this.roomCodeInput.value);
      });
      this.roomCodeInput.addEventListener('input', () => {
        this.roomCodeInput.value = normalizeRoomCode(this.roomCodeInput.value);
      });
    }

    // Close settings modal
    const closeSettings = document.querySelector('#closeSettings');
    const closeSettingsButton = document.querySelector('#closeSettingsButton');
    if (closeSettings) closeSettings.addEventListener('click', () => this.closeSettings());
    if (closeSettingsButton) closeSettingsButton.addEventListener('click', () => this.closeSettings());
    const settingsModal = document.querySelector('#settingsModal');
    if (settingsModal) {
      settingsModal.addEventListener('mousedown', (event) => {
        if (event.target === settingsModal) this.closeSettings();
      });
    }

    this.syncLookUI();
    this.tryAutoJoinFromUrl();
  }

  tryAutoJoinFromUrl() {
    let invite = '';
    try {
      const params = new URLSearchParams(window.location.search);
      invite = normalizeRoomCode(params.get('room'));
    } catch (error) {
      invite = '';
    }
    if (invite.length < 4) return;
    if (this.roomCodeInput) this.roomCodeInput.value = invite;
    this.audio.init();
    this.net.joinRoom(invite);
  }

  syncPauseLobby() {
    const panel = document.querySelector('#pauseLobby');
    if (!panel) return;
    const code = this.net && this.net.active ? this.net.roomCode : '';
    panel.classList.toggle('hidden', !code);
    if (!code) return;
    const codeView = document.querySelector('#pauseRoomCode');
    if (codeView) codeView.textContent = code;
    const roleView = document.querySelector('#pauseLobbyRole');
    if (roleView) roleView.textContent = this.net.role === 'host' ? 'хост' : 'гость';
  }

  copyWithFeedback(text, button, message = 'Скопировано!') {
    const done = () => {
      this.ui.showToast(message, 1500);
      if (!button) return;
      if (!button.dataset.label) button.dataset.label = button.textContent;
      button.textContent = 'Скопировано!';
      clearTimeout(button._copyResetTimer);
      button._copyResetTimer = window.setTimeout(() => {
        if (button.dataset.label) button.textContent = button.dataset.label;
      }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => this.fallbackCopy(text, done));
    } else {
      this.fallbackCopy(text, done);
    }
  }

  fallbackCopy(text, done) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      done();
    } catch (error) {
      this.ui.showToast('Не удалось скопировать — выдели код вручную', 1800);
    }
  }

  loadFacePhotoFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      if (!rawUrl) return;
      this.compressFacePhoto(rawUrl).then((dataUrl) => {
        this.look.photo = dataUrl;
        this.look.face = 'photo';
        this.saveLook();
        this.applyLookToPlayer();
        this.syncLookUI();
        this.ui.showToast('Фото на лице!', 1500);
      }).catch(() => {
        // Fallback: raw image as-is.
        this.look.photo = rawUrl;
        this.look.face = 'photo';
        this.saveLook();
        this.applyLookToPlayer();
        this.syncLookUI();
      });
    };
    reader.onerror = () => this.ui.showToast('Не удалось прочитать файл', 1600);
    reader.readAsDataURL(file);
  }

  loadClothesPhotoFile(file) {
    const reader = new FileReader();
    const applyOutfit = (dataUrl) => {
      this.look.outfit = dataUrl;
      this.saveLook();
      this.applyLookToPlayer();
      this.syncLookUI();
    };
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      if (!rawUrl) return;
      // 320x204 matches the chest print plane (0.22 x 0.14 m).
      this.compressFacePhoto(rawUrl, 320, 204).then((dataUrl) => {
        applyOutfit(dataUrl);
        this.ui.showToast('Фото на одежде!', 1500);
      }).catch(() => {
        applyOutfit(rawUrl);
        this.ui.showToast('Фото на одежде!', 1500);
      });
    };
    reader.onerror = () => this.ui.showToast('Не удалось прочитать файл', 1600);
    reader.readAsDataURL(file);
  }

  compressFacePhoto(dataUrl, width = 256, height = width) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          // Center-crop to the target aspect so pictures are never stretched.
          const targetAspect = width / height;
          let sx = 0;
          let sy = 0;
          let sw = image.width;
          let sh = image.height;
          if (image.width / image.height > targetAspect) {
            sw = image.height * targetAspect;
            sx = (image.width - sw) / 2;
          } else {
            sh = image.width / targetAspect;
            sy = (image.height - sh) / 2;
          }
          ctx.drawImage(image, sx, sy, sw, sh, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        } catch (error) {
          reject(error);
        }
      };
      image.onerror = () => reject(new Error('image load failed'));
      image.src = dataUrl;
    });
  }

  syncLookUI() {
    const look = this.look;
    if (this.nicknameInput && document.activeElement !== this.nicknameInput) {
      this.nicknameInput.value = look.nickname;
    }
    for (const button of document.querySelectorAll('#hoodieSwatches .swatch')) {
      button.classList.toggle('is-active', Number(button.dataset.index) === look.hoodie);
    }
    for (const button of document.querySelectorAll('#pantsSwatches .swatch')) {
      button.classList.toggle('is-active', Number(button.dataset.index) === look.pants);
    }
    for (const button of document.querySelectorAll('#faceOptions .face-option')) {
      button.classList.toggle('is-active', button.dataset.face === look.face);
    }
    for (const button of document.querySelectorAll('#weaponOptions .choice-button')) {
      button.classList.toggle('is-active', button.dataset.weapon === (look.weapon || 'standard'));
    }
    if (this.clearPhotoButton) this.clearPhotoButton.hidden = !look.photo;
    if (this.clearClothesPhotoButton) this.clearClothesPhotoButton.hidden = !look.outfit;
  }

  syncLobbyModalUI() {
    const tdm = this.lobbyDraft.mode === 'TDM';
    if (this.lobbyModeToggle) {
      for (const button of this.lobbyModeToggle.querySelectorAll('.mode-button')) {
        button.classList.toggle('is-active', (button.dataset.mode === 'TDM') === tdm);
      }
    }
    if (this.lobbyTeamToggle) this.lobbyTeamToggle.hidden = !tdm;
    if (this.lobbyTeamToggle) {
      for (const button of this.lobbyTeamToggle.querySelectorAll('.team-button')) {
        button.classList.toggle('is-active', button.dataset.team === this.lobbyDraft.team);
      }
    }
    if (this.lobbyModeDescription) this.lobbyModeDescription.hidden = tdm;
    if (this.lobbyModeDescriptionTDM) this.lobbyModeDescriptionTDM.hidden = !tdm;
  }

  openLobbyModal() {
    if (!this.lobbyModal) return;
    this.lobbyModal.classList.remove('hidden');
    document.body.classList.add('modal-open');
    if (this.openCreateLobby) this.openCreateLobby.setAttribute('aria-expanded', 'true');
    this.syncLobbyModalUI();
  }

  closeLobbyModal() {
    if (!this.lobbyModal || this.lobbyModal.classList.contains('hidden')) return;
    this.lobbyModal.classList.add('hidden');
    if (this.openCreateLobby) this.openCreateLobby.setAttribute('aria-expanded', 'false');
    this.syncModalBodyClass();
  }

  syncModalBodyClass() {
    document.body.classList.toggle('modal-open', Boolean(this.ui && this.ui.isModalOpen()));
  }

  closeOpenModal() {
    if (!this.lobbyModal || this.lobbyModal.classList.contains('hidden')) {
      this.closeSettings();
    } else {
      this.closeLobbyModal();
    }
  }

  // ---- Mode transitions ---------------------------------------------------

  ensureShowcaseAttached() {
    if (!this.player) return;
    this.player.setShowcase(true);
    if (this.player.visual) {
      this.player.visual.position.set(0, 0, 0);
      this.player.visual.rotation.set(0, this.showcaseYaw, 0);
    }
  }

  enterWorldCamera() {
    if (this.player) this.player.setShowcase(false);
  }

  beginPlaying() {
    this.started = true;
    this.playing = true;
    this.input.reset();
    this.ui.hideOverlay();
    document.body.classList.add('playing');
    this.clock.getDelta();
  }

  hideMainMenu() {
    this.ui.setMainMenu(false);
    document.body.classList.remove('in-main-menu');
  }

  startTraining() {
    this.audio.init();
    this.menuMode = false;
    this.hideMainMenu();
    this.enterWorldCamera();
    this.setBotsVisible(true);
    this.ui.setOnlineMode(false);
    this.ui.setScoreboardVisible(false);
    this.ui.hideRoom();
    this.ui.hideDeathBanner();
    this.ui.setSpectating(false);
    this.driving = false;
    this.ui.setCarMode(false);
    this.player.hp = 100;
    this.player.setAlive(true);
    this.player.setDriving(false);
    this.player.respawn();
    this.player.setSlot(0);
    this.ui.setHotbarSlot(0);
    this.player.body.position.set(this.player.spawnPoint.x, this.player.radius + 0.3, this.player.spawnPoint.z);
    this.player.cameraYaw = 0;
    this.player.cameraPitch = -0.08;
    this.ui.setMission(this.trainingMissionText());
    this.ui.showToast('Тренировка с ботами', 1600);
    this.beginPlaying();
    if (this.pointerLockFallback) {
      this.pointerLockFallback = false;
      return;
    }
    const result = this.requestPointerLock();
    if (result === false) this.enablePointerFallback();
  }

  startOnlineMatch() {
    this.audio.init();
    this.menuMode = false;
    this.hideMainMenu();
    this.enterWorldCamera();
    // Online FFA: no bots, no immortal dummy — only real players.
    this.setBotsVisible(false);
    this.ui.setOnlineMode(true);
    this.driving = false;
    this.ui.setCarMode(false);
    this.net.spectating = false;
    this.ui.setSpectating(false);
    this.ui.hideDeathBanner();
    this.ui.setScoreboardVisible(false);
    this.player.hp = 100;
    this.player.setAlive(true);
    this.player.setDriving(false);
    this.player.respawn();
    this.player.setSlot(0);
    this.ui.setHotbarSlot(0);
    this.player.body.position.set(0, this.player.radius + 0.3, 12.5);
    this.player.cameraYaw = 0;
    this.player.cameraPitch = -0.08;
    this.ui.setOnlineModeLabel(this.net.roomConfig, this.net.localTeam);
    this.updateOnlineHud();
    this.ui.setMission(this.matchMissionText());
    this.ui.showToast('Матч начался! Удачи', 1800);
    this.beginPlaying();
    const result = this.requestPointerLock();
    if (result === false) this.enablePointerFallback();
  }

  setBotsVisible(active) {
    this.botsEnabled = active;
    for (const npc of this.npcs) {
      npc.visible = active;
      if (active) {
        npc.root.visible = npc.alive;
        if (npc.kinematicBody) {
          npc.kinematicBody.collisionFilterMask = GROUP.WORLD | GROUP.PLAYER | GROUP.PROP;
          npc.kinematicBody.aabbNeedsUpdate = true;
        }
      } else {
        npc.root.visible = false;
        if (npc.kinematicBody) {
          npc.kinematicBody.collisionFilterMask = 0;
          npc.kinematicBody.aabbNeedsUpdate = true;
        }
      }
    }
    this.ui.setDummyCount(active ? this.npcs.filter((npc) => npc.alive).length : 0);
  }

  resumeGame() {
    this.audio.init();
    if (this.pointerLockFallback) {
      this.resumeFallback();
      return;
    }
    this.beginPlaying();
    const result = this.requestPointerLock();
    if (result === false) this.enablePointerFallback();
  }

  returnToMainMenu(silent = false) {
    this.playing = false;
    this.pointerLockFallback = false;
    this.pointerLocked = false;
    this.settingsResume = false;
    clearTimeout(this.pointerLockTimer);
    this.input.reset();
    this.audio.setEngine(false, 0);
    document.body.classList.remove('playing');
    this.documentExitPointerLock();
    this.ui.hideOverlay();
    if (this.driving) {
      this.driving = false;
      this.player.setDriving(false);
      if (!this.world.bodies.includes(this.player.body)) this.world.addBody(this.player.body);
      this.ui.setCarMode(false);
    }
    if (this.net.active) this.net.leave(true);
    this.menuMode = true;
    this.showcaseReset();
    this.player.setAlive(true);
    this.player.hp = 100;
    this.player.setDriving(false);
    this.player.setSlot(0);
    this.ui.setHotbarSlot(0);
    this.setBotsVisible(true);
    this.ui.setOnlineMode(false);
    this.ui.setScoreboardVisible(false);
    this.ui.setSpectating(false);
    this.ui.hideDeathBanner();
    this.ui.setMainMenu(true);
    this.ui.hideRoom();
    if (this.openCreateLobby) this.openCreateLobby.setAttribute('aria-expanded', 'false');
    if (this.lobbyModal) this.lobbyModal.classList.add('hidden');
    this.syncModalBodyClass();
    this.ensureShowcaseAttached();
    if (!silent) this.ui.setLobbyStatus('');
  }

  leaveToMenu() {
    this.returnToMainMenu();
  }

  documentExitPointerLock() {
    if (document.pointerLockElement === this.canvas && document.exitPointerLock) {
      try { document.exitPointerLock(); } catch (error) { /* ignore */ }
    }
  }

  requestPointerLock() {
    clearTimeout(this.pointerLockTimer);
    if (!this.canvas.requestPointerLock) {
      this.enablePointerFallback();
      return false;
    }
    try {
      const result = this.canvas.requestPointerLock();
      if (result && typeof result.catch === 'function') {
        result.catch(() => this.enablePointerFallback());
      }
      // If the browser silently ignores the lock request (headless browsers
      // and some embedded views do), fall back to free-mouse look.
      this.pointerLockTimer = window.setTimeout(() => {
        if (this.playing && !this.pointerLocked && !this.pointerLockFallback) {
          this.enablePointerFallback();
        }
      }, 700);
      return true;
    } catch (error) {
      this.enablePointerFallback();
      return false;
    }
  }

  enablePointerFallback() {
    clearTimeout(this.pointerLockTimer);
    this.pointerLockFallback = true;
    this.started = true;
    this.playing = true;
    this.input.reset();
    this.ui.hideOverlay();
    this.hideMainMenu();
    document.body.classList.add('playing');
    this.ui.showToast('Играем без захвата мыши. ESC — пауза', 3000);
    this.clock.getDelta();
  }

  resumeFallback() {
    this.playing = true;
    this.input.reset();
    this.ui.hideOverlay();
    document.body.classList.add('playing');
    this.clock.getDelta();
  }

  pauseFallback() {
    this.playing = false;
    this.input.reset();
    this.documentExitPointerLock();
    if (this.ui.isModalOpen()) return;
    this.ui.setOverlay('pause');
    this.audio.setEngine(false, 0);
    document.body.classList.remove('playing');
  }

  // ---- Settings modal -----------------------------------------------------

  openSettings() {
    const modal = document.querySelector('#settingsModal');
    if (!modal) return;
    this.settingsResume = this.playing && !this.menuMode;
    if (document.pointerLockElement === this.canvas) {
      this.pointerLocked = false;
      this.pointerLockFallback = false;
      this.documentExitPointerLock();
    }
    modal.classList.remove('hidden');
    document.body.classList.add('modal-open');
    this.input.reset();
    this.syncSettingsUI();
    this.updateSettingsLock();
  }

  closeSettings() {
    const modal = document.querySelector('#settingsModal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    this.syncModalBodyClass();
    try {
      window.localStorage.setItem('game_sens', String(this.settings.sens));
      window.localStorage.setItem('game_aspect', this.settings.aspect);
      window.localStorage.setItem('game_crosshair', JSON.stringify(this.settings.crosshair));
      window.localStorage.setItem('game_crouch_mode', this.settings.crouchMode);
    } catch (error) {
      // ignore storage exceptions
    }
    const shouldResume = this.settingsResume && !this.menuMode;
    this.settingsResume = false;
    if (shouldResume) {
      this.beginPlaying();
      const result = this.requestPointerLock();
      if (result === false) this.enablePointerFallback();
    }
  }

  updateSettingsLock() {
    const modalOpen = this.ui.isModalOpen();
    if (modalOpen) {
      if (document.pointerLockElement === this.canvas) {
        this.pointerLocked = false;
        this.documentExitPointerLock();
      }
      this.playing = false;
    }
  }

  // ---- Hotbar -------------------------------------------------------------

  trainingMissionText() {
    return 'Тренировка · FFA: 3 бегающих бота и бессмертный манекен. Убийство возвращает 100 HP.';
  }

  matchMissionText() {
    const config = (this.net && this.net.roomConfig) || {};
    const map = config.map || 'Дворик';
    if (config.mode === 'TDM') {
      const teamName = this.net.localTeam === 'red' ? 'красные' : 'синие';
      return `TDM · ${map}: ты за ${teamName}, огонь по своим отключён. 15 урона в тело, 20 в голову. Tab — таблица.`;
    }
    return `FFA · ${map}: 15 урона в тело, 20 в голову. Убийство возвращает 100 HP. Tab — таблица.`;
  }

  restoreHpOnKill() {
    const online = Boolean(this.net && this.net.active);
    if (online && this.net.roomConfig.mode === 'TDM') return;
    const healed = this.player.hp < this.player.maxHp;
    this.player.hp = this.player.maxHp;
    if (online) {
      this.updateOnlineHud();
      if (healed) this.ui.showToast('+100 HP за убийство!', 1300);
    }
  }

  selectSlot(index) {
    const slot = clamp(index, 0, 3);
    this.player.setSlot(slot);
    this.ui.setHotbarSlot(slot);
    if (slot !== 0) {
      // Empty slot: rifle is stowed, hands are free.
      this.input.shootHeld = false;
      this.input.aimHeld = false;
      this.ui.setMission('Пустые руки — руки опущены. Нажми 1, чтобы вернуть АК-47.');
    } else {
      this.ui.setMission(this.net.active ? this.matchMissionText() : this.trainingMissionText());
    }
  }

  // ---- Online helpers -----------------------------------------------------

  netSnapshot() {
    const player = this.player;
    const body = player.body.position;
    return {
      x: Math.round(body.x * 100) / 100,
      y: Math.round((body.y - player.radius) * 100) / 100,
      z: Math.round(body.z * 100) / 100,
      yaw: Math.round(player.root.rotation.y * 1000) / 1000,
      cy: Math.round(player.cameraYaw * 1000) / 1000,
      p: Math.round(player.cameraPitch * 1000) / 1000,
      sp: Math.round(player.speed * 100) / 100,
      ph: Math.round(player.phase * 100) / 100,
      hp: Math.round(player.hp),
      wd: player.weaponDrawn ? 1 : 0,
      cr: player.crouched ? 1 : 0,
      lk: this.look,
    };
  }

  updateOnlineHud() {
    if (!this.net || !this.net.active) return;
    const score = this.net.scores.get(this.net.localId);
    const frags = score ? score.frags : this.net.selfFrags;
    this.ui.setOnlineStats(this.player.hp, frags);
  }

  refreshScoreboard() {
    this.ui.updateScoreboard(this.net.scoreRows());
  }

  updateOurRecord() {
    if (!this.net || !this.net.active) return;
    const score = this.net.scores.get(this.net.localId);
    if (score) score.look = this.look;
  }

  toggleSound() {
    const muted = this.audio.toggleMute();
    this.ui.setSoundMuted(muted);
    if (this.playing) this.ui.showToast(muted ? 'Звук выключен' : 'Звук включён', 1200);
  }

  onResize() {
    this.applyAspect();
  }

  buildWorld() {
    this.worldGroup = new THREE.Group();
    this.worldGroup.name = 'world';
    this.scene.add(this.worldGroup);

    this.createSky();
    this.createLighting();
    this.createGround();
    this.createPlaza();
    this.createBuildings();
    this.createTrees();
    this.createCentralGarden();
    this.createBenches();
    this.createLamps();
    this.createRamps();
    this.createBarrels();
    this.createCrates();
    this.createHedgesAndBoundary();
    this.createPollen();
  }

  addStaticBody(x, y, z, halfX, halfY, halfZ, quaternion = null, bodyMaterial = this.materials.world) {
    const body = new CANNON.Body({ mass: 0, material: bodyMaterial });
    body.addShape(new CANNON.Box(new CANNON.Vec3(halfX, halfY, halfZ)));
    body.position.set(x, y, z);
    if (quaternion) body.quaternion.copy(quaternion);
    this.world.addBody(body);
    return body;
  }

  addBlocker(object) {
    if (!object) return object;
    if (Array.isArray(object)) {
      for (const item of object) this.addBlocker(item);
      return object;
    }
    if (object.isMesh) {
      this.cameraBlockers.push(object);
    } else if (object.isGroup) {
      object.traverse((child) => {
        if (child.isMesh) this.cameraBlockers.push(child);
      });
    }
    return object;
  }

  setupShowcase() {
    const hemisphere = new THREE.HemisphereLight('#fff4e2', '#7b8a80', 1.55);
    this.showcaseScene.add(hemisphere);
    const key = new THREE.DirectionalLight('#fff0d0', 2.35);
    key.position.set(2.6, 4.4, 3.6);
    this.showcaseScene.add(key);
    const rim = new THREE.DirectionalLight('#bcd9ea', 0.85);
    rim.position.set(-3.2, 2.2, -3.4);
    this.showcaseScene.add(rim);
  }

  updateMenuScene() {
    const t = this.elapsed;
    // Live courtyard view slowly orbiting behind the menu.
    const radius = 20;
    this.camera.position.set(
      Math.sin(t * 0.05) * radius,
      6.4 + Math.sin(t * 0.08) * 0.35,
      Math.cos(t * 0.05) * radius,
    );
    this.camera.lookAt(0, 2.1, 0);
    this.camera.updateMatrixWorld();

    if (this.player && this.player.visual) {
      const dist = 4.5;
      const halfHeight = Math.tan(THREE.MathUtils.degToRad(this.showcaseCamera.fov * 0.5)) * dist;
      const halfWidth = halfHeight * this.showcaseCamera.aspect;
      this.showcaseCamera.position.set(0, 1.32, dist);
      this.showcaseCamera.lookAt(0, 1.02, 0);
      this.showcaseCamera.updateMatrixWorld();
      // Keep the character perfectly centered between the side panels on any
      // aspect ratio so the avatar is the focal point of the menu scene.
      this.player.visual.position.set(0, Math.sin(t * 1.5) * 0.006, 0);
      this.player.visual.rotation.set(0, this.showcaseYaw, 0);
    }
  }

  showcaseReset() {
    this.showcaseYaw = Math.PI + 0.35;
    this.showcaseDragging = false;
  }

  roundedRectGeometry(width, depth, radius) {
    const shape = new THREE.Shape();
    const x = -width / 2;
    const y = -depth / 2;
    shape.moveTo(x + radius, y);
    shape.lineTo(x + width - radius, y);
    shape.quadraticCurveTo(x + width, y, x + width, y + radius);
    shape.lineTo(x + width, y + depth - radius);
    shape.quadraticCurveTo(x + width, y + depth, x + width - radius, y + depth);
    shape.lineTo(x + radius, y + depth);
    shape.quadraticCurveTo(x, y + depth, x, y + depth - radius);
    shape.lineTo(x, y + radius);
    shape.quadraticCurveTo(x, y, x + radius, y);
    const geometry = new THREE.ShapeGeometry(shape, 12);
    const position = geometry.attributes.position;
    const uvs = new Float32Array(position.count * 2);
    for (let i = 0; i < position.count; i += 1) {
      uvs[i * 2] = (position.getX(i) + width / 2) / width;
      uvs[i * 2 + 1] = (position.getY(i) + depth / 2) / depth;
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.rotateX(-Math.PI / 2);
    geometry.computeVertexNormals();
    return geometry;
  }

  createSky() {
    const skyGeometry = new THREE.SphereGeometry(250, 32, 18);
    const skyMaterial = new THREE.ShaderMaterial({
      uniforms: {
        topColor: { value: new THREE.Color('#76add2') },
        horizonColor: { value: new THREE.Color('#f6e0c1') },
        lowerColor: { value: new THREE.Color('#e2ebe0') },
        offset: { value: 10 },
        exponent: { value: 0.62 },
      },
      vertexShader: `
        varying vec3 vWorldPosition;
        void main() {
          vec4 worldPosition = modelMatrix * vec4(position, 1.0);
          vWorldPosition = worldPosition.xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 horizonColor;
        uniform vec3 lowerColor;
        uniform float offset;
        uniform float exponent;
        varying vec3 vWorldPosition;
        void main() {
          float h = normalize(vWorldPosition + vec3(0.0, offset, 0.0)).y;
          float upper = pow(max(h, 0.0), exponent);
          float lower = smoothstep(-0.25, 0.02, h);
          vec3 horizonMix = mix(lowerColor, horizonColor, lower);
          gl_FragColor = vec4(mix(horizonMix, topColor, upper), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    const sky = new THREE.Mesh(skyGeometry, skyMaterial);
    sky.frustumCulled = false;
    this.scene.add(sky);

    const sunMaterial = new THREE.SpriteMaterial({
      map: this.effects.glowTexture,
      color: 0xffe4b0,
      transparent: true,
      opacity: 0.86,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const sun = new THREE.Sprite(sunMaterial);
    sun.position.set(86, 92, -118);
    sun.scale.set(58, 58, 1);
    this.scene.add(sun);

    const sunCoreMaterial = new THREE.SpriteMaterial({
      map: this.effects.glowTexture,
      color: 0xfff7dd,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const sunCore = new THREE.Sprite(sunCoreMaterial);
    sunCore.position.copy(sun.position);
    sunCore.scale.set(18, 18, 1);
    this.scene.add(sunCore);

    const cloudMaterial = new THREE.MeshStandardMaterial({
      color: '#fff7e8',
      roughness: 1,
      metalness: 0,
      flatShading: true,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
    });
    const cloudGeometry = new THREE.IcosahedronGeometry(1, 1);
    const cloudPositions = [
      [-52, 34, -78, 1.25],
      [18, 42, -110, 1.6],
      [84, 37, -58, 1.05],
      [-95, 29, -16, 0.9],
      [70, 31, 42, 0.85],
      [-26, 47, 30, 1.15],
    ];
    for (const [x, y, z, scale] of cloudPositions) {
      const group = new THREE.Group();
      const blobs = 3 + Math.floor(Math.random() * 3);
      for (let i = 0; i < blobs; i += 1) {
        const blob = new THREE.Mesh(cloudGeometry, cloudMaterial);
        blob.position.set(rand(-5, 5), rand(-0.8, 0.8), rand(-1.8, 1.8));
        blob.scale.set(rand(3.2, 6.2), rand(1.4, 2.4), rand(2.2, 3.8));
        group.add(blob);
      }
      group.position.set(x, y, z);
      group.scale.setScalar(scale);
      this.scene.add(group);
      this.clouds.push({ group, baseX: x, phase: rand(0, TAU), speed: rand(0.15, 0.32) });
    }
  }

  createLighting() {
    const hemisphere = new THREE.HemisphereLight('#fff1d8', '#74856b', 1.55);
    this.scene.add(hemisphere);

    const sun = new THREE.DirectionalLight('#ffdfb2', 2.75);
    sun.position.set(32, 46, -24);
    sun.target.position.set(0, 0, 0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -42;
    sun.shadow.camera.right = 42;
    sun.shadow.camera.top = 42;
    sun.shadow.camera.bottom = -42;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 120;
    sun.shadow.bias = -0.00045;
    sun.shadow.normalBias = 0.035;
    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sunLight = sun;

    const fill = new THREE.DirectionalLight('#b9d2d3', 0.28);
    fill.position.set(-28, 22, 34);
    this.scene.add(fill);
  }

  createGround() {
    const geometry = new THREE.PlaneGeometry(180, 180, 54, 54).toNonIndexed();
    geometry.rotateX(-Math.PI / 2);
    const position = geometry.attributes.position;
    const colors = new Float32Array(position.count * 3);
    const palette = [
      new THREE.Color('#9daf86'),
      new THREE.Color('#96aa7e'),
      new THREE.Color('#a5b78d'),
      new THREE.Color('#91a47a'),
      new THREE.Color('#a0b287'),
    ];
    for (let i = 0; i < position.count; i += 3) {
      const color = palette[Math.floor(Math.random() * palette.length)];
      for (let j = 0; j < 3; j += 1) {
        colors[(i + j) * 3] = color.r;
        colors[(i + j) * 3 + 1] = color.g;
        colors[(i + j) * 3 + 2] = color.b;
      }
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    const grassMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      flatShading: true,
    });
    const grass = new THREE.Mesh(geometry, grassMaterial);
    grass.receiveShadow = true;
    grass.position.y = 0;
    this.worldGroup.add(grass);
    this.addBlocker(grass);

    const groundBody = new CANNON.Body({ mass: 0, material: this.materials.world });
    groundBody.addShape(new CANNON.Plane());
    groundBody.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    this.world.addBody(groundBody);

    const tuftGeometry = new THREE.ConeGeometry(0.13, 0.42, 4);
    const tuftMaterial = new THREE.MeshStandardMaterial({
      color: '#84996f',
      roughness: 1,
      flatShading: true,
    });
    const tufts = new THREE.InstancedMesh(tuftGeometry, tuftMaterial, 110);
    const dummy = new THREE.Object3D();
    let placed = 0;
    while (placed < 110) {
      const x = rand(-42, 42);
      const z = rand(-42, 42);
      const inPlaza = Math.abs(x) < 19.6 && Math.abs(z) < 16.4;
      const nearPath = Math.abs(x) < 3.4 && Math.abs(z) < 29;
      if (inPlaza || nearPath) continue;
      dummy.position.set(x, 0.18, z);
      dummy.rotation.y = rand(0, TAU);
      const scale = rand(0.65, 1.4);
      dummy.scale.set(scale, scale, scale);
      dummy.updateMatrix();
      tufts.setMatrixAt(placed, dummy.matrix);
      placed += 1;
    }
    tufts.receiveShadow = true;
    tufts.castShadow = false;
    this.worldGroup.add(tufts);
  }

  createPlaza() {
    const borderGeometry = this.roundedRectGeometry(37.4, 31.4, 5.2);
    const borderMaterial = material('#d8d1c2', { roughness: 1 });
    const border = new THREE.Mesh(borderGeometry, borderMaterial);
    border.position.y = 0.016;
    border.receiveShadow = true;
    this.worldGroup.add(border);

    const pavementTexture = createPavementTexture();
    const pavementMaterial = new THREE.MeshStandardMaterial({
      map: pavementTexture,
      color: '#ffffff',
      roughness: 0.98,
      metalness: 0,
    });
    const plazaGeometry = this.roundedRectGeometry(36, 30, 4.6);
    const plaza = new THREE.Mesh(plazaGeometry, pavementMaterial);
    plaza.position.y = 0.032;
    plaza.receiveShadow = true;
    this.worldGroup.add(plaza);

    const pathMaterial = material('#c9c1b0', { roughness: 1 });
    const northPath = new THREE.Mesh(new THREE.PlaneGeometry(5.4, 10.2), pathMaterial);
    northPath.rotation.x = -Math.PI / 2;
    northPath.position.set(0, 0.022, -19.2);
    northPath.receiveShadow = true;
    this.worldGroup.add(northPath);

    const southPath = new THREE.Mesh(new THREE.PlaneGeometry(5.4, 12.5), pathMaterial);
    southPath.rotation.x = -Math.PI / 2;
    southPath.position.set(0, 0.022, 21.1);
    southPath.receiveShadow = true;
    this.worldGroup.add(southPath);

    const eastPath = new THREE.Mesh(new THREE.PlaneGeometry(7.8, 4.3), pathMaterial);
    eastPath.rotation.x = -Math.PI / 2;
    eastPath.position.set(19.1, 0.021, 17.2);
    eastPath.receiveShadow = true;
    this.worldGroup.add(eastPath);

    const manholeMaterial = material('#8f8d82', { metalness: 0.2, roughness: 0.8 });
    const manhole = cylinder(0.48, 0.48, 0.025, 18, manholeMaterial, -7.5, 0.05, 7.8);
    this.worldGroup.add(manhole);
    const manholeRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.43, 0.025, 4, 18),
      material('#77766d', { metalness: 0.25, roughness: 0.75 }),
    );
    manholeRing.rotation.x = Math.PI / 2;
    manholeRing.position.set(-7.5, 0.067, 7.8);
    this.worldGroup.add(manholeRing);
  }

  createBuildings() {
    const definitions = [
      {
        x: -24, z: -7, w: 9, d: 8.5, h: 8.2,
        color: '#e5c4ae', roof: '#7c6457', trim: '#f2e0cf', accent: '#bb7d64',
        face: 'east', rows: 3, cols: 3, gable: false, name: 'peach',
      },
      {
        x: -24.5, z: 8.5, w: 8, d: 9.2, h: 6.1,
        color: '#bdd3c3', roof: '#6f8174', trim: '#e8efe5', accent: '#76917f',
        face: 'east', rows: 2, cols: 3, gable: true, name: 'mint',
      },
      {
        x: 24, z: -5, w: 8.5, d: 11, h: 7.5,
        color: '#b9c8d6', roof: '#6e7d88', trim: '#e9eeef', accent: '#7f96a6',
        face: 'west', rows: 3, cols: 3, gable: false, name: 'blue',
      },
      {
        x: 23, z: 11, w: 10, d: 8, h: 5.8,
        color: '#e7d6b7', roof: '#88705a', trim: '#f4e7d2', accent: '#b08a62',
        face: 'west', rows: 2, cols: 3, gable: true, name: 'cream',
      },
      {
        x: 0, z: -26, w: 17, d: 8.5, h: 8.8,
        color: '#d8b7af', roof: '#7a5f5b', trim: '#efdcd3', accent: '#ad776d',
        face: 'south', rows: 3, cols: 4, gable: false, name: 'cafe', cafe: true,
      },
      {
        x: -14, z: -25, w: 7, d: 7, h: 5.6,
        color: '#d6cfae', roof: '#7a684f', trim: '#efe8d3', accent: '#a29465',
        face: 'south', rows: 2, cols: 2, gable: true, name: 'yellow',
      },
      {
        x: 14, z: -25, w: 8, d: 7.5, h: 6.4,
        color: '#c1d0bd', roof: '#697864', trim: '#ebf0e6', accent: '#84967b',
        face: 'south', rows: 2, cols: 2, gable: false, name: 'sage',
      },
      {
        x: -21, z: 24, w: 11, d: 7, h: 5.3,
        color: '#e4c4a5', roof: '#7e6753', trim: '#f2e1cb', accent: '#b38a63',
        face: 'north', rows: 2, cols: 3, gable: true, name: 'terracotta',
      },
      {
        x: 20, z: 24, w: 12, d: 8, h: 5.2,
        color: '#c6c0d4', roof: '#6c667a', trim: '#ece8f0', accent: '#8f86a2',
        face: 'north', rows: 2, cols: 3, gable: false, name: 'lilac',
      },
    ];

    for (const definition of definitions) {
      this.createBuilding(definition);
    }
  }

  createBuilding(definition) {
    const {
      x, z, w, d, h, color, roof, trim, accent, face, rows, cols, gable, cafe,
    } = definition;
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    this.worldGroup.add(group);

    const bodyMaterial = material(color, { roughness: 0.97 });
    const trimMaterial = material(trim, { roughness: 0.96 });
    const roofMaterial = material(roof, { roughness: 1 });
    const accentMaterial = material(accent, { roughness: 0.94 });
    const doorMaterial = material('#6d5948', { roughness: 0.9 });
    const windowDark = material('#526a6f', {
      roughness: 0.3,
      metalness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const windowWarm = material('#d8b174', {
      emissive: '#c58a48',
      emissiveIntensity: 0.32,
      roughness: 0.45,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const main = box(w, h, d, bodyMaterial, 0, h / 2, 0);
    group.add(main);
    this.addBlocker(main);
    this.addStaticBody(x, h / 2, z, w / 2, h / 2, d / 2);

    const foundation = box(w + 0.22, 0.42, d + 0.22, material('#b6ac9b', { roughness: 1 }), 0, 0.21, 0);
    group.add(foundation);
    const bandOne = box(w + 0.1, 0.12, d + 0.1, trimMaterial, 0, 2.78, 0);
    const bandTwo = box(w + 0.08, 0.1, d + 0.08, trimMaterial, 0, h - 0.78, 0);
    group.add(bandOne, bandTwo);

    let roofMesh;
    if (gable) {
      const roofGeometry = createGableRoofGeometry(w + 0.8, d + 0.8, 2.1);
      roofMesh = new THREE.Mesh(roofGeometry, roofMaterial);
      roofMesh.position.y = h;
      roofMesh.castShadow = true;
      roofMesh.receiveShadow = true;
      group.add(roofMesh);
      const ridge = box(w + 0.9, 0.12, 0.18, trimMaterial, 0, h + 2.02, 0);
      group.add(ridge);
    } else {
      const roofSlab = box(w + 0.7, 0.28, d + 0.7, roofMaterial, 0, h + 0.08, 0);
      group.add(roofSlab);
      roofMesh = roofSlab;
      const parapetFront = box(w + 0.62, 0.42, 0.22, trimMaterial, 0, h + 0.38, d / 2 + 0.22);
      const parapetBack = box(w + 0.62, 0.42, 0.22, trimMaterial, 0, h + 0.38, -d / 2 - 0.22);
      const parapetLeft = box(0.22, 0.42, d + 0.5, trimMaterial, -w / 2 - 0.22, h + 0.38, 0);
      const parapetRight = box(0.22, 0.42, d + 0.5, trimMaterial, w / 2 + 0.22, h + 0.38, 0);
      group.add(parapetFront, parapetBack, parapetLeft, parapetRight);
      const roofPlanter = box(w * 0.34, 0.34, d * 0.3, material('#9aad8a', { roughness: 1 }), -w * 0.2, h + 0.3, 0);
      group.add(roofPlanter);
      for (let i = 0; i < 4; i += 1) {
        const bush = new THREE.Mesh(
          new THREE.IcosahedronGeometry(rand(0.35, 0.55), 0),
          material(i % 2 ? '#839c73' : '#94a982', { roughness: 1, flatShading: true }),
        );
        bush.position.set(-w * 0.2 + rand(-1.2, 1.2), h + 0.62, rand(-1, 1));
        bush.castShadow = true;
        group.add(bush);
      }
    }
    this.addBlocker(roofMesh);

    const facadeWidth = face === 'east' || face === 'west' ? d : w;
    const columnCount = cols;
    const spacing = facadeWidth / (columnCount + 1);
    for (let row = 0; row < rows; row += 1) {
      const windowY = 2.55 + row * 2.25;
      if (windowY + 0.65 > h - 0.4) continue;
      for (let column = 0; column < columnCount; column += 1) {
        const offset = -facadeWidth / 2 + spacing * (column + 1);
        if (row === 0 && Math.abs(offset) < 1.05) continue;
        this.createWindow(
          group,
          face,
          w,
          d,
          offset,
          windowY,
          trimMaterial,
          Math.random() < 0.18 ? windowWarm : windowDark,
          row === 0 && column === 0,
        );
      }
    }

    this.createDoor(group, face, w, d, doorMaterial, trimMaterial, accentMaterial);
    if (cafe) {
      this.createCafeFront(group, face, w, d, trimMaterial, accentMaterial);
    }

    const chimneyX = -w * 0.28;
    const chimneyZ = -d * 0.18;
    const chimney = box(0.7, 1.1, 0.7, material('#a58d78', { roughness: 1 }), chimneyX, h + (gable ? 1.1 : 0.62), chimneyZ);
    group.add(chimney);
    const chimneyCap = box(0.84, 0.12, 0.84, roofMaterial, chimneyX, h + (gable ? 1.68 : 1.2), chimneyZ);
    group.add(chimneyCap);

    if (!gable && Math.random() > 0.45) {
      const tank = cylinder(0.7, 0.7, 1.1, 10, material('#a9a89c', { roughness: 0.9 }), w * 0.27, h + 0.8, d * 0.18);
      group.add(tank);
      const tankTop = cylinder(0.74, 0.74, 0.08, 10, trimMaterial, w * 0.27, h + 1.38, d * 0.18);
      group.add(tankTop);
    }

    const lamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.11, 8, 6),
      material('#ffe4ad', { emissive: '#f2b45d', emissiveIntensity: 0.7, roughness: 0.4 }),
    );
    const side = face === 'east' ? 1 : face === 'west' ? -1 : 0;
    const front = face === 'south' ? 1 : face === 'north' ? -1 : 0;
    lamp.position.set(side * (w / 2 + 0.08) + front * 0.9, 2.55, front * (d / 2 + 0.08) + side * 0.9);
    group.add(lamp);

    setShadow(group, true, true);
  }

  createWindow(parent, face, width, depth, offset, y, trimMaterial, glassMaterial, withFlowers) {
    const group = new THREE.Group();
    const frameMaterial = trimMaterial;
    const sillMaterial = material('#d7cdbc', { roughness: 0.9 });
    const frame = roundedBox(0.93, 1.2, 0.08, 0.025, frameMaterial, 0, 0, 0);
    group.add(frame);
    const recess = roundedBox(0.76, 1.02, 0.045, 0.02, material('#4f5c5b', {
      roughness: 0.8,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    }), 0, 0, -0.032);
    group.add(recess);
    // Glass sits clearly behind the frame front (z = 0.04) and above the
    // recess, so the layers never z-fight with the wall or each other.
    const glass = roundedBox(0.68, 0.94, 0.025, 0.012, glassMaterial, 0, 0, 0.018);
    group.add(glass);
    const mullionV = box(0.035, 0.94, 0.03, frameMaterial, 0, 0, 0.052);
    const mullionH = box(0.68, 0.035, 0.03, frameMaterial, 0, 0.12, 0.052);
    group.add(mullionV, mullionH);
    const sill = box(1.02, 0.08, 0.16, sillMaterial, 0, -0.64, 0.08);
    group.add(sill);
    if (withFlowers) {
      const boxFlowers = box(0.72, 0.2, 0.22, material('#b87858', { roughness: 0.95 }), 0, -0.78, 0.17);
      group.add(boxFlowers);
      for (let i = 0; i < 4; i += 1) {
        const flower = new THREE.Mesh(
          new THREE.IcosahedronGeometry(0.09, 0),
          material(i % 2 ? '#d68b78' : '#e5bd75', { roughness: 0.9 }),
        );
        flower.position.set(-0.25 + i * 0.16, -0.63, 0.2);
        group.add(flower);
      }
      const leaves = new THREE.Mesh(
        new THREE.IcosahedronGeometry(0.19, 0),
        material('#7f9670', { roughness: 1, flatShading: true }),
      );
      leaves.scale.set(1.7, 0.7, 0.8);
      leaves.position.set(0, -0.69, 0.2);
      group.add(leaves);
    }

    // 0.03 offset from the wall mesh keeps frame/glass clear of the facade.
    const wallGap = 0.075;
    if (face === 'east') {
      group.position.set(width / 2 + wallGap, y, offset);
      group.rotation.y = Math.PI / 2;
    } else if (face === 'west') {
      group.position.set(-width / 2 - wallGap, y, offset);
      group.rotation.y = -Math.PI / 2;
    } else if (face === 'south') {
      group.position.set(offset, y, depth / 2 + wallGap);
    } else {
      group.position.set(offset, y, -depth / 2 - wallGap);
      group.rotation.y = Math.PI;
    }
    parent.add(group);
  }

  createDoor(parent, face, width, depth, doorMaterial, trimMaterial, accentMaterial) {
    const group = new THREE.Group();
    const frame = roundedBox(1.35, 2.48, 0.12, 0.035, trimMaterial, 0, 0, 0);
    group.add(frame);
    const door = roundedBox(1.12, 2.25, 0.09, 0.025, doorMaterial, 0, -0.05, 0.04);
    group.add(door);
    const doorTop = roundedBox(0.88, 0.7, 0.025, 0.02, material('#7f6652', { roughness: 0.9 }), 0, 0.65, 0.1);
    group.add(doorTop);
    const handle = new THREE.Mesh(new THREE.SphereGeometry(0.055, 7, 5), material('#c7b58d', { metalness: 0.4, roughness: 0.4 }));
    handle.position.set(0.37, -0.06, 0.12);
    group.add(handle);
    const step = box(1.55, 0.14, 0.72, material('#b6ac9b', { roughness: 1 }), 0, -1.22, 0.34);
    group.add(step);
    const stepTwo = box(1.38, 0.12, 0.5, material('#c9c0b0', { roughness: 1 }), 0, -1.31, 0.25);
    group.add(stepTwo);

    const canopy = new THREE.Group();
    for (let i = 0; i < 6; i += 1) {
      const stripe = box(0.235, 0.045, 0.92, i % 2 ? accentMaterial : trimMaterial, -0.5875 + i * 0.235, 0, 0.45);
      stripe.rotation.x = -0.16;
      canopy.add(stripe);
    }
    canopy.position.set(0, 1.47, 0.1);
    group.add(canopy);
    const canopyBar = cylinder(0.018, 0.018, 1.3, 5, material('#70665b', { roughness: 0.8 }), 0, 1.44, 0.88);
    canopyBar.rotation.z = Math.PI / 2;
    group.add(canopyBar);

    if (face === 'east') {
      group.position.set(width / 2 + 0.05, 1.29, 0);
      group.rotation.y = Math.PI / 2;
    } else if (face === 'west') {
      group.position.set(-width / 2 - 0.05, 1.29, 0);
      group.rotation.y = -Math.PI / 2;
    } else if (face === 'south') {
      group.position.set(0, 1.29, depth / 2 + 0.05);
    } else {
      group.position.set(0, 1.29, -depth / 2 - 0.05);
      group.rotation.y = Math.PI;
    }
    parent.add(group);
  }

  createCafeFront(parent, face, width, depth, trimMaterial, accentMaterial) {
    const awning = new THREE.Group();
    for (let i = 0; i < 10; i += 1) {
      const stripe = box(0.48, 0.055, 1.35, i % 2 ? accentMaterial : trimMaterial, -2.16 + i * 0.48, 0, 0.65);
      stripe.rotation.x = -0.2;
      awning.add(stripe);
    }
    awning.position.set(0, 3.25, 0);
    if (face === 'south') {
      awning.position.z = depth / 2 + 0.06;
    } else if (face === 'north') {
      awning.position.z = -depth / 2 - 0.06;
      awning.rotation.y = Math.PI;
    } else if (face === 'east') {
      awning.position.x = width / 2 + 0.06;
      awning.rotation.y = Math.PI / 2;
    } else {
      awning.position.x = -width / 2 - 0.06;
      awning.rotation.y = -Math.PI / 2;
    }
    parent.add(awning);

    const signTexture = canvasTexture(512, 160, (context, canvasWidth, canvasHeight) => {
      context.fillStyle = '#f2e7d4';
      context.fillRect(0, 0, canvasWidth, canvasHeight);
      context.strokeStyle = 'rgba(90, 74, 58, 0.25)';
      context.lineWidth = 7;
      context.strokeRect(8, 8, canvasWidth - 16, canvasHeight - 16);
      context.fillStyle = '#5f5143';
      context.font = '700 76px Manrope, Arial, sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText('БУЛОЧНАЯ', canvasWidth / 2, canvasHeight / 2 + 2);
    });
    const signMaterial = new THREE.MeshStandardMaterial({
      map: signTexture,
      roughness: 0.85,
      metalness: 0,
    });
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 1.06), signMaterial);
    sign.position.set(0, 4.18, depth / 2 + 0.065);
    parent.add(sign);
    const signBack = box(3.6, 1.2, 0.08, material('#8e7861', { roughness: 0.9 }), 0, 4.18, depth / 2 + 0.02);
    parent.add(signBack);
  }

  createTrees() {
    const trees = [
      [-17.8, -15.8, 1.12],
      [17.5, -15.9, 1.05],
      [-18.8, 17.7, 0.92],
      [18.9, 17.6, 1.0],
      [-10.8, -18.4, 0.82],
      [10.7, -18.6, 0.94],
      [-30.8, 1.6, 1.18],
      [30.8, 3.6, 1.02],
      [-29.4, 18.8, 0.84],
      [30.4, 19.1, 0.9],
      [-8.2, 24.3, 0.78],
      [8.6, 26.6, 0.86],
      [-33.2, -17.3, 1.2],
      [33.5, -17.5, 1.1],
      [-34.1, 9.2, 0.88],
      [34.4, 10.1, 0.9],
      [-27.7, 29.2, 1.02],
      [27.1, 29.5, 0.98],
    ];
    for (let i = 0; i < trees.length; i += 1) {
      const [x, z, scale] = trees[i];
      this.createTree(x, z, scale, i);
    }
  }

  createTree(x, z, scale = 1, variant = 0, baseY = 0) {
    const group = new THREE.Group();
    group.position.set(x, baseY, z);
    group.scale.setScalar(scale);
    const trunkMaterial = material(variant % 3 === 0 ? '#7e604a' : '#87684f', { roughness: 1 });
    const trunk = cylinder(0.19, 0.31, 2.15, 6, trunkMaterial, 0, 1.05, 0);
    group.add(trunk);
    const rootFlare = cylinder(0.3, 0.38, 0.28, 6, trunkMaterial, 0, 0.14, 0);
    group.add(rootFlare);

    const canopy = new THREE.Group();
    canopy.position.y = 2.2;
    group.add(canopy);
    const greens = ['#7f9970', '#8da77c', '#789367', '#96ac84', '#728b63'];
    const blobs = 4;
    for (let i = 0; i < blobs; i += 1) {
      const leafMaterial = material(greens[(variant + i) % greens.length], {
        roughness: 1,
        flatShading: true,
      });
      const leaf = new THREE.Mesh(new THREE.IcosahedronGeometry(rand(0.8, 1.18), 1), leafMaterial);
      leaf.position.set(rand(-0.7, 0.7), rand(0, 0.85), rand(-0.6, 0.6));
      leaf.scale.set(rand(0.9, 1.25), rand(0.65, 0.95), rand(0.9, 1.2));
      leaf.rotation.set(rand(0, TAU), rand(0, TAU), rand(0, TAU));
      leaf.castShadow = true;
      leaf.receiveShadow = true;
      canopy.add(leaf);
    }
    const topLeaf = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.78, 1),
      material(greens[(variant + 2) % greens.length], { roughness: 1, flatShading: true }),
    );
    topLeaf.position.y = 1.2;
    topLeaf.castShadow = true;
    canopy.add(topLeaf);

    this.worldGroup.add(group);
    this.addBlocker(trunk);
    canopy.children.forEach((child) => this.addBlocker(child));
    this.addStaticBody(x, baseY + 1.3, z, 0.33, 1.3, 0.33);
    this.treeSway.push({ canopy, phase: rand(0, TAU), speed: rand(0.45, 0.8), amount: rand(0.008, 0.018) });
    return group;
  }

  createCentralGarden() {
    const x = 0;
    const z = -2.5;
    const stoneMaterial = material('#d0c8b8', { roughness: 1 });
    const soilMaterial = material('#6d5745', { roughness: 1 });
    const rim = cylinder(2.25, 2.35, 0.46, 18, stoneMaterial, x, 0.23, z);
    rim.receiveShadow = true;
    this.worldGroup.add(rim);
    this.addBlocker(rim);
    const soil = cylinder(2.03, 2.03, 0.06, 18, soilMaterial, x, 0.47, z);
    this.worldGroup.add(soil);
    const rimBody = new CANNON.Body({ mass: 0, material: this.materials.world });
    rimBody.addShape(new CANNON.Cylinder(2.28, 2.34, 0.5, 16));
    rimBody.position.set(x, 0.25, z);
    this.world.addBody(rimBody);

    const smallTree = this.createTree(x, z, 0.7, 3, 0.44);
    smallTree.castShadow = true;

    const flowerColors = ['#d98f7b', '#e8bd78', '#c7a6c8', '#e7d4a1', '#b9c991'];
    for (let i = 0; i < 24; i += 1) {
      const angle = rand(0, TAU);
      const radius = rand(0.72, 1.82);
      const fx = x + Math.cos(angle) * radius;
      const fz = z + Math.sin(angle) * radius;
      const stem = cylinder(0.012, 0.018, rand(0.16, 0.3), 4, material('#70885f', { roughness: 1 }), fx, 0.58, fz);
      this.worldGroup.add(stem);
      const blossom = new THREE.Mesh(
        new THREE.IcosahedronGeometry(rand(0.055, 0.09), 0),
        material(flowerColors[i % flowerColors.length], { roughness: 0.9 }),
      );
      blossom.position.set(fx, 0.75 + rand(-0.03, 0.08), fz);
      blossom.castShadow = true;
      this.worldGroup.add(blossom);
    }

    const stoneBench = this.createBench(x + 4.2, z + 0.4, -Math.PI / 2, 0.88);
    stoneBench.position.y = 0.02;
  }

  createBenches() {
    this.createBench(-6.8, 4.6, -Math.PI / 2);
    this.createBench(7.4, -6.4, Math.PI / 2);
    this.createBench(-6.2, -10.8, 2.45);
    this.createBench(8.5, 12.4, -2.35);
    this.createBench(-9.8, 13.0, -0.75);
  }

  createBench(x, z, rotationY = 0, scale = 1) {
    const group = new THREE.Group();
    group.position.set(x, 0.02, z);
    group.rotation.y = rotationY;
    group.scale.setScalar(scale);

    const wood = material('#b58b62', { roughness: 0.95 });
    const woodLight = material('#c59a70', { roughness: 0.95 });
    const metal = material('#4f5752', { roughness: 0.7, metalness: 0.3 });
    for (let i = 0; i < 3; i += 1) {
      const slat = box(2.05, 0.075, 0.16, i === 1 ? woodLight : wood, 0, 0.55, -0.2 + i * 0.2);
      group.add(slat);
    }
    for (let i = 0; i < 3; i += 1) {
      const backSlat = box(2.05, 0.16, 0.065, i === 1 ? woodLight : wood, 0, 0.76 + i * 0.18, 0.31);
      backSlat.rotation.x = -0.08;
      group.add(backSlat);
    }
    for (const side of [-1, 1]) {
      const leg = box(0.08, 0.55, 0.08, metal, side * 0.8, 0.27, 0);
      group.add(leg);
      const rearLeg = box(0.08, 0.94, 0.08, metal, side * 0.8, 0.47, 0.29);
      rearLeg.rotation.x = -0.08;
      group.add(rearLeg);
      const armrest = box(0.1, 0.07, 0.64, metal, side * 0.9, 0.74, 0.08);
      group.add(armrest);
      const armSupport = box(0.07, 0.28, 0.07, metal, side * 0.9, 0.62, 0.33);
      group.add(armSupport);
    }
    setShadow(group, true, true);
    this.worldGroup.add(group);
    this.addBlocker(group);
    const benchQuaternion = new CANNON.Quaternion();
    benchQuaternion.setFromEuler(0, rotationY, 0);
    this.addStaticBody(
      x,
      0.02 + 0.55 * scale,
      z,
      1.05 * scale,
      0.55 * scale,
      0.4 * scale,
      benchQuaternion,
    );
    return group;
  }

  createLamps() {
    const lampPositions = [
      [-13.2, -12.3],
      [13.4, -12.2],
      [-13.2, 12.3],
      [13.4, 12.3],
      [0.2, 17.1],
      [-0.1, -17.3],
    ];
    for (let i = 0; i < lampPositions.length; i += 1) {
      const [x, z] = lampPositions[i];
      const group = new THREE.Group();
      group.position.set(x, 0, z);
      const metal = material('#4d5550', { roughness: 0.64, metalness: 0.35 });
      const base = cylinder(0.23, 0.34, 0.28, 8, metal, 0, 0.14, 0);
      const post = cylinder(0.065, 0.09, 3.7, 8, metal, 0, 2.02, 0);
      const topCap = cylinder(0.32, 0.2, 0.2, 8, metal, 0, 3.97, 0);
      const lampGlass = cylinder(0.19, 0.23, 0.42, 8, material('#ffe4b2', {
        emissive: '#f0ad55',
        emissiveIntensity: 0.8,
        roughness: 0.35,
        transparent: true,
        opacity: 0.88,
      }), 0, 3.78, 0);
      const finial = new THREE.Mesh(new THREE.SphereGeometry(0.09, 7, 5), metal);
      finial.position.y = 4.14;
      group.add(base, post, topCap, lampGlass, finial);
      setShadow(group, true, true);

      if (i < 4) {
        const light = new THREE.PointLight('#ffd39a', 2.4, 8, 2);
        light.position.set(0, 3.7, 0);
        light.castShadow = false;
        group.add(light);
      }
      this.worldGroup.add(group);
      this.addBlocker(post);
      this.addBlocker(topCap);
      this.addStaticBody(x, 2, z, 0.18, 2, 0.18);
    }
  }

  createRamps() {
    this.createRamp({
      x: 12.4,
      z: 3.15,
      length: 5.2,
      width: 4.25,
      angle: 0.2,
      axis: 'z',
    });
    this.createRamp({
      x: -11.7,
      z: 1.6,
      length: 5.2,
      width: 3.9,
      angle: 0.19,
      axis: 'x',
    });
  }

  createRamp({ x, z, length, width, angle, axis }) {
    const group = new THREE.Group();
    const thickness = 0.28;
    // Pitched around its low edge so the deck meets the ground flush and the
    // car can roll onto it without bumping into a step.
    const centerY = Math.sin(angle) * (length / 2) - Math.cos(angle) * (thickness / 2);
    group.position.set(x, centerY, z);
    if (axis === 'z') {
      group.rotation.x = angle;
    } else {
      group.rotation.z = -angle;
    }

    const woodMaterial = material('#b58a62', { roughness: 0.92 });
    const edgeMaterial = material('#8e694c', { roughness: 0.95 });
    const stripeMaterial = material('#d4a072', { roughness: 0.9 });
    const slab = box(
      axis === 'z' ? width : length,
      thickness,
      axis === 'z' ? length : width,
      woodMaterial,
      0,
      0,
      0,
    );
    group.add(slab);
    const stripeWidth = 0.17;
    if (axis === 'z') {
      const leftStripe = box(stripeWidth, 0.045, length - 0.18, stripeMaterial, -width / 2 + 0.13, thickness / 2 + 0.02, 0);
      const rightStripe = leftStripe.clone();
      rightStripe.position.x = width / 2 - 0.13;
      group.add(leftStripe, rightStripe);
      for (let i = -2; i <= 2; i += 1) {
        const crossStripe = box(width - 0.2, 0.035, 0.1, edgeMaterial, 0, thickness / 2 + 0.021, i * 0.92);
        group.add(crossStripe);
      }
    } else {
      const leftStripe = box(length - 0.18, 0.045, stripeWidth, stripeMaterial, 0, thickness / 2 + 0.02, -width / 2 + 0.13);
      const rightStripe = leftStripe.clone();
      rightStripe.position.z = width / 2 - 0.13;
      group.add(leftStripe, rightStripe);
      for (let i = -2; i <= 2; i += 1) {
        const crossStripe = box(0.1, 0.035, width - 0.2, edgeMaterial, i * 0.92, thickness / 2 + 0.021, 0);
        group.add(crossStripe);
      }
    }
    setShadow(group, true, true);
    this.worldGroup.add(group);
    this.addBlocker(slab);

    const quaternion = new CANNON.Quaternion();
    if (axis === 'z') {
      quaternion.setFromEuler(angle, 0, 0);
      this.addStaticBody(x, centerY, z, width / 2, thickness / 2, length / 2, quaternion);
    } else {
      quaternion.setFromEuler(0, 0, -angle);
      this.addStaticBody(x, centerY, z, length / 2, thickness / 2, width / 2, quaternion);
    }

    const supportHeight = Math.sin(angle) * (length / 2) + 0.16;
    const supportMaterial = material('#a17a58', { roughness: 1 });
    if (axis === 'z') {
      for (const side of [-1, 1]) {
        const support = box(0.22, supportHeight, 0.22, supportMaterial, side * (width / 2 - 0.2), supportHeight / 2, -length / 2 + 0.45);
        this.worldGroup.add(support);
      }
    } else {
      for (const side of [-1, 1]) {
        const support = box(0.22, supportHeight, 0.22, supportMaterial, -length / 2 + 0.45, supportHeight / 2, side * (width / 2 - 0.2));
        this.worldGroup.add(support);
      }
    }
  }

  createBarrels() {
    const positions = [
      [16.5, 12.6],
      [17.2, 12.0],
      [16.8, 11.25],
      [-18.0, 14.15],
      [-18.6, 13.4],
      [15.1, 8.6],
    ];
    for (const [x, z] of positions) {
      this.createBarrel(x, z);
    }
  }

  createBarrel(x, z) {
    const group = new THREE.Group();
    group.position.set(x, 0.5, z);
    const red = material('#b75b4c', { roughness: 0.82 });
    const redDark = material('#9d4a3f', { roughness: 0.88 });
    const metal = material('#4c504b', { roughness: 0.58, metalness: 0.35 });
    const cream = material('#e9dcc4', { roughness: 0.9 });
    const barrel = cylinder(0.36, 0.4, 0.96, 12, red, 0, 0, 0);
    group.add(barrel);
    for (const y of [-0.27, 0.27]) {
      const band = cylinder(0.405, 0.405, 0.075, 12, metal, 0, y, 0);
      group.add(band);
    }
    const top = cylinder(0.34, 0.34, 0.06, 12, redDark, 0, 0.49, 0);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.035, 5, 12), metal);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.51;
    group.add(top, rim);
    const label = box(0.24, 0.2, 0.02, cream, 0, 0.08, -0.39);
    group.add(label);
    setShadow(group, true, true);
    this.worldGroup.add(group);

    const body = new CANNON.Body({
      mass: 8.5,
      material: this.materials.prop,
      linearDamping: 0.2,
      angularDamping: 0.28,
      allowSleep: true,
    });
    body.addShape(new CANNON.Box(new CANNON.Vec3(0.36, 0.5, 0.36)));
    body.position.set(x, 0.5, z);
    this.world.addBody(body);

    const record = { group, body, meshes: [], alive: true };
    group.traverse((child) => {
      if (child.isMesh) {
        child.userData.barrel = record;
        record.meshes.push(child);
      }
    });
    this.barrels.push(record);
  }

  createCrates() {
    const crateMaterial = material('#aa855e', { roughness: 0.95 });
    const crateLight = material('#bd9569', { roughness: 0.95 });
    const crateDark = material('#8d6b4d', { roughness: 0.95 });
    const positions = [
      [15.4, 10.1, 0.2, 1.0],
      [16.3, 9.4, -0.3, 0.82],
      [-17.2, 11.9, 0.4, 0.9],
      [14.2, 12.9, 0.1, 0.72],
      [-16.7, 16.0, -0.2, 0.84],
    ];
    for (const [x, z, rotation, size] of positions) {
      const group = new THREE.Group();
      group.position.set(x, size / 2, z);
      group.rotation.y = rotation;
      const core = box(size, size, size, crateMaterial);
      group.add(core);
      for (const axis of ['x', 'z']) {
        for (const side of [-1, 1]) {
          const slat = box(
            axis === 'x' ? size + 0.04 : 0.09,
            size * 0.11,
            axis === 'z' ? size + 0.04 : 0.09,
            side === 1 ? crateLight : crateDark,
            axis === 'x' ? 0 : side * (size / 2 + 0.02),
            size * 0.33,
            axis === 'z' ? 0 : side * (size / 2 + 0.02),
          );
          group.add(slat);
        }
      }
      const diagonal = box(size * 0.1, size * 0.94, 0.04, crateDark, 0, 0, size / 2 + 0.03);
      diagonal.rotation.z = Math.PI / 4;
      group.add(diagonal);
      setShadow(group, true, true);
      this.worldGroup.add(group);
      this.addBlocker(group);
      const crateQuaternion = new CANNON.Quaternion();
      crateQuaternion.setFromEuler(0, rotation, 0);
      this.addStaticBody(x, size / 2, z, size / 2, size / 2, size / 2, crateQuaternion);
    }
  }

  createHedgesAndBoundary() {
    const hedgeMaterial = material('#71866a', { roughness: 1, flatShading: true });
    const hedgeDark = material('#657a5f', { roughness: 1, flatShading: true });
    const hedgePositions = [
      [-26, 30.4, 9.5, 1.2, 1.5, 0],
      [-13.8, 30.4, 6.2, 1.2, 1.5, 0],
      [13.8, 30.4, 6.2, 1.2, 1.5, 0],
      [26, 30.4, 9.5, 1.2, 1.5, 0],
      [-38, 22, 1.3, 1.2, 7.5, 0],
      [38, 22, 1.3, 1.2, 7.5, 0],
      [-38, -6, 1.3, 1.1, 8, 0],
      [38, -6, 1.3, 1.1, 8, 0],
    ];
    for (let i = 0; i < hedgePositions.length; i += 1) {
      const [x, z, w, h, d] = hedgePositions[i];
      const hedge = box(w, h, d, i % 2 ? hedgeDark : hedgeMaterial, x, h / 2, z);
      this.worldGroup.add(hedge);
      this.addBlocker(hedge);
      this.addStaticBody(x, h / 2, z, w / 2, h / 2, d / 2);
    }

    const bounds = 45;
    this.addStaticBody(0, 5, -bounds, bounds, 5, 0.6);
    this.addStaticBody(0, 5, bounds, bounds, 5, 0.6);
    this.addStaticBody(-bounds, 5, 0, 0.6, 5, bounds);
    this.addStaticBody(bounds, 5, 0, 0.6, 5, bounds);
  }

  createPollen() {
    const count = 150;
    const positions = new Float32Array(count * 3);
    this.pollenBase = new Float32Array(count * 3);
    this.pollenPhase = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      const x = rand(-21, 21);
      const y = rand(0.35, 5.2);
      const z = rand(-17, 18);
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
      this.pollenBase[i * 3] = x;
      this.pollenBase[i * 3 + 1] = y;
      this.pollenBase[i * 3 + 2] = z;
      this.pollenPhase[i] = rand(0, TAU);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const pollenMaterial = new THREE.PointsMaterial({
      color: 0xffefd0,
      size: 0.04,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const points = new THREE.Points(geometry, pollenMaterial);
    points.frustumCulled = false;
    this.worldGroup.add(points);
    this.pollen = points;
  }

  setupNPCs() {
    // Three patrolling bots plus the immortal training dummy (index 0).
    const patrols = [
      [[-6.0, 2.2], [-8.0, 3.0], [-9.8, -4.4], [-5.8, -4.4]],
      [[6.0, 4.8], [8.8, 4.8], [8.8, 0.4], [6.0, 0.4]],
      [[2.0, -7.2], [7.2, -10.2], [10.9, -6.2], [6.2, -3.2]],
      [[-2.2, -13.0], [4.4, -14.2], [6.0, -9.0], [0.2, -9.0]],
    ];
    this.npcs = patrols.map((patrol, index) => new NPC(this, index, patrol));
  }

  isNearCar() {
    if (!this.car) return false;
    const dx = this.player.body.position.x - this.car.body.position.x;
    const dz = this.player.body.position.z - this.car.body.position.z;
    const dy = Math.abs(this.player.body.position.y - this.car.body.position.y);
    return Math.hypot(dx, dz) < this.enterRange && dy < 2.4;
  }

  handleInteract() {
    if (!this.playing) return;
    if (this.driving) {
      this.exitCar();
    } else if (this.isNearCar()) {
      this.enterCar();
    }
  }

  enterCar() {
    if (this.driving) return;
    this.driving = true;
    this.player.setDriving(true);
    this.player.isAiming = false;
    if (this.world.bodies.includes(this.player.body)) {
      this.world.removeBody(this.player.body);
    }
    this.input.shootHeld = false;
    this.input.aimHeld = false;
    this.ui.setCarMode(true);
    this.ui.setPrompt(null);
    this.ui.setMission('Городок в твоём распоряжении. Болванчики, говорят, любят кататься на капоте.');
    this.driveOrbitYaw = 0;
    this.drivePitch = -0.16;
    this.driveLookCooldown = 0;
    this.car.parked = false;
    this.car.body.wakeUp();
    this.audio.setEngine(true, this.car.speedKmh);
    this.ui.showToast('W/S — газ, A/D — руль. E — выйти', 2200);
  }

  exitCar() {
    if (!this.driving) return;
    this.driving = false;
    this.player.setDriving(false);

    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.car.root.quaternion);
    let exitX = this.car.body.position.x - right.x * 2.15;
    let exitZ = this.car.body.position.z - right.z * 2.15;
    if (Math.abs(exitX) > 42 || Math.abs(exitZ) > 42) {
      exitX = this.car.body.position.x + right.x * 2.15;
      exitZ = this.car.body.position.z + right.z * 2.15;
    }
    this.player.body.position.set(exitX, Math.max(0.55, this.car.body.position.y - 0.12), exitZ);
    this.player.body.velocity.set(0, 0, 0);
    this.player.body.angularVelocity.set(0, 0, 0);
    if (!this.world.bodies.includes(this.player.body)) {
      this.world.addBody(this.player.body);
    }
    this.player.cameraYaw = this.car.getYaw();
    this.player.cameraPitch = -0.08;
    this.player.cameraPivot.set(exitX, 1.75, exitZ);
    this.player.updateCamera(0, true);
    this.ui.setCarMode(false);
    this.ui.setMission('Прогуляйся, постреляй по болванчикам или вернись за руль.');
    this.audio.setEngine(false, 0);
  }

  handleCarReset() {
    if (this.driving || this.isNearCar()) {
      this.car.reset();
      if (this.driving) {
        this.driveOrbitYaw = 0;
        this.drivePitch = -0.16;
      }
    } else {
      this.ui.showToast('Машина стоит неподалёку', 1400);
    }
  }

  awardPoints(points) {
    this.score += points;
    this.ui.setScore(this.score, points);
    const alive = this.npcs.filter((npc) => npc.alive).length;
    this.ui.setDummyCount(alive);
    if (this.score === points) {
      this.ui.setMission('Отличное начало! Болванчики возвращаются, так что двор не опустеет.');
    }
  }

  fireWeapon(muzzlePosition) {
    this.scene.updateMatrixWorld(true);
    this.player.aimRaycaster.setFromCamera({ x: 0, y: 0 }, this.camera);
    const targets = this.shootStaticTargets.slice();
    if (this.botsEnabled) {
      for (const npc of this.npcs) {
        if (npc.alive && npc.visible) targets.push(...npc.hitMeshes);
      }
    }
    if (this.net && this.net.active) {
      for (const remote of this.net.remotes.values()) {
        if (remote.alive && remote.root.visible) targets.push(...remote.hitMeshes);
      }
    }
    for (const barrel of this.barrels) {
      if (barrel.alive) targets.push(...barrel.meshes);
    }
    targets.push(...this.carHitMeshes);

    const hits = this.player.aimRaycaster.intersectObjects(targets, false);
    const rayDirection = this.player.aimRaycaster.ray.direction.clone();
    const aimPoint = hits.length > 0
      ? hits[0].point.clone()
      : this.player.aimRaycaster.ray.origin.clone().addScaledVector(rayDirection, 128);

    // Second control ray from the player's chest/shoulder to the point the
    // reticle picked. Walls, houses and the car between them swallow the shot.
    const chestOrigin = new THREE.Vector3(
      this.player.body.position.x,
      this.player.body.position.y + 1.1,
      this.player.body.position.z,
    );
    const toAim = new THREE.Vector3().subVectors(aimPoint, chestOrigin);
    const aimDistance = toAim.length();
    let blockedHit = null;
    if (aimDistance > 0.08) {
      const controlDirection = toAim.clone().normalize();
      this.controlRaycaster.set(chestOrigin, controlDirection);
      this.controlRaycaster.near = 0;
      this.controlRaycaster.far = Math.max(0.05, aimDistance - 0.05);
      const blockers = this.shootStaticTargets.concat(this.carHitMeshes);
      const controlHits = this.controlRaycaster.intersectObjects(blockers, false);
      if (controlHits.length > 0) blockedHit = controlHits[0];
    }

    if (blockedHit) {
      const point = blockedHit.point.clone();
      const normal = blockedHit.face
        ? blockedHit.face.normal.clone().transformDirection(blockedHit.object.matrixWorld)
        : rayDirection.clone().negate();
      const isCar = blockedHit.object.userData.surface === 'car';
      const metal = blockedHit.object.material && blockedHit.object.material.metalness > 0.22;
      const type = isCar || metal ? 'spark' : 'dust';
      this.effects.spawnParticles(point, normal, type, type === 'spark' ? 5 : 6, 0.8);
      this.effects.spawnTracer(muzzlePosition, point);
      return {
        hit: false,
        kill: false,
        isHead: false,
        damage: 0,
        endPoint: point,
        blocked: true,
        netHit: null,
      };
    }

    let hit = hits.length > 0 ? hits[0] : null;
    let endPoint = hit ? hit.point.clone() : aimPoint;
    let kill = false;
    let isHead = false;
    let damage = 0;
    let npcHit = false;
    let netHit = null;

    if (hit) {
      const remote = hit.object.userData.remote;
      const npc = hit.object.userData.npc;
      if (remote && remote.alive) {
        const friendly = Boolean(
          this.net && this.net.active
          && this.net.roomConfig.mode === 'TDM'
          && this.net.localTeam
          && remote.team === this.net.localTeam,
        );
        if (!friendly) {
          isHead = hit.object.userData.remoteHead === true;
          damage = isHead ? 20 : 15;
          netHit = { id: remote.id, damage, head: isHead };
          npcHit = true;
          this.effects.spawnParticles(hit.point, rayDirection.clone().negate(), 'robot', 5, 0.8);
        }
      } else if (npc && npc.alive) {
        isHead = hit.object.userData.npcHead === true;
        damage = isHead ? 20 : 15;
        const outcome = npc.takeDamage(damage, isHead, rayDirection, hit.point);
        npcHit = outcome.damage > 0;
        kill = outcome.killed;
        if (kill) {
          this.awardPoints(100);
          this.restoreHpOnKill();
        }
      } else {
        const barrel = hit.object.userData.barrel;
        if (barrel) {
          barrel.body.wakeUp();
          const impulse = new CANNON.Vec3(
            rayDirection.x * 30 + rand(-2.5, 2.5),
            5.2,
            rayDirection.z * 30 + rand(-2.5, 2.5),
          );
          const relativePoint = new CANNON.Vec3(
            hit.point.x - barrel.body.position.x,
            hit.point.y - barrel.body.position.y,
            hit.point.z - barrel.body.position.z,
          );
          barrel.body.applyImpulse(impulse, relativePoint);
          // Extra forward tip so a hit barrel reliably topples instead of
          // hopping straight up when the ray lands near its center line.
          const tipSpeed = 5.4;
          barrel.body.angularVelocity.x += rayDirection.z * tipSpeed;
          barrel.body.angularVelocity.z -= rayDirection.x * tipSpeed;
          this.effects.spawnParticles(hit.point, rayDirection.clone().negate(), 'spark', 7, 1);
        } else if (hit.object.userData.surface === 'car') {
          this.effects.spawnParticles(hit.point, rayDirection.clone().negate(), 'spark', 6, 0.8);
        } else {
          const normal = hit.face
            ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld)
            : rayDirection.clone().negate();
          const type = hit.object.material && hit.object.material.metalness > 0.22 ? 'spark' : 'dust';
          this.effects.spawnParticles(hit.point, normal, type, type === 'spark' ? 5 : 6, 0.8);
        }
      }
    }

    this.effects.spawnTracer(muzzlePosition, endPoint);
    return { hit: npcHit, kill, isHead, damage, endPoint, blocked: false, netHit };
  }

  checkCarHits() {
    if (!this.botsEnabled) return;
    const velocity = this.car.body.velocity;
    const horizontalSpeed = Math.hypot(velocity.x, velocity.z);
    if (horizontalSpeed < 2.4) return;
    const direction = new THREE.Vector3(velocity.x, 0, velocity.z).normalize();
    const carYaw = this.car.getYaw();
    const sin = Math.sin(carYaw);
    const cos = Math.cos(carYaw);
    for (const npc of this.npcs) {
      if (!npc.alive) continue;
      const dx = npc.root.position.x - this.car.body.position.x;
      const dz = npc.root.position.z - this.car.body.position.z;
      if (Math.abs(dx) > 4 || Math.abs(dz) > 4) continue;
      // Express the offset in the car's local frame so the "bumper" is a snug
      // oriented box instead of a huge circle around the car.
      const localRight = dx * cos - dz * sin;
      const localForward = -dx * sin - dz * cos;
      if (Math.abs(localRight) > 1.32 || Math.abs(localForward) > 2.34) continue;
      if (Math.abs(npc.root.position.y - this.car.body.position.y) > 2.2) continue;
      const hitPoint = new THREE.Vector3(npc.root.position.x, 0.85, npc.root.position.z);
      if (npc.immortal) {
        // The training dummy cannot be destroyed, even by the car.
        this.effects.spawnParticles(hitPoint, direction.clone().negate(), 'robot', 6, 0.8);
        continue;
      }
      npc.kill(direction, velocity, hitPoint, true);
      this.awardPoints(150);
      this.restoreHpOnKill();
      this.audio.carHit();
      this.ui.showHit(true, false);
    }
  }

  updateBarrels() {
    for (const barrel of this.barrels) {
      if (!barrel.body) continue;
      barrel.group.position.set(
        barrel.body.position.x,
        barrel.body.position.y,
        barrel.body.position.z,
      );
      barrel.group.quaternion.set(
        barrel.body.quaternion.x,
        barrel.body.quaternion.y,
        barrel.body.quaternion.z,
        barrel.body.quaternion.w,
      );
    }
  }

  updatePlayerPrompt() {
    if (!this.playing) return;
    if (this.driving) {
      if (this.promptNear !== false) {
        this.ui.setPrompt(null);
        this.promptNear = false;
      }
      return;
    }
    const near = this.isNearCar();
    if (near !== this.promptNear) {
      this.promptNear = near;
      this.ui.setPrompt(near ? 'сесть в машину' : null);
    }
  }

  updateDriveCamera(dt) {
    // The mouse orbits freely around the car; there is no auto-recenter and
    // no smoothing delay on the orbit angles or camera position.
    const carRoot = this.car.root.position;
    const carYaw = this.car.getYaw();
    const yaw = carYaw + this.driveOrbitYaw;
    const pitch = clamp(this.drivePitch, -0.85, 0.45);
    const target = new THREE.Vector3(carRoot.x, carRoot.y + 0.62, carRoot.z);

    const viewDirection = new THREE.Vector3(
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch),
    );
    const desiredPosition = target.clone().addScaledVector(viewDirection, -8.1);
    desiredPosition.y = Math.max(desiredPosition.y, 0.45);

    const collisionDirection = new THREE.Vector3().subVectors(desiredPosition, target);
    const wantedDistance = collisionDirection.length();
    collisionDirection.normalize();
    this.driveRaycaster.set(target, collisionDirection);
    this.driveRaycaster.far = wantedDistance + 0.1;
    const collisions = this.driveRaycaster.intersectObjects(this.cameraBlockers, false);
    let finalDistance = wantedDistance;
    if (collisions.length > 0) finalDistance = Math.max(1.4, collisions[0].distance - 0.3);
    const finalPosition = target.clone().addScaledVector(collisionDirection, finalDistance);

    this.camera.position.copy(finalPosition);
    this.camera.rotation.set(pitch, yaw, 0, 'YXZ');
    const targetFov = 60 + clamp(this.car.speedKmh / 80, 0, 1) * 4;
    this.camera.fov = damp(this.camera.fov, targetFov, 4, dt);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  updateEnvironment(dt) {
    for (const cloud of this.clouds) {
      cloud.group.position.x = cloud.baseX + Math.sin(this.elapsed * cloud.speed + cloud.phase) * 4.5;
    }
    for (const sway of this.treeSway) {
      sway.canopy.rotation.z = Math.sin(this.elapsed * sway.speed + sway.phase) * sway.amount;
      sway.canopy.rotation.x = Math.cos(this.elapsed * sway.speed * 0.8 + sway.phase) * sway.amount * 0.7;
    }
    if (this.pollen) {
      const positions = this.pollen.geometry.attributes.position;
      for (let i = 0; i < positions.count; i += 1) {
        const phase = this.pollenPhase[i];
        positions.setX(i, this.pollenBase[i * 3] + Math.sin(this.elapsed * 0.18 + phase) * 0.55);
        positions.setY(i, this.pollenBase[i * 3 + 1] + Math.sin(this.elapsed * 0.45 + phase * 1.7) * 0.18);
        positions.setZ(i, this.pollenBase[i * 3 + 2] + Math.cos(this.elapsed * 0.15 + phase) * 0.45);
      }
      positions.needsUpdate = true;
    }
  }

  loop() {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;
    this.updateEnvironment(dt);
    if (this.net && this.net.active) this.net.update(dt);

    if (this.menuMode) {
      this.updateMenuScene();
    } else if (this.playing) {
      this.player.update(dt, this.input);
      this.car.update(dt, this.input);
      this.world.step(1 / 60, dt, 4);

      if (this.botsEnabled) {
        for (const npc of this.npcs) npc.update(dt);
      }
      if (this.net && this.net.active) {
        for (const remote of this.net.remotes.values()) remote.update(dt);
      }
      this.player.updateVisual(dt);
      this.car.updateVisual(dt);
      this.updateBarrels();
      if (this.botsEnabled) this.checkCarHits();
      this.updatePlayerPrompt();

      if (this.driving) {
        this.updateDriveCamera(dt);
      } else {
        this.player.updateCamera(dt);
      }
      this.player.updateWeapon(dt);
      this.effects.update(dt);

      if (this.botsEnabled) {
        const alive = this.npcs.filter((npc) => npc.alive).length;
        if (alive !== this.lastAliveCount) {
          this.lastAliveCount = alive;
          this.ui.setDummyCount(alive);
        }
      }

      if (this.car.body.position.y < -8) this.car.reset();
      if (!this.driving && this.player.body.position.y < -8) this.player.respawn();
    }

    this.audio.update(dt);
    if (this.menuMode) {
      // Live courtyard behind, crisp player showcase composited on top.
      this.renderer.render(this.scene, this.camera);
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.showcaseScene, this.showcaseCamera);
      this.renderer.autoClear = true;
    } else {
      this.renderer.render(this.scene, this.camera);
    }

    if (!this.ready) {
      this.ready = true;
      this.ui.hideLoading();
    }
  }
}

const game = new Game();
window.__quietCourtyard = game;



