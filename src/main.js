import './style.css';
import JSZip from 'jszip';

const $ = (selector, root = document) => root.querySelector(selector);

const DB_NAME = 'retrosite-game-library';
const DB_VERSION = 1;
const STORE_NAME = 'games';
const SETTINGS_KEY = 'retrosite-player-settings-v2';

const el = {
  rom: $('#rom-file'),
  libraryFiles: $('#library-files'),
  library: $('#game-list'),
  libraryCount: $('#library-count'),
  search: $('#game-search'),
  consoleFilter: $('#console-filter'),
  sortGames: $('#sort-games'),
  status: $('#status'),
  message: $('#message'),
  screen: $('#screen-frame'),
  stage: $('#emulator-stage'),
  placeholder: $('#screen-placeholder'),
  handheld: $('#handheld'),
  fullscreen: $('#fullscreen-button'),
  backgroundColor: $('#background-color'),
  screenWidth: $('#screen-width'),
  reset: $('#reset-settings'),
  player: $('#player'),
  deviceControls: $('#device-controls'),
  joystick: $('#virtual-joystick'),
  joystickKnob: $('#joystick-knob'),
  buttonSize: $('#button-size'),
  buttonOpacity: $('#button-opacity'),
  buttonColor: $('#button-color'),
  joystickColor: $('#joystick-color'),
  hideControls: $('#hide-controls'),
  overlayControls: $('#overlay-controls')
};

const DEFAULTS = {
  backgroundColor: '#202638',
  screenWidth: 78,
  buttonSize: 58,
  buttonOpacity: 0.88,
  buttonColor: '#d8e0f0',
  joystickColor: '#d8e0f0',
  hideControls: false,
  overlayControls: false
};

const GBA_SYSTEM = {
  system: 'Game Boy Advance',
  category: 'nintendo',
  categoryLabel: 'Nintendo',
  artworkRepository: 'Nintendo_-_Game_Boy_Advance'
};

const SUPPORTED_ROM_EXTENSION = /\.gba$/i;
const SUPPORTED_FILE_EXTENSION = /\.(gba|zip)$/i;

let gameDatabase = null;
let emulatorFrame = null;
let romObjectUrl = null;
let selectedGameName = '';
let loadSequence = 0;
let cachedGames = [];

const pressedKeys = new Set();
const joystickKeys = new Set();

// -----------------------------------------------------------------------------
// General helpers
// -----------------------------------------------------------------------------

function status(text) {
  if (el.status) el.status.textContent = text;
}

function message(text = '', isError = false) {
  if (!el.message) return;

  el.message.textContent = text;
  el.message.hidden = !text;
  el.message.classList.toggle('error', Boolean(text && isError));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getDisplayName(filename) {
  const baseName = String(filename || '').split(/[\\/]/).pop();
  return baseName.replace(/\.[^.]+$/, '').trim() || 'Untitled Game';
}

function makeId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatFileSize(bytes = 0) {
  const size = Number(bytes) || 0;

  if (size < 1024 * 1024) {
    return `${Math.max(1, Math.round(size / 1024))} KB`;
  }

  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function getGameSystem(game) {
  return game?.system || GBA_SYSTEM.system;
}

function isMobileDevice() {
  return window.matchMedia('(max-width: 760px)').matches ||
    (navigator.maxTouchPoints > 1 &&
      window.matchMedia('(max-width: 1280px)').matches);
}

function isIPhoneOrIPod() {
  return /iPhone|iPod/i.test(navigator.userAgent) && !window.MSStream;
}

function makeNamedFile(data, filename, type = 'application/octet-stream') {
  try {
    return new File([data], filename, {
      type,
      lastModified: Date.now()
    });
  } catch (_) {
    const blob = data instanceof Blob
      ? data.slice(0, data.size, type)
      : new Blob([data], { type });

    try {
      Object.defineProperty(blob, 'name', {
        value: filename,
        configurable: true
      });
    } catch (_) {
      // The display name is also passed separately to the emulator.
    }

    return blob;
  }
}

// -----------------------------------------------------------------------------
// IndexedDB
// -----------------------------------------------------------------------------

function openGameDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('This browser does not support local game storage.'));
      return;
    }

    let request;

    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = event => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => {
      gameDatabase = request.result;

      gameDatabase.onversionchange = () => {
        gameDatabase?.close();
        gameDatabase = null;
      };

      resolve(gameDatabase);
    };

    request.onerror = () => {
      reject(request.error || new Error('Could not open the game library.'));
    };

    request.onblocked = () => {
      console.warn('Game library database upgrade is blocked.');
    };
  });
}

function saveGameRecord(record) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('Game storage is unavailable.'));
      return;
    }

    let transaction;

    try {
      transaction = gameDatabase.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put(record);
    } catch (error) {
      reject(error);
      return;
    }

    transaction.oncomplete = resolve;
    transaction.onerror = () => {
      reject(transaction.error || new Error('Could not save this game.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Saving was cancelled.'));
    };
  });
}

function getAllGames() {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('Game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();

    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => {
      reject(request.error || new Error('Could not read the library.'));
    };
  });
}

function getGameById(id) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('Game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(id);

    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => {
      reject(request.error || new Error('Could not find this game.'));
    };
  });
}

function deleteGameRecord(id) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('Game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(id);

    transaction.oncomplete = resolve;
    transaction.onerror = () => {
      reject(transaction.error || new Error('Could not remove this game.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Removal was cancelled.'));
    };
  });
}

// -----------------------------------------------------------------------------
// GBA ROM and ZIP handling
// -----------------------------------------------------------------------------

async function getGbaFilesFromArchive(file) {
  let archive;

  try {
    archive = await JSZip.loadAsync(file);
  } catch (_) {
    throw new Error('This ZIP file is damaged or cannot be opened.');
  }

  return Object.values(archive.files).filter(entry =>
    !entry.dir && SUPPORTED_ROM_EXTENSION.test(entry.name)
  );
}

async function validateGameFile(file) {
  if (!file?.name) {
    throw new Error('No game file was selected.');
  }

  const extension = file.name.split('.').pop().toLowerCase();

  if (extension === 'gba') return true;

  if (extension !== 'zip') {
    throw new Error('Select a GBA ROM (.gba) or a ZIP containing one GBA ROM.');
  }

  const games = await getGbaFilesFromArchive(file);

  if (games.length === 0) {
    throw new Error('No GBA ROM was found inside this ZIP.');
  }

  if (games.length > 1) {
    throw new Error('This ZIP contains multiple GBA ROMs. Keep only one ROM inside each ZIP.');
  }

  return true;
}

async function extractGame(file) {
  const extension = file.name.split('.').pop().toLowerCase();

  if (extension === 'gba') {
    return makeNamedFile(
      file,
      file.name,
      file.type || 'application/octet-stream'
    );
  }

  if (extension !== 'zip') {
    throw new Error('Unsupported game file.');
  }

  message('Opening ZIP archive...');

  const games = await getGbaFilesFromArchive(file);

  if (games.length === 0) {
    throw new Error('No GBA ROM was found inside this ZIP.');
  }

  if (games.length > 1) {
    throw new Error('This ZIP contains multiple GBA games.');
  }

  message('Extracting game...');

  const data = await games[0].async('uint8array');
  const filename = games[0].name.split(/[\\/]/).pop() || 'game.gba';

  return makeNamedFile(data, filename, 'application/octet-stream');
}

// -----------------------------------------------------------------------------
// Library uploads
// -----------------------------------------------------------------------------

async function addGamesToLibrary(fileList) {
  const files = Array.from(fileList || []);

  if (!files.length) return;

  if (!gameDatabase) {
    message('Local game storage is unavailable. Try a normal Safari browsing tab.', true);
    return;
  }

  const supported = files.filter(file =>
    SUPPORTED_FILE_EXTENSION.test(file.name)
  );

  const invalidCount = files.length - supported.length;
  const errors = [];
  let added = 0;

  if (!supported.length) {
    message('Select a .gba file or a ZIP containing one GBA ROM.', true);
    return;
  }

  for (let index = 0; index < supported.length; index += 1) {
    const file = supported[index];

    status(`Adding game ${index + 1}/${supported.length}`);
    message(`Checking ${file.name}...`);

    try {
      await validateGameFile(file);

      const record = {
        id: makeId(),
        name: getDisplayName(file.name),
        fileName: file.name,
        system: GBA_SYSTEM.system,
        category: GBA_SYSTEM.category,
        categoryLabel: GBA_SYSTEM.categoryLabel,
        artworkRepository: GBA_SYSTEM.artworkRepository,
        artworkTitle: getDisplayName(file.name),
        blob: file.slice(0, file.size, file.type || 'application/octet-stream'),
        type: file.type || 'application/octet-stream',
        size: file.size || 0,
        addedAt: Date.now()
      };

      await saveGameRecord(record);
      added += 1;
    } catch (error) {
      console.error('Game upload error:', file.name, error);
      errors.push(`${file.name}: ${error.message}`);
    }
  }

  if (invalidCount) {
    errors.push(`${invalidCount} unsupported file(s) skipped.`);
  }

  await renderLibrary();

  status(`${added} game(s) added`);

  if (errors.length) {
    message(`Added ${added} game(s). ${errors.join(' | ')}`, added === 0);
  } else {
    message(`Successfully added ${added} game(s) to your library.`);
  }
}

function setupLibraryUpload() {
  el.libraryFiles?.addEventListener('change', async event => {
    try {
      await addGamesToLibrary(event.target.files);
    } catch (error) {
      console.error(error);
      message(error.message || 'Unable to add games.', true);
    } finally {
      // Allows selecting the same file again on Safari.
      event.target.value = '';
    }
  });
}

// -----------------------------------------------------------------------------
// Game artwork
// -----------------------------------------------------------------------------

function sanitizeArtworkTitle(title) {
  return String(title || '').replace(/[&*\\/:<>?|"']/g, '_');
}

function getArtworkCandidates(game) {
  const repository = game.artworkRepository || GBA_SYSTEM.artworkRepository;
  const title = sanitizeArtworkTitle(game.artworkTitle || game.name);

  if (!repository || !title) return [];

  const root =
    `https://raw.githubusercontent.com/libretro-thumbnails/${repository}/master`;

  const file = `${encodeURIComponent(title)}.png`;

  return [
    `${root}/Named_Boxarts/${file}`,
    `${root}/Named_Titles/${file}`,
    `${root}/Named_Snaps/${file}`
  ];
}

function createGameArtwork(game) {
  const art = document.createElement('div');
  art.className = 'game-art';

  const image = document.createElement('img');
  image.className = 'game-cover';
  image.alt = `${game.name} cover artwork`;
  image.loading = 'lazy';
  image.decoding = 'async';

  const candidates = getArtworkCandidates(game);
  let candidateIndex = 0;

  function showFallback() {
    image.remove();
    art.classList.add('game-art-placeholder');

    const fallback = document.createElement('span');
    fallback.className = 'cover-fallback-title';
    fallback.textContent = game.name || 'RETROSITE';

    art.appendChild(fallback);
  }

  if (!candidates.length) {
    showFallback();
    return art;
  }

  image.onerror = () => {
    candidateIndex += 1;

    if (candidateIndex < candidates.length) {
      image.src = candidates[candidateIndex];
    } else {
      showFallback();
    }
  };

  image.src = candidates[0];
  art.appendChild(image);

  return art;
}

// -----------------------------------------------------------------------------
// Library cards, search, filter and sorting
// -----------------------------------------------------------------------------

function gameMatchesCategory(game, filter) {
  if (filter === 'all') return true;

  const category = game.category || GBA_SYSTEM.category;
  const system = getGameSystem(game).toLowerCase();

  if (filter === 'nintendo') return category === 'nintendo';
  if (filter === 'gba') return system === 'game boy advance';
  if (filter === 'sega') return category === 'sega';
  if (filter === 'atari') return category === 'atari';

  if (filter === 'other') {
    return !['nintendo', 'sega', 'atari'].includes(category);
  }

  return true;
}

function createGameCard(game) {
  const card = document.createElement('article');
  card.className = 'game-card';

  const details = document.createElement('div');
  details.className = 'game-card-details';

  const title = document.createElement('h3');
  title.textContent = game.name;

  const description = document.createElement('p');
  description.textContent =
    `${getGameSystem(game)} · ${formatFileSize(game.size)}`;

  details.append(title, description);

  const actions = document.createElement('div');
  actions.className = 'game-card-actions';

  const playButton = document.createElement('button');
  playButton.type = 'button';
  playButton.className = 'text-button choose-game';
  playButton.textContent = 'Play';

  playButton.addEventListener('click', () => {
    void playLibraryGame(game.id);
  });

  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.className = 'remove-game';
  removeButton.textContent = 'Remove';

  removeButton.addEventListener('click', async () => {
    if (!window.confirm(`Remove "${game.name}" from your library?`)) return;

    try {
      await deleteGameRecord(game.id);
      await renderLibrary();
      message(`${game.name} was removed from your library.`);
    } catch (error) {
      console.error(error);
      message(error.message || 'Could not remove this game.', true);
    }
  });

  actions.append(playButton, removeButton);
  card.append(createGameArtwork(game), details, actions);

  return card;
}

function renderLibraryView() {
  if (!el.library) return;

  const query = (el.search?.value || '').trim().toLowerCase();
  const category = el.consoleFilter?.value || 'all';
  const sortMode = el.sortGames?.value || 'az';

  const games = cachedGames.filter(game => {
    const searchable = [
      game.name,
      game.fileName,
      getGameSystem(game)
    ].filter(Boolean).join(' ').toLowerCase();

    return searchable.includes(query) &&
      gameMatchesCategory(game, category);
  });

  games.sort((a, b) => {
    if (sortMode === 'za') return b.name.localeCompare(a.name);
    if (sortMode === 'newest') return (b.addedAt || 0) - (a.addedAt || 0);
    if (sortMode === 'oldest') return (a.addedAt || 0) - (b.addedAt || 0);

    return a.name.localeCompare(b.name);
  });

  el.library.replaceChildren();

  if (el.libraryCount) {
    el.libraryCount.textContent =
      query || category !== 'all'
        ? `${games.length} of ${cachedGames.length} games`
        : `${cachedGames.length} ${cachedGames.length === 1 ? 'game' : 'games'} stored`;
  }

  if (!games.length) {
    const empty = document.createElement('div');
    empty.className = 'library-empty';

    empty.textContent = cachedGames.length === 0
      ? 'Your library is empty. Select "Add games to library" to upload games.'
      : 'No games match your search or category.';

    el.library.appendChild(empty);
    return;
  }

  games.forEach(game => {
    el.library.appendChild(createGameCard(game));
  });
}

async function renderLibrary() {
  if (!gameDatabase || !el.library) return;

  cachedGames = await getAllGames();
  renderLibraryView();
}

function setupLibraryControls() {
  el.search?.addEventListener('input', renderLibraryView);
  el.consoleFilter?.addEventListener('change', renderLibraryView);
  el.sortGames?.addEventListener('change', renderLibraryView);
}
// -----------------------------------------------------------------------------
// Fullscreen and mobile orientation
// -----------------------------------------------------------------------------

function isPlayerFullscreen() {
  return Boolean(el.player?.classList.contains('is-fullscreen')) ||
    document.fullscreenElement === el.player ||
    document.webkitFullscreenElement === el.player;
}

function requestLandscapeOrientation() {
  try {
    if (screen.orientation?.lock) {
      screen.orientation.lock('landscape').catch(() => {
        // iPhone Safari may not allow orientation locking.
      });
    }
  } catch (_) {
    // Continue with responsive rotation support.
  }
}

function updateFullscreenButton() {
  if (!el.fullscreen) return;

  const active = isPlayerFullscreen();

  el.fullscreen.textContent = active ? 'Exit full screen' : 'Full screen';
  el.fullscreen.setAttribute('aria-pressed', String(active));
}

function setPlayerOverlay(active) {
  if (!el.player) return;

  el.player.classList.toggle('is-fullscreen', active);
  document.documentElement.classList.toggle('player-overlay-open', active);
  document.body.classList.toggle('player-overlay-open', active);

  updateFullscreenButton();
}

async function enterPlayerFullscreen({
  fromUserGesture = false,
  forceOverlay = false
} = {}) {
  if (!el.player || isPlayerFullscreen()) return;

  if (fromUserGesture) requestLandscapeOrientation();

  const canUseNativeFullscreen =
    !isIPhoneOrIPod() &&
    !forceOverlay &&
    Boolean(document.fullscreenEnabled) &&
    typeof el.player.requestFullscreen === 'function';

  if (canUseNativeFullscreen) {
    try {
      const request = el.player.requestFullscreen({
        navigationUI: 'hide'
      });

      await request;
      updateFullscreenButton();
      return;
    } catch (error) {
      console.warn('Native fullscreen unavailable:', error);
    }
  }

  // iPhone Safari fallback.
  setPlayerOverlay(true);
}

async function exitPlayerFullscreen() {
  const nativeElement =
    document.fullscreenElement ||
    document.webkitFullscreenElement;

  if (nativeElement === el.player) {
    try {
      if (document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch (error) {
      console.warn('Could not exit native fullscreen:', error);
    }
  }

  setPlayerOverlay(false);

  try {
    screen.orientation?.unlock?.();
  } catch (_) {
    // Not supported on every device.
  }
}

async function togglePlayerFullscreen() {
  if (isPlayerFullscreen()) {
    await exitPlayerFullscreen();
  } else {
    await enterPlayerFullscreen({
      fromUserGesture: true,
      forceOverlay: isIPhoneOrIPod()
    });
  }
}

function setupFullscreen() {
  el.fullscreen?.addEventListener('click', () => {
    void togglePlayerFullscreen();
  });

  document.addEventListener('fullscreenchange', updateFullscreenButton);
  document.addEventListener('webkitfullscreenchange', updateFullscreenButton);

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isPlayerFullscreen()) {
      void exitPlayerFullscreen();
    }
  });
}

// -----------------------------------------------------------------------------
// Virtual PSP controls
// -----------------------------------------------------------------------------

function sendVirtualKey(key, pressed) {
  if (!emulatorFrame?.contentWindow) return;

  try {
    emulatorFrame.contentWindow.postMessage({
      type: 'RETROSITE_VIRTUAL_KEY',
      key,
      pressed: Boolean(pressed)
    }, location.origin);
  } catch (error) {
    console.warn('Could not send virtual control:', error);
  }
}

function pressKey(key) {
  if (!key || pressedKeys.has(key)) return;

  pressedKeys.add(key);
  sendVirtualKey(key, true);
}

function releaseKey(key) {
  if (!key || !pressedKeys.has(key)) return;

  pressedKeys.delete(key);
  sendVirtualKey(key, false);
}

function releaseAllVirtualKeys() {
  [...pressedKeys].forEach(releaseKey);
  joystickKeys.clear();

  el.joystick?.classList.remove('is-active');

  if (el.joystickKnob) {
    el.joystickKnob.style.transform = 'translate(-50%, -50%)';
  }
}

function setupActionButtons() {
  const buttons = document.querySelectorAll(
    '#device-controls .device-button[data-key], .shoulder-controls .device-button[data-key]'
  );

  buttons.forEach(button => {
    const key = button.dataset.key;

    if (!key) return;

    button.addEventListener('pointerdown', event => {
      event.preventDefault();

      try {
        button.setPointerCapture(event.pointerId);
      } catch (_) {
        // Pointer capture is not available in every browser.
      }

      button.classList.add('is-pressed');
      pressKey(key);
    });

    const release = event => {
      if (event) event.preventDefault();

      button.classList.remove('is-pressed');
      releaseKey(key);
    };

    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
    button.addEventListener('lostpointercapture', release);
    button.addEventListener('contextmenu', event => event.preventDefault());
  });
}

// -----------------------------------------------------------------------------
// Virtual joystick
// -----------------------------------------------------------------------------

function updateJoystickKeys(nextKeys) {
  nextKeys.forEach(key => {
    if (!joystickKeys.has(key)) {
      pressKey(key);
    }
  });

  joystickKeys.forEach(key => {
    if (!nextKeys.has(key)) {
      releaseKey(key);
    }
  });

  joystickKeys.clear();
  nextKeys.forEach(key => joystickKeys.add(key));
}

function moveJoystick(event) {
  if (!el.joystick || !el.joystickKnob) return;

  const rect = el.joystick.getBoundingClientRect();

  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;

  let dx = event.clientX - centerX;
  let dy = event.clientY - centerY;

  const maxDistance = Math.max(1, rect.width * 0.27);
  const distance = Math.hypot(dx, dy);

  if (distance > maxDistance) {
    const scale = maxDistance / distance;
    dx *= scale;
    dy *= scale;
  }

  el.joystickKnob.style.transform =
    `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;

  const normalizedX = dx / maxDistance;
  const normalizedY = dy / maxDistance;

  const nextKeys = new Set();
  const threshold = 0.32;

  if (normalizedY < -threshold) nextKeys.add('ArrowUp');
  if (normalizedY > threshold) nextKeys.add('ArrowDown');
  if (normalizedX < -threshold) nextKeys.add('ArrowLeft');
  if (normalizedX > threshold) nextKeys.add('ArrowRight');

  el.joystick.classList.toggle('is-active', nextKeys.size > 0);

  updateJoystickKeys(nextKeys);
}

function resetJoystick() {
  updateJoystickKeys(new Set());

  el.joystick?.classList.remove('is-active');

  if (el.joystickKnob) {
    el.joystickKnob.style.transform = 'translate(-50%, -50%)';
  }
}

function setupJoystick() {
  if (!el.joystick) return;

  el.joystick.style.touchAction = 'none';

  el.joystick.addEventListener('pointerdown', event => {
    event.preventDefault();

    try {
      el.joystick.setPointerCapture(event.pointerId);
    } catch (_) {
      // Continue without pointer capture if unavailable.
    }

    moveJoystick(event);
  });

  el.joystick.addEventListener('pointermove', event => {
    if (!event.buttons && event.pointerType === 'mouse') return;
    if (!el.joystick.hasPointerCapture?.(event.pointerId)) return;

    event.preventDefault();
    moveJoystick(event);
  });

  el.joystick.addEventListener('pointerup', event => {
    event.preventDefault();
    resetJoystick();
  });

  el.joystick.addEventListener('pointercancel', resetJoystick);
  el.joystick.addEventListener('lostpointercapture', resetJoystick);

  // Keyboard accessibility for the joystick.
  el.joystick.addEventListener('keydown', event => {
    const keyMap = {
      ArrowUp: 'ArrowUp',
      ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft',
      ArrowRight: 'ArrowRight'
    };

    const key = keyMap[event.key];

    if (key) {
      event.preventDefault();
      pressKey(key);
    }
  });

  el.joystick.addEventListener('keyup', event => {
    if (event.key.startsWith('Arrow')) {
      event.preventDefault();
      releaseKey(event.key);
    }
  });
}

function setupVirtualControls() {
  setupActionButtons();
  setupJoystick();

  window.addEventListener('blur', releaseAllVirtualKeys);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAllVirtualKeys();
  });
}

// -----------------------------------------------------------------------------
// Play saved games
// -----------------------------------------------------------------------------

async function playLibraryGame(id) {
  try {
    const record = await getGameById(id);

    if (!record) {
      throw new Error('This game is no longer in your library.');
    }

    const file = makeNamedFile(
      record.blob,
      record.fileName,
      record.type || 'application/octet-stream'
    );

    await loadRom(file, record.name);

    el.player?.scrollIntoView({
      behavior: 'smooth',
      block: 'start'
    });
  } catch (error) {
    console.error(error);
    status('Could not open game');
    message(error.message || 'Unable to open this game.', true);
  }
}

// -----------------------------------------------------------------------------
// Emulator iframe
// -----------------------------------------------------------------------------

function connectEmulator(gameFile, displayName) {
  if (!el.stage) {
    throw new Error('The emulator screen could not be found.');
  }

  // Release previous emulator and object URL.
  releaseAllVirtualKeys();

  emulatorFrame?.remove();
  emulatorFrame = null;

  if (romObjectUrl) {
    URL.revokeObjectURL(romObjectUrl);
    romObjectUrl = null;
  }

  romObjectUrl = URL.createObjectURL(gameFile);

  const frame = document.createElement('iframe');

  frame.className = 'emulator-frame';
  frame.title = `Retrosite emulator: ${displayName}`;
  frame.allow = 'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write';

  frame.setAttribute('allowfullscreen', '');
  frame.setAttribute('webkitallowfullscreen', '');
  frame.setAttribute('mozallowfullscreen', '');
  frame.setAttribute('playsinline', '');
  frame.setAttribute('scrolling', 'no');

  frame.tabIndex = 0;

  const params = new URLSearchParams();

  params.set('game', romObjectUrl);
  params.set('name', displayName);

  emulatorFrame = frame;

  frame.addEventListener('load', () => {
    try {
      frame.contentWindow?.focus();
    } catch (_) {
      // Safari can restrict iframe focus.
    }
  }, { once: true });

  el.stage.replaceChildren(frame);

  const base = import.meta.env.BASE_URL || '/';

  frame.src = `${base}emulator.html?${params.toString()}`;

  if (el.placeholder) {
    el.placeholder.hidden = true;
  }
}

// -----------------------------------------------------------------------------
// Load ROM
// -----------------------------------------------------------------------------

async function loadRom(
  file,
  displayName = getDisplayName(file?.name)
) {
  if (!file) return;

  if (!SUPPORTED_FILE_EXTENSION.test(file.name || '')) {
    status('Unsupported file');
    message('Select a GBA ROM or a ZIP containing one GBA ROM.', true);
    return;
  }

  const currentSequence = ++loadSequence;

  selectedGameName = displayName || getDisplayName(file.name);

  status('Preparing game...');
  message('Checking game file...');

  try {
    await validateGameFile(file);

    const gameFile = await extractGame(file);

    if (currentSequence !== loadSequence) return;

    connectEmulator(gameFile, selectedGameName);

    status('Loading emulator...');
    message('Emulator loading. Tap Start Game inside the emulator when ready.');
  } catch (error) {
    console.error('ROM loading error:', error);

    if (currentSequence !== loadSequence) return;

    status('Game loading failed');
    message(error.message || 'Unable to load this game.', true);
  }
}

// -----------------------------------------------------------------------------
// Direct ROM selection and drag/drop
// -----------------------------------------------------------------------------

function setupRomPicker() {
  el.rom?.addEventListener('change', event => {
    const file = event.target.files?.[0];

    if (file) {
      void loadRom(file);
    }

    // Allows selecting the same ROM again in Safari.
    event.target.value = '';
  });

  el.screen?.addEventListener('dragover', event => {
    event.preventDefault();
    el.screen.classList.add('drag-over');
  });

  el.screen?.addEventListener('dragleave', () => {
    el.screen.classList.remove('drag-over');
  });

  el.screen?.addEventListener('drop', event => {
    event.preventDefault();

    el.screen.classList.remove('drag-over');

    const file = event.dataTransfer?.files?.[0];

    if (file) {
      void loadRom(file);
    }
  });
}

// -----------------------------------------------------------------------------
// Player appearance customization
// -----------------------------------------------------------------------------

function readSavedSettings() {
  try {
    const stored = JSON.parse(
      localStorage.getItem(SETTINGS_KEY) || '{}'
    );

    return {
      backgroundColor: /^#[0-9a-f]{6}$/i.test(stored.backgroundColor || '')
        ? stored.backgroundColor
        : DEFAULTS.backgroundColor,

      screenWidth: Number.isFinite(Number(stored.screenWidth))
        ? clamp(Number(stored.screenWidth), 45, 100)
        : DEFAULTS.screenWidth,

      buttonSize: Number.isFinite(Number(stored.buttonSize))
        ? clamp(Number(stored.buttonSize), 42, 88)
        : DEFAULTS.buttonSize,

      buttonOpacity: Number.isFinite(Number(stored.buttonOpacity))
        ? clamp(Number(stored.buttonOpacity), 0.25, 1)
        : DEFAULTS.buttonOpacity,

      buttonColor: /^#[0-9a-f]{6}$/i.test(stored.buttonColor || '')
        ? stored.buttonColor
        : DEFAULTS.buttonColor,

      joystickColor: /^#[0-9a-f]{6}$/i.test(stored.joystickColor || '')
        ? stored.joystickColor
        : DEFAULTS.joystickColor,

      hideControls: Boolean(stored.hideControls),
      overlayControls: Boolean(stored.overlayControls)
    };
  } catch (_) {
    return { ...DEFAULTS };
  }
}

function readSettings() {
  return {
    backgroundColor: el.backgroundColor?.value || DEFAULTS.backgroundColor,

    screenWidth: clamp(
      Number(el.screenWidth?.value ?? DEFAULTS.screenWidth),
      45,
      100
    ),

    buttonSize: clamp(
      Number(el.buttonSize?.value ?? DEFAULTS.buttonSize),
      42,
      88
    ),

    buttonOpacity: clamp(
      Number(el.buttonOpacity?.value ?? DEFAULTS.buttonOpacity),
      0.25,
      1
    ),

    buttonColor: el.buttonColor?.value || DEFAULTS.buttonColor,
    joystickColor: el.joystickColor?.value || DEFAULTS.joystickColor,

    hideControls: Boolean(el.hideControls?.checked),
    overlayControls: Boolean(el.overlayControls?.checked)
  };
}

function applySettings(settings = DEFAULTS) {
  const safe = {
    backgroundColor: /^#[0-9a-f]{6}$/i.test(settings.backgroundColor || '')
      ? settings.backgroundColor
      : DEFAULTS.backgroundColor,

    screenWidth: clamp(Number(settings.screenWidth ?? DEFAULTS.screenWidth), 45, 100),
    buttonSize: clamp(Number(settings.buttonSize ?? DEFAULTS.buttonSize), 42, 88),
    buttonOpacity: clamp(Number(settings.buttonOpacity ?? DEFAULTS.buttonOpacity), 0.25, 1),

    buttonColor: /^#[0-9a-f]{6}$/i.test(settings.buttonColor || '')
      ? settings.buttonColor
      : DEFAULTS.buttonColor,

    joystickColor: /^#[0-9a-f]{6}$/i.test(settings.joystickColor || '')
      ? settings.joystickColor
      : DEFAULTS.joystickColor,

    hideControls: Boolean(settings.hideControls),
    overlayControls: Boolean(settings.overlayControls)
  };

  const root = document.documentElement;

  root.style.setProperty('--handheld-color', safe.backgroundColor);
  root.style.setProperty('--screen-width', `${safe.screenWidth}%`);
  root.style.setProperty('--control-size', `${safe.buttonSize}px`);
  root.style.setProperty('--control-opacity', String(safe.buttonOpacity));
  root.style.setProperty('--control-color', safe.buttonColor);
  root.style.setProperty('--joystick-color', safe.joystickColor);

  el.handheld?.classList.toggle('hide-controls', safe.hideControls);
  el.handheld?.classList.toggle('overlay-controls', safe.overlayControls);

  if (el.backgroundColor) el.backgroundColor.value = safe.backgroundColor;
  if (el.screenWidth) el.screenWidth.value = String(safe.screenWidth);
  if (el.buttonSize) el.buttonSize.value = String(safe.buttonSize);
  if (el.buttonOpacity) el.buttonOpacity.value = String(safe.buttonOpacity);
  if (el.buttonColor) el.buttonColor.value = safe.buttonColor;
  if (el.joystickColor) el.joystickColor.value = safe.joystickColor;
  if (el.hideControls) el.hideControls.checked = safe.hideControls;
  if (el.overlayControls) el.overlayControls.checked = safe.overlayControls;
}

function saveSettings() {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify(readSettings())
    );
  } catch (error) {
    console.warn('Could not save appearance settings:', error);
    message('The browser could not save appearance settings.', true);
  }
}

function setupSettings() {
  applySettings(readSavedSettings());

  const controls = [
    el.backgroundColor,
    el.screenWidth,
    el.buttonSize,
    el.buttonOpacity,
    el.buttonColor,
    el.joystickColor,
    el.hideControls,
    el.overlayControls
  ].filter(Boolean);

  controls.forEach(control => {
    const eventName = control.type === 'checkbox'
      ? 'change'
      : 'input';

    control.addEventListener(eventName, () => {
      applySettings(readSettings());
      saveSettings();
    });
  });

  el.reset?.addEventListener('click', () => {
    applySettings(DEFAULTS);
    saveSettings();
    message('Appearance and controls restored to defaults.');
  });
}

// -----------------------------------------------------------------------------
// Emulator communication
// -----------------------------------------------------------------------------

function setupEmulatorMessages() {
  window.addEventListener('message', event => {
    // Only accept messages from our own emulator iframe.
    if (event.origin !== location.origin) return;
    if (event.source !== emulatorFrame?.contentWindow) return;

    const data = event.data;

    if (!data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'RETROSITE_EMULATOR_READY':
        // Important: do not auto-fullscreen or auto-start.
        status('Emulator ready');
        message('Ready. Use the emulator menu and tap Start Game when you want to play.');
        break;

      case 'RETROSITE_GAME_STARTED':
        status(`Playing: ${selectedGameName}`);
        message('');
        break;

      case 'RETROSITE_EMULATOR_ERROR':
        status('Emulator error');
        message(data.message || 'The emulator could not start.', true);
        break;

      case 'RETROSITE_FULLSCREEN_REQUEST':
        void enterPlayerFullscreen({
          fromUserGesture: true,
          forceOverlay: isIPhoneOrIPod()
        });
        break;

      case 'RETROSITE_FULLSCREEN_EXIT':
        void exitPlayerFullscreen();
        break;

      default:
        break;
    }
  });
}

// -----------------------------------------------------------------------------
// App initialization
// -----------------------------------------------------------------------------

async function initialize() {
  // Set up all page events before opening IndexedDB.
  // This ensures the direct ROM picker still works if storage fails.
  setupSettings();
  setupRomPicker();
  setupLibraryUpload();
  setupLibraryControls();
  setupFullscreen();
  setupVirtualControls();
  setupEmulatorMessages();

  status('Opening game library...');

  try {
    await openGameDatabase();
    await renderLibrary();

    status('Ready');
  } catch (error) {
    console.error('Library initialization failed:', error);

    status('Player ready · library unavailable');

    message(
      'Safari could not open local game storage. Use a normal browsing tab instead of Private Browsing, or select a game directly in the player.',
      true
    );
  }
}

// Release the game file URL when the page is leaving.
window.addEventListener('beforeunload', () => {
  releaseAllVirtualKeys();

  if (romObjectUrl) {
    URL.revokeObjectURL(romObjectUrl);
    romObjectUrl = null;
  }
});

// Start exactly once.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize, {
    once: true
  });
} else {
  void initialize();
}
// Start Retrosite
async function initializeRetrosite() {
  // Activate page controls
  setupLibraryControls();
  setupLibraryUpload();
  setupRomPicker();
  setupFullscreen();
  setupSettings();

  // Open the local game library
  try {
    await openGameDatabase();
    await renderLibrary();
    status('Waiting for a ROM');
  } catch (error) {
    console.error('Retrosite initialization failed:', error);
    status('Library unavailable');
    message(
      error.message || 'Could not initialize the game library.',
      true
    );
  }
}

void initializeRetrosite();
