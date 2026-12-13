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

// Current GitHub version supports GBA ROMs and ZIP files
// containing exactly one GBA ROM.
const GBA_SYSTEM = {
  system: 'Game Boy Advance',
  category: 'nintendo',
  categoryLabel: 'Nintendo',
  artworkRepository: 'Nintendo_-_Game_Boy_Advance'
};

let gameDatabase = null;
let emulatorFrame = null;
let romObjectUrl = null;
let selectedGameName = '';
let loadSequence = 0;
let cachedGames = [];

// ==========================================
// GENERAL HELPERS
// ==========================================

function status(text) {
  if (el.status) el.status.textContent = text;
}

function message(text = '') {
  if (!el.message) return;
  el.message.textContent = text;
  el.message.hidden = !text;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getDisplayName(filename) {
  const baseName = String(filename || '').split(/[\\/]/).pop();
  return baseName.replace(/\.[^.]+$/, '').trim() || 'Untitled Game';
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getGameSystem(game) {
  return game.system || GBA_SYSTEM.system;
}

// ==========================================
// INDEXEDDB STORAGE
// ==========================================

function openGameDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('This browser does not support game storage.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = event => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, {
          keyPath: 'id'
        });
      }
    };

    request.onsuccess = () => {
      gameDatabase = request.result;

      gameDatabase.onversionchange = () => {
        gameDatabase.close();
        gameDatabase = null;
      };

      resolve(gameDatabase);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Could not open the game library.')
      );
    };

    request.onblocked = () => {
      console.warn('Game library database upgrade is blocked.');
    };
  });
}

function saveGameRecord(record) {
  return new Promise((resolve, reject) => {
    const transaction = gameDatabase.transaction(
      STORE_NAME,
      'readwrite'
    );

    transaction.objectStore(STORE_NAME).put(record);

    transaction.oncomplete = () => resolve();

    transaction.onerror = () => {
      reject(
        transaction.error ||
        new Error('Could not save this game.')
      );
    };

    transaction.onabort = () => {
      reject(
        transaction.error ||
        new Error('Game storage operation was cancelled.')
      );
    };
  });
}

function getAllGames() {
  return new Promise((resolve, reject) => {
    const transaction = gameDatabase.transaction(
      STORE_NAME,
      'readonly'
    );

    const request = transaction
      .objectStore(STORE_NAME)
      .getAll();

    request.onsuccess = () => {
      resolve(request.result || []);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Could not read the game library.')
      );
    };
  });
}

function getGameById(id) {
  return new Promise((resolve, reject) => {
    const transaction = gameDatabase.transaction(
      STORE_NAME,
      'readonly'
    );

    const request = transaction
      .objectStore(STORE_NAME)
      .get(id);

    request.onsuccess = () => {
      resolve(request.result || null);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Could not find this game.')
      );
    };
  });
}

function deleteGameRecord(id) {
  return new Promise((resolve, reject) => {
    const transaction = gameDatabase.transaction(
      STORE_NAME,
      'readwrite'
    );

    transaction.objectStore(STORE_NAME).delete(id);

    transaction.oncomplete = () => resolve();

    transaction.onerror = () => {
      reject(
        transaction.error ||
        new Error('Could not remove this game.')
      );
    };
  });
}

// ==========================================
// GAME FILE VALIDATION
// ==========================================

async function validateGameFile(file) {
  const extension = file.name.split('.').pop().toLowerCase();

  if (extension === 'gba') return true;

  if (extension !== 'zip') {
    throw new Error(
      'Only GBA ROM and ZIP files are supported by this version.'
    );
  }

  const archive = await JSZip.loadAsync(file);

  const games = Object.values(archive.files).filter(entry => {
    return !entry.dir && /\.gba$/i.test(entry.name);
  });

  if (games.length === 0) {
    throw new Error('This ZIP does not contain a GBA game.');
  }

  if (games.length > 1) {
    throw new Error('This ZIP contains more than one GBA game.');
  }

  return true;
}

// ==========================================
// ADD GAMES TO STORAGE
// ==========================================

async function addGamesToLibrary(fileList) {
  const files = [...fileList];

  if (!files.length) return;

  const supportedFiles = files.filter(file =>
    /\.(gba|zip)$/i.test(file.name)
  );

  const invalidFiles = files.filter(file =>
    !/\.(gba|zip)$/i.test(file.name)
  );

  if (!supportedFiles.length) {
    message('No supported GBA or ZIP files were selected.');
    return;
  }

  let added = 0;
  const errors = [];

  for (let index = 0; index < supportedFiles.length; index++) {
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
        blob: file.slice(
          0,
          file.size,
          file.type || 'application/octet-stream'
        ),
        type: file.type || 'application/octet-stream',
        size: file.size,
        addedAt: Date.now()
      };

      await saveGameRecord(record);
      added++;
    } catch (error) {
      console.error(`Could not add ${file.name}:`, error);
      errors.push(`${file.name}: ${error.message}`);
    }
  }

  if (invalidFiles.length) {
    errors.push(
      `${invalidFiles.length} unsupported file(s) were skipped.`
    );
  }

  await renderLibrary();

  status(`${added} game(s) added`);

  if (errors.length) {
    message(
      `Added ${added} game(s). Problems: ${errors.join(' | ')}`
    );
  } else {
    message(
      `Successfully added ${added} game(s) to your library.`
    );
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
      message(
        error.message ||
        'Unable to save the selected games.'
      );
    }

    event.target.value = '';
  });
}

// ==========================================
// GAME COVER ART
// ==========================================

function sanitizeArtworkTitle(title) {
  return String(title || '').replace(/[&*\\/:<>?\\|"]/g, '_');
}

function getArtworkCandidates(game) {
  const repository =
    game.artworkRepository ||
    GBA_SYSTEM.artworkRepository;

  const title = sanitizeArtworkTitle(
    game.artworkTitle || game.name
  );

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
    candidateIndex++;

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

// ==========================================
// DISPLAY, SEARCH, FILTER AND SORT LIBRARY
// ==========================================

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

  const artwork = createGameArtwork(game);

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
    playLibraryGame(game.id);
  });

  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.className = 'remove-game';
  removeButton.textContent = 'Remove';

  removeButton.addEventListener('click', async () => {
    const confirmed = window.confirm(
      `Remove "${game.name}" from your Retrosite library?`
    );

    if (!confirmed) return;

    try {
      await deleteGameRecord(game.id);
      await renderLibrary();

      message(
        `${game.name} was removed from this browser's library.`
      );
    } catch (error) {
      console.error(error);
      message('Could not remove this game.');
    }
  });

  actions.append(playButton, removeButton);
  card.append(artwork, details, actions);

  return card;
}

function renderLibraryView() {
  if (!el.library) return;

  const query = (el.search?.value || '').trim().toLowerCase();
  const category = el.consoleFilter?.value || 'all';
  const sortMode = el.sortGames?.value || 'az';

  let games = cachedGames.filter(game => {
    const searchableText = [
      game.name,
      game.fileName,
      getGameSystem(game)
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    const matchesSearch = searchableText.includes(query);
    const matchesCategory = gameMatchesCategory(game, category);

    return matchesSearch && matchesCategory;
  });

  const collator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base'
  });

  games.sort((a, b) => {
    switch (sortMode) {
      case 'za':
        return collator.compare(b.name, a.name);

      case 'newest':
        return (b.addedAt || 0) - (a.addedAt || 0);

      case 'oldest':
        return (a.addedAt || 0) - (b.addedAt || 0);

      case 'az':
      default:
        return collator.compare(a.name, b.name);
    }
  });

  el.library.replaceChildren();

  if (el.libraryCount) {
    el.libraryCount.textContent =
      query || category !== 'all'
        ? `${games.length} of ${cachedGames.length} games`
        : `${cachedGames.length} ${
            cachedGames.length === 1 ? 'game' : 'games'
          } stored`;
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

// ==========================================
// PLAY GAME FROM LIBRARY
// ==========================================

async function playLibraryGame(id) {
  try {
    const record = await getGameById(id);

    if (!record) {
      throw new Error('This game is no longer in your library.');
    }

    const file = new File(
      [record.blob],
      record.fileName,
      {
        type: record.type || 'application/octet-stream'
      }
    );

    await loadRom(file, record.name);

    el.player?.scrollIntoView({
      behavior: 'smooth',
      block: 'start'
    });
  } catch (error) {
    console.error(error);
    status('Could not open game');
    message(error.message || 'Unable to open this game.');
  }
}

// ==========================================
// EMULATOR ROM EXTRACTION
// ==========================================

async function extractGame(file) {
  const extension = file.name.split('.').pop().toLowerCase();

  if (extension === 'gba') return file;

  if (extension !== 'zip') {
    throw new Error('Choose a GBA ROM or ZIP archive.');
  }

  message('Opening ZIP archive...');

  const archive = await JSZip.loadAsync(file);

  const games = Object.values(archive.files).filter(entry => {
    return !entry.dir && /\.gba$/i.test(entry.name);
  });

  if (games.length === 0) {
    throw new Error('No GBA game was found inside this ZIP.');
  }

  if (games.length > 1) {
    throw new Error('This ZIP contains multiple GBA games.');
  }

  message('Extracting game...');

  const gameData = await games[0].async('uint8array');
  const gameName = games[0].name.split('/').pop();

  return new File(
    [gameData],
    gameName,
    { type: 'application/octet-stream' }
  );
}

// ==========================================
// CONNECT EMULATORJS
// ==========================================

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
  frame.allow = 'autoplay; fullscreen; gamepad';
  frame.setAttribute('allowfullscreen', '');
  frame.tabIndex = 0;

  const params = new URLSearchParams();
  params.set('game', romObjectUrl);
  params.set('name', displayName);

  emulatorFrame = frame;

  frame.addEventListener('load', () => {
    status('Emulator page loaded');
    frame.contentWindow?.focus();
  });

  el.stage.replaceChildren(frame);

  frame.src =
    `${import.meta.env.BASE_URL}emulator.html?${params.toString()}`;

  if (el.placeholder) {
    el.placeholder.hidden = true;
  }
}

async function loadRom(file, displayName = getDisplayName(file.name)) {
  if (!file) return;

  if (!/\.(gba|zip)$/i.test(file.name)) {
    status('Unsupported file');
    message('Please choose a GBA or ZIP file.');
    return;
  }

  const currentSequence = ++loadSequence;

  selectedGameName = displayName;
  status('Preparing game...');
  message('Checking game file...');

  try {
    await validateGameFile(file);

    const gameFile = await extractGame(file);

    if (currentSequence !== loadSequence) return;

    connectEmulator(gameFile, displayName);

    status('Loading emulator...');
    message('Use the emulator Start Game button to begin playing.');
  } catch (error) {
    console.error(error);

    if (currentSequence !== loadSequence) return;

    status('Game loading failed');
    message(error.message || 'Unable to load this game.');
  }
}

// ==========================================
// DIRECT GAME FILE PICKER
// ==========================================

function setupRomPicker() {
  el.rom?.addEventListener('change', event => {
    const file = event.target.files?.[0];

    if (file) loadRom(file);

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

    if (file) loadRom(file);
  });
}

// ==========================================
// PLAYER APPEARANCE SETTINGS
// ==========================================

function readSavedSettings() {
  try {
    const stored = JSON.parse(
      localStorage.getItem(SETTINGS_KEY) || '{}'
    );

    return {
      backgroundColor:
        /^#[0-9a-f]{6}$/i.test(stored.backgroundColor || '')
          ? stored.backgroundColor
          : DEFAULTS.backgroundColor,

      screenWidth: Number.isFinite(Number(stored.screenWidth))
        ? clamp(Number(stored.screenWidth), 45, 100)
        : DEFAULTS.screenWidth
    };
  } catch {
    return { ...DEFAULTS };
  }
}

function readSettings() {
  return {
    backgroundColor:
      el.backgroundColor?.value || DEFAULTS.backgroundColor,

    screenWidth: clamp(
      Number(el.screenWidth?.value ?? DEFAULTS.screenWidth),
      45,
      100
    )
  };
}
function applySettings(settings = DEFAULTS) {
  const safeSettings = {
    backgroundColor:
      /^#[0-9a-f]{6}$/i.test(settings.backgroundColor || '')
        ? settings.backgroundColor
        : DEFAULTS.backgroundColor,

    screenWidth: clamp(
      Number(settings.screenWidth ?? DEFAULTS.screenWidth),
      45,
      100
    )
  };

  document.documentElement.style.setProperty(
    '--handheld-color',
    safeSettings.backgroundColor
  );

  document.documentElement.style.setProperty(
    '--screen-width',
    `${safeSettings.screenWidth}%`
  );

  if (el.backgroundColor) {
    el.backgroundColor.value = safeSettings.backgroundColor;
  }

  if (el.screenWidth) {
    el.screenWidth.value = safeSettings.screenWidth;
  }
}
function saveSettings() {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify(readSettings())
    );
  } catch (error) {
    console.warn('Could not save appearance settings:', error);
  }
}

function setupSettings() {
  applySettings(readSavedSettings());

  [el.backgroundColor, el.screenWidth]
    .filter(Boolean)
    .forEach(control => {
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

// ==========================================
// FULLSCREEN
// ==========================================

function setupFullscreen() {
  el.fullscreen?.addEventListener('click', async () => {
    const target = el.player || el.handheld;

    try {
      if (!document.fullscreenElement) {
        await target?.requestFullscreen?.();
      } else {
        await document.exitFullscreen?.();
      }
    } catch (error) {
      console.error(error);
      message('Fullscreen is unavailable in this browser.');
    }
  });
}

// ==========================================
// EMULATOR COMMUNICATION
// ==========================================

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
        break;

      case 'RETROSITE_GAME_STARTED':
        status(`Playing: ${selectedGameName}`);
        message('');
        break;

      case 'RETROSITE_KEYBOARD_INPUT':
        status(`Keyboard received: ${data.key}`);
        break;

      case 'RETROSITE_EMULATOR_ERROR':
        status('Emulator error');
        message(data.message || 'The emulator could not start.');
        break;
    }
  });
}

// ==========================================
// INITIALIZE
// ==========================================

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
    status('Storage unavailable');

    message(
      'Could not open browser storage. Try using Chrome in normal browsing mode.'
    );
  }
}

window.addEventListener('beforeunload', () => {
  if (romObjectUrl) {
    URL.revokeObjectURL(romObjectUrl);
  }
});

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    initialize,
    { once: true }
  );
} else {
  initialize();
}
