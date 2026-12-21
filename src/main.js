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
  player: $('#player')
};

const DEFAULTS = {
  backgroundColor: '#202638',
  screenWidth: 78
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
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatFileSize(bytes = 0) {
  const safeBytes = Number(bytes) || 0;
  if (safeBytes < 1024 * 1024) return `${Math.max(1, Math.round(safeBytes / 1024))} KB`;
  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getGameSystem(game) {
  return game?.system || GBA_SYSTEM.system;
}

function isMobileDevice() {
  return window.matchMedia('(max-width: 760px)').matches ||
    (navigator.maxTouchPoints > 1 && window.matchMedia('(max-width: 1280px)').matches);
}

function isIPhoneOrIPod() {
  return /iPhone|iPod/i.test(navigator.userAgent) && !window.MSStream;
}

function makeNamedFile(data, filename, type = 'application/octet-stream') {
  try {
    return new File([data], filename, { type, lastModified: Date.now() });
  } catch (error) {
    // Older Safari versions may not expose the File constructor consistently.
    const blob = data instanceof Blob ? data.slice(0, data.size, type) : new Blob([data], { type });
    try {
      Object.defineProperty(blob, 'name', { value: filename, configurable: true });
    } catch (_) {
      // The ROM loader also receives the display name separately.
    }
    return blob;
  }
}

// -----------------------------------------------------------------------------
// IndexedDB storage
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
      console.warn('Retrosite game library database upgrade is blocked.');
    };
  });
}

function saveGameRecord(record) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('Local game storage is unavailable in this browser session.'));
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

    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Could not save this game.'));
    transaction.onabort = () => reject(transaction.error || new Error('Game storage operation was cancelled.'));
  });
}

function getAllGames() {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('The local game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error('Could not read the game library.'));
  });
}

function getGameById(id) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('The local game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('Could not find this game.'));
  });
}

function deleteGameRecord(id) {
  return new Promise((resolve, reject) => {
    if (!gameDatabase) {
      reject(new Error('The local game library is unavailable.'));
      return;
    }

    const transaction = gameDatabase.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Could not remove this game.'));
    transaction.onabort = () => reject(transaction.error || new Error('The remove operation was cancelled.'));
  });
}

// -----------------------------------------------------------------------------
// ROM validation and ZIP extraction
// -----------------------------------------------------------------------------
async function getGbaFilesFromArchive(file) {
  let archive;
  try {
    archive = await JSZip.loadAsync(file);
  } catch (error) {
    throw new Error('This ZIP file is damaged, encrypted, or could not be opened.');
  }

  return Object.values(archive.files).filter(entry =>
    !entry.dir && SUPPORTED_ROM_EXTENSION.test(entry.name)
  );
}

async function validateGameFile(file) {
  if (!file?.name) throw new Error('No game file was selected.');
  const extension = file.name.split('.').pop().toLowerCase();

  if (extension === 'gba') return true;
  if (extension !== 'zip') {
    throw new Error('Choose a Game Boy Advance (.gba) ROM or a ZIP containing one GBA ROM.');
  }

  const games = await getGbaFilesFromArchive(file);
  if (games.length === 0) throw new Error('This ZIP does not contain a GBA game (.gba).');
  if (games.length > 1) throw new Error('This ZIP contains more than one GBA game. Please keep one ROM in each ZIP.');
  return true;
}

async function extractGame(file) {
  const extension = file.name.split('.').pop().toLowerCase();
  if (extension === 'gba') {
    return makeNamedFile(file, file.name, file.type || 'application/octet-stream');
  }
  if (extension !== 'zip') {
    throw new Error('Choose a GBA ROM or ZIP archive.');
  }

  message('Opening ZIP archive...');
  const games = await getGbaFilesFromArchive(file);
  if (games.length === 0) throw new Error('No GBA game was found inside this ZIP.');
  if (games.length > 1) throw new Error('This ZIP contains multiple GBA games. Please keep one ROM in each ZIP.');

  message('Extracting game...');
  const gameData = await games[0].async('uint8array');
  const gameName = games[0].name.split(/[\\/]/).pop() || 'game.gba';
  return makeNamedFile(gameData, gameName, 'application/octet-stream');
}

// -----------------------------------------------------------------------------
// Add games to the local library
// -----------------------------------------------------------------------------
async function addGamesToLibrary(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const supportedFiles = files.filter(file => SUPPORTED_FILE_EXTENSION.test(file.name));
  const invalidFiles = files.filter(file => !SUPPORTED_FILE_EXTENSION.test(file.name));

  if (!supportedFiles.length) {
    message('No supported files were selected. Choose a .gba ROM or a .zip containing one GBA ROM.', true);
    return;
  }

  if (!gameDatabase) {
    message('Safari did not make local storage available. Try a normal (not Private) browsing tab, or use Select in the player to load a game without saving it.', true);
    return;
  }

  let added = 0;
  const errors = [];

  for (let index = 0; index < supportedFiles.length; index += 1) {
    const file = supportedFiles[index];
    status(`Adding game ${index + 1} of ${supportedFiles.length}`);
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
      console.error(`Could not add ${file.name}:`, error);
      errors.push(`${file.name}: ${error.message || 'Unable to save this file.'}`);
    }
  }

  if (invalidFiles.length) errors.push(`${invalidFiles.length} unsupported file(s) were skipped.`);

  try {
    await renderLibrary();
  } catch (error) {
    console.error('Could not refresh the library:', error);
  }

  status(`${added} game(s) added`);
  if (errors.length) {
    message(`Added ${added} game(s). Problems: ${errors.join(' | ')}`, added === 0);
  } else {
    message(`Successfully added ${added} game(s) to your library.`);
  }
}

function setupLibraryUpload() {
  el.libraryFiles?.addEventListener('change', async event => {
    const files = event.target.files;
    if (!files?.length) return;

    try {
      await addGamesToLibrary(files);
    } catch (error) {
      console.error(error);
      status('Library upload failed');
      message(error.message || 'Unable to save the selected games.', true);
    } finally {
      // Allows selecting the same file again in Safari.
      event.target.value = '';
    }
  });
}

// -----------------------------------------------------------------------------
// Game artwork
// -----------------------------------------------------------------------------
function sanitizeArtworkTitle(title) {
  return String(title || '').replace(/[&*\\/:<>?\|"']/g, '_');
}

function getArtworkCandidates(game) {
  const repository = game.artworkRepository || GBA_SYSTEM.artworkRepository;
  const title = sanitizeArtworkTitle(game.artworkTitle || game.name);
  if (!repository || !title) return [];

  const root = `https://raw.githubusercontent.com/libretro-thumbnails/${repository}/master`;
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

  const showFallback = () => {
    image.remove();
    art.classList.add('game-art-placeholder');
    const fallback = document.createElement('span');
    fallback.className = 'cover-fallback-title';
    fallback.textContent = game.name || 'RETROSITE';
    art.appendChild(fallback);
  };

  if (!candidates.length) {
    showFallback();
    return art;
  }

  image.onerror = () => {
    candidateIndex += 1;
    if (candidateIndex < candidates.length) image.src = candidates[candidateIndex];
    else showFallback();
  };
  image.src = candidates[0];
  art.appendChild(image);
  return art;
}

// -----------------------------------------------------------------------------
// Library display, search, filter and sort
// -----------------------------------------------------------------------------
function gameMatchesCategory(game, filter) {
  if (filter === 'all') return true;
  const category = game.category || GBA_SYSTEM.category;
  const system = getGameSystem(game).toLowerCase();

  if (filter === 'nintendo') return category === 'nintendo';
  if (filter === 'gba') return system === 'game boy advance';
  if (filter === 'sega') return category === 'sega';
  if (filter === 'atari') return category === 'atari';
  if (filter === 'other') return !['nintendo', 'sega', 'atari'].includes(category);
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
  description.textContent = `${getGameSystem(game)} · ${formatFileSize(game.size)}`;
  details.append(title, description);

  const actions = document.createElement('div');
  actions.className = 'game-card-actions';

  const playButton = document.createElement('button');
  playButton.type = 'button';
  playButton.className = 'text-button choose-game';
  playButton.textContent = 'Play';
  playButton.addEventListener('click', () => {
    // This must start directly from the tap so mobile browsers can grant
    // fullscreen/orientation permission before asynchronous file loading.
    if (isMobileDevice()) void enterPlayerFullscreen({ fromUserGesture: true });
    void playLibraryGame(game.id);
  });

  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.className = 'remove-game';
  removeButton.textContent = 'Remove';
  removeButton.addEventListener('click', async () => {
    const confirmed = window.confirm(`Remove "${game.name}" from your Retrosite library?`);
    if (!confirmed) return;

    try {
      await deleteGameRecord(game.id);
      await renderLibrary();
      message(`${game.name} was removed from this browser's library.`);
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

  let games = cachedGames.filter(game => {
    const searchableText = [game.name, game.fileName, getGameSystem(game)]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return searchableText.includes(query) && gameMatchesCategory(game, category);
  });

  games.sort((a, b) => {
    if (sortMode === 'za') return b.name.localeCompare(a.name);
    if (sortMode === 'newest') return (b.addedAt || 0) - (a.addedAt || 0);
    if (sortMode === 'oldest') return (a.addedAt || 0) - (b.addedAt || 0);
    return a.name.localeCompare(b.name);
  });

  el.library.replaceChildren();
  if (el.libraryCount) {
    el.libraryCount.textContent = query || category !== 'all'
      ? `${games.length} of ${cachedGames.length} games`
      : `${cachedGames.length} ${cachedGames.length === 1 ? 'game' : 'games'} stored`;
  }

  if (!games.length) {
    const empty = document.createElement('div');
    empty.className = 'library-empty';
    empty.textContent = cachedGames.length === 0
      ? 'Your library is empty. Select "Add games to library" to upload games.'
      : 'No games match your search or selected category.';
    el.library.appendChild(empty);
    return;
  }

  games.forEach(game => el.library.appendChild(createGameCard(game)));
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
  // Supported browsers can lock orientation after a direct user action.
  // iPhone Safari may reject this; the responsive layout remains the fallback.
  try {
    const orientation = screen.orientation;
    if (orientation && typeof orientation.lock === 'function') {
      const lockResult = orientation.lock('landscape');
      if (lockResult && typeof lockResult.catch === 'function') {
        lockResult.catch(() => {});
      }
    }
  } catch (_) {
    // Unsupported/blocked orientation locks are expected on some iOS versions.
  }
}

function setPlayerOverlay(active) {
  if (!el.player) return;
  el.player.classList.toggle('is-fullscreen', active);
  document.documentElement.classList.toggle('player-overlay-open', active);
  document.body.classList.toggle('player-overlay-open', active);
  updateFullscreenButton();
}

function updateFullscreenButton() {
  if (!el.fullscreen) return;
  const active = isPlayerFullscreen();
  el.fullscreen.textContent = active ? 'Exit full screen' : 'Full screen';
  el.fullscreen.setAttribute('aria-pressed', active ? 'true' : 'false');
  el.fullscreen.setAttribute('aria-label', active ? 'Exit full screen player' : 'Open full screen player');
}

async function enterPlayerFullscreen({ fromUserGesture = false, forceOverlay = false } = {}) {
  if (!el.player) return;
  if (isPlayerFullscreen()) return;

  if (fromUserGesture) requestLandscapeOrientation();

  // The standard Element Fullscreen API is not available for ordinary HTML
  // elements in iPhone Safari. Use the CSS full-viewport player there.
  const nativeFullscreenAvailable = !isIPhoneOrIPod() &&
    !forceOverlay &&
    Boolean(document.fullscreenEnabled) &&
    typeof el.player.requestFullscreen === 'function';

  if (nativeFullscreenAvailable) {
    try {
      const request = el.player.requestFullscreen({ navigationUI: 'hide' });
      // Keep the orientation request in the same tap event where possible,
      // then retry immediately after fullscreen has been granted.
      if (fromUserGesture) {
        requestLandscapeOrientation();
        Promise.resolve(request).then(requestLandscapeOrientation).catch(() => {});
      }
      await request;
      updateFullscreenButton();
      return;
    } catch (error) {
      console.warn('Native fullscreen failed; using the responsive player overlay.', error);
    }
  }

  setPlayerOverlay(true);
  if (fromUserGesture) requestLandscapeOrientation();
}

async function exitPlayerFullscreen() {
  const nativeElement = document.fullscreenElement || document.webkitFullscreenElement;
  if (nativeElement === el.player) {
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } catch (error) {
      console.warn('Could not leave native fullscreen:', error);
    }
  }

  setPlayerOverlay(false);
  try {
    if (screen.orientation && typeof screen.orientation.unlock === 'function') {
      screen.orientation.unlock();
    }
  } catch (_) {
    // No-op on browsers without orientation unlock support.
  }
}

async function togglePlayerFullscreen({ fromUserGesture = true } = {}) {
  if (isPlayerFullscreen()) await exitPlayerFullscreen();
  else await enterPlayerFullscreen({ fromUserGesture });
}

function setupFullscreen() {
  el.fullscreen?.addEventListener('click', () => {
    void togglePlayerFullscreen({ fromUserGesture: true });
  });

  document.addEventListener('fullscreenchange', updateFullscreenButton);
  document.addEventListener('webkitfullscreenchange', updateFullscreenButton);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isPlayerFullscreen()) void exitPlayerFullscreen();
  });
}

// -----------------------------------------------------------------------------
// Play a saved game
// -----------------------------------------------------------------------------
async function playLibraryGame(id) {
  try {
    const record = await getGameById(id);
    if (!record) throw new Error('This game is no longer in your library.');

    const file = makeNamedFile(
      record.blob,
      record.fileName,
      record.type || 'application/octet-stream'
    );

    await loadRom(file, record.name);
    el.player?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    console.error(error);
    status('Could not open game');
    message(error.message || 'Unable to open this game.', true);
  }
}

// -----------------------------------------------------------------------------
// Connect EmulatorJS
// -----------------------------------------------------------------------------
function connectEmulator(gameFile, displayName) {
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
    status('Emulator page loaded');
    try { frame.contentWindow?.focus(); } catch (_) { /* Safari may block iframe focus. */ }
  }, { once: true });

  el.stage?.replaceChildren(frame);
  frame.src = `${import.meta.env.BASE_URL}emulator.html?${params.toString()}`;
  if (el.placeholder) el.placeholder.hidden = true;
}

async function loadRom(file, displayName = getDisplayName(file?.name)) {
  if (!file) return;
  if (!SUPPORTED_FILE_EXTENSION.test(file.name || '')) {
    status('Unsupported file');
    message('Please choose a .gba ROM or a ZIP containing one GBA ROM.', true);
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
    message('The player will expand on mobile. Press Start Game inside the emulator when it is ready.');
  } catch (error) {
    console.error(error);
    if (currentSequence !== loadSequence) return;
    status('Game loading failed');
    message(error.message || 'Unable to load this game.', true);
  }
}

// -----------------------------------------------------------------------------
// Direct ROM picker and drag/drop
// -----------------------------------------------------------------------------
function setupRomPicker() {
  el.rom?.addEventListener('change', event => {
    const file = event.target.files?.[0];
    if (file) {
      if (isMobileDevice()) void enterPlayerFullscreen({ fromUserGesture: true });
      void loadRom(file);
    }
    // Safari needs the value cleared so the same file can be picked again.
    event.target.value = '';
  });

  el.screen?.addEventListener('dragover', event => {
    event.preventDefault();
    el.screen.classList.add('drag-over');
  });
  el.screen?.addEventListener('dragleave', () => el.screen.classList.remove('drag-over'));
  el.screen?.addEventListener('drop', event => {
    event.preventDefault();
    el.screen.classList.remove('drag-over');
    const file = event.dataTransfer?.files?.[0];
    if (file) void loadRom(file);
  });
}

// -----------------------------------------------------------------------------
// Player appearance settings
// -----------------------------------------------------------------------------
function readSavedSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return {
      backgroundColor: /^#[0-9a-f]{6}$/i.test(stored.backgroundColor || '')
        ? stored.backgroundColor
        : DEFAULTS.backgroundColor,
      screenWidth: Number.isFinite(Number(stored.screenWidth))
        ? clamp(Number(stored.screenWidth), 45, 100)
        : DEFAULTS.screenWidth
    };
  } catch (_) {
    return { ...DEFAULTS };
  }
}

function readSettings() {
  return {
    backgroundColor: el.backgroundColor?.value || DEFAULTS.backgroundColor,
    screenWidth: clamp(Number(el.screenWidth?.value ?? DEFAULTS.screenWidth), 45, 100)
  };
}

function applySettings(settings = DEFAULTS) {
  const safeSettings = {
    backgroundColor: /^#[0-9a-f]{6}$/i.test(settings.backgroundColor || '')
      ? settings.backgroundColor
      : DEFAULTS.backgroundColor,
    screenWidth: clamp(Number(settings.screenWidth ?? DEFAULTS.screenWidth), 45, 100)
  };

  document.documentElement.style.setProperty('--handheld-color', safeSettings.backgroundColor);
  document.documentElement.style.setProperty('--screen-width', `${safeSettings.screenWidth}%`);
  if (el.backgroundColor) el.backgroundColor.value = safeSettings.backgroundColor;
  if (el.screenWidth) el.screenWidth.value = String(safeSettings.screenWidth);
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(readSettings()));
  } catch (error) {
    console.warn('Could not save appearance settings:', error);
    message('The browser could not save appearance settings.', true);
  }
}

function setupSettings() {
  applySettings(readSavedSettings());
  [el.backgroundColor, el.screenWidth].filter(Boolean).forEach(control => {
    control.addEventListener('input', () => {
      applySettings(readSettings());
      saveSettings();
    });
  });

  el.reset?.addEventListener('click', () => {
    applySettings(DEFAULTS);
    saveSettings();
    message('Appearance settings restored.');
  });
}

// -----------------------------------------------------------------------------
// Emulator iframe messages
// -----------------------------------------------------------------------------
function setupEmulatorMessages() {
  window.addEventListener('message', event => {
    if (event.origin !== location.origin) return;
    if (event.source !== emulatorFrame?.contentWindow) return;

    const data = event.data;
    if (!data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'RETROSITE_EMULATOR_READY':
        status('Emulator ready');
        message('Press Start Game inside the emulator.');
        // On phones, open the full-viewport player automatically after the
        // emulator is ready. This is a CSS overlay on iPhone Safari and does
        // not depend on Safari's unavailable element-fullscreen API.
        if (isMobileDevice() && !isPlayerFullscreen()) {
          void enterPlayerFullscreen({ forceOverlay: true });
        }
        break;

      case 'RETROSITE_GAME_STARTED':
        status(`Playing: ${selectedGameName}`);
        message('');
        break;

      case 'RETROSITE_KEYBOARD_INPUT':
        // Keep keyboard diagnostics out of the visible status to avoid
        // replacing useful game status while keys are held.
        break;

      case 'RETROSITE_FULLSCREEN_REQUEST':
        void enterPlayerFullscreen({ fromUserGesture: true, forceOverlay: isIPhoneOrIPod() });
        break;

      case 'RETROSITE_FULLSCREEN_EXIT':
        void exitPlayerFullscreen();
        break;

      case 'RETROSITE_EMULATOR_ERROR':
        status('Emulator error');
        message(data.message || 'The emulator could not start.', true);
        break;

      default:
        break;
    }
  });
}

// -----------------------------------------------------------------------------
// Initialize
// -----------------------------------------------------------------------------
async function initialize() {
  setupSettings();
  setupRomPicker();
  setupLibraryUpload();
  setupLibraryControls();
  setupFullscreen();
  setupEmulatorMessages();

  status('Opening game library...');
  try {
    await openGameDatabase();
    await renderLibrary();
    status('Ready');
  } catch (error) {
    console.error('Library initialization failed:', error);
    status('Player ready · library storage unavailable');
    message('Safari could not open local game storage. Use a normal browsing tab (not Private Browsing) to save games, or use Select in the player to load a game without saving it.', true);
  }
}

window.addEventListener('beforeunload', () => {
  if (romObjectUrl) URL.revokeObjectURL(romObjectUrl);
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else {
  void initialize();
}
