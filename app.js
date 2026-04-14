// Apple Remote – Web Bluetooth HID Listener
// Connects to Apple Siri Remote via BLE HID over GATT

const HID_SERVICE = 0x1812;
const HID_REPORT_CHAR = 0x2A4D;
const HID_REPORT_MAP_CHAR = 0x2A4B;
const BATTERY_SERVICE = 0x180F;
const BATTERY_LEVEL_CHAR = 0x2A19;
const DEVICE_INFO_SERVICE = 0x180A;

const UI = {
  connectBtn: () => document.getElementById('connect-btn'),
  disconnectBtn: () => document.getElementById('disconnect-btn'),
  status: () => document.getElementById('status'),
  statusText: () => document.getElementById('status-text'),
  deviceInfo: () => document.getElementById('device-info'),
  deviceName: () => document.getElementById('device-name'),
  batteryLevel: () => document.getElementById('battery-level'),
  remoteDisplay: () => document.getElementById('remote-display'),
  touchSurface: () => document.getElementById('touch-surface'),
  touchIndicator: () => document.getElementById('touch-indicator'),
  actionText: () => document.getElementById('action-text'),
  eventLog: () => document.getElementById('event-log'),
  clearLog: () => document.getElementById('clear-log'),
};

let btDevice = null;
let btServer = null;
let activeHighlights = new Set();

// ── Logging ──────────────────────────────────────────────

function log(message, type = 'info') {
  const logEl = UI.eventLog();
  const entry = document.createElement('div');
  entry.className = `log-entry ${type}`;

  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = new Date().toLocaleTimeString();

  const msg = document.createElement('span');
  msg.textContent = message;

  entry.appendChild(ts);
  entry.appendChild(msg);
  logEl.appendChild(entry);
  logEl.scrollTop = logEl.scrollHeight;
}

// ── UI Helpers ───────────────────────────────────────────

function setStatus(state, text) {
  const el = UI.status();
  el.className = `status ${state}`;
  UI.statusText().textContent = text;
}

function showAction(text) {
  UI.actionText().textContent = text;
  UI.actionText().style.animation = 'none';
  void UI.actionText().offsetWidth; // trigger reflow
  UI.actionText().style.animation = '';
}

function highlightButton(id, duration = 300) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('active');
  activeHighlights.add(id);
  setTimeout(() => {
    el.classList.remove('active');
    activeHighlights.delete(id);
  }, duration);
}

function highlightDirection(direction, duration = 300) {
  // Highlight the label inside the touch surface
  const label = document.querySelector(`.touch-labels .label.${direction}`);
  const surface = UI.touchSurface();
  if (label) {
    label.classList.add('active');
    setTimeout(() => label.classList.remove('active'), duration);
  }
  if (surface) {
    surface.classList.add('active');
    setTimeout(() => surface.classList.remove('active'), duration);
  }
}

function showTouchPosition(x, y) {
  const indicator = UI.touchIndicator();
  const surface = UI.touchSurface();
  if (!indicator || !surface) return;

  // Map x,y (0-1 range) to position within circle
  const radius = 70; // pixels from center
  const cx = (x - 0.5) * 2 * radius;
  const cy = (y - 0.5) * 2 * radius;

  indicator.style.left = `calc(50% + ${cx}px)`;
  indicator.style.top = `calc(50% + ${cy}px)`;
  indicator.classList.add('visible');
  surface.classList.add('active');

  clearTimeout(indicator._hideTimer);
  indicator._hideTimer = setTimeout(() => {
    indicator.classList.remove('visible');
    surface.classList.remove('active');
  }, 500);
}

// ── BLE Connection ───────────────────────────────────────

async function connect() {
  if (!navigator.bluetooth) {
    log('Web Bluetooth not supported in this browser.', 'error');
    return;
  }

  try {
    setStatus('connecting', 'Scanning…');
    log('Requesting Bluetooth device…');

    btDevice = await navigator.bluetooth.requestDevice({
      // Accept any device – user picks from browser dialog.
      // We request HID + Battery as optional services.
      filters: [
        { services: [HID_SERVICE] },
        { namePrefix: 'Apple' },
        { namePrefix: 'Siri' },
      ],
      optionalServices: [HID_SERVICE, BATTERY_SERVICE, DEVICE_INFO_SERVICE],
    });

    if (!btDevice) {
      setStatus('disconnected', 'Disconnected');
      return;
    }

    log(`Selected: ${btDevice.name || 'Unknown device'}`);
    btDevice.addEventListener('gattserverdisconnected', onDisconnected);

    setStatus('connecting', 'Connecting…');
    btServer = await btDevice.gatt.connect();
    log('GATT connected');

    setStatus('connected', 'Connected');
    UI.deviceName().textContent = btDevice.name || 'Unknown';
    UI.deviceInfo().classList.remove('hidden');
    UI.connectBtn().classList.add('hidden');
    UI.disconnectBtn().classList.remove('hidden');
    UI.remoteDisplay().classList.remove('hidden');

    // Try to read battery
    await readBattery();

    // Subscribe to HID reports
    await subscribeHID();

  } catch (err) {
    const msg = err.message || String(err);
    log(`Connection failed: ${msg}`, 'error');

    if (msg.includes('blocklist')) {
      log('HID service is blocklisted by Chrome. See Setup instructions below.', 'error');
    }

    setStatus('disconnected', 'Disconnected');
    cleanup();
  }
}

function disconnect() {
  if (btDevice && btDevice.gatt.connected) {
    btDevice.gatt.disconnect();
  }
  cleanup();
}

function onDisconnected() {
  log('Device disconnected', 'error');
  setStatus('disconnected', 'Disconnected');
  cleanup();
}

function cleanup() {
  btServer = null;
  UI.connectBtn().classList.remove('hidden');
  UI.disconnectBtn().classList.add('hidden');
  UI.deviceInfo().classList.add('hidden');
}

// ── Battery ──────────────────────────────────────────────

async function readBattery() {
  try {
    const service = await btServer.getPrimaryService(BATTERY_SERVICE);
    const char = await service.getCharacteristic(BATTERY_LEVEL_CHAR);
    const value = await char.readValue();
    const level = value.getUint8(0);
    UI.batteryLevel().textContent = `🔋 ${level}%`;
    log(`Battery: ${level}%`);

    // Subscribe to battery updates
    await char.startNotifications();
    char.addEventListener('characteristicvaluechanged', (e) => {
      const lvl = e.target.value.getUint8(0);
      UI.batteryLevel().textContent = `🔋 ${lvl}%`;
    });
  } catch (err) {
    log(`Battery read skipped: ${err.message}`, 'raw');
  }
}

// ── HID Reports ──────────────────────────────────────────

async function subscribeHID() {
  try {
    const service = await btServer.getPrimaryService(HID_SERVICE);
    log('HID service found');

    // Try to read the Report Map to understand the report format
    try {
      const reportMap = await service.getCharacteristic(HID_REPORT_MAP_CHAR);
      const mapValue = await reportMap.readValue();
      log(`Report Map: ${mapValue.byteLength} bytes`, 'raw');
      parseReportMap(mapValue);
    } catch (e) {
      log(`Report map not readable: ${e.message}`, 'raw');
    }

    // Get all Report characteristics – there can be multiple
    const chars = await service.getCharacteristics(HID_REPORT_CHAR);
    log(`Found ${chars.length} HID report characteristic(s)`);

    for (let i = 0; i < chars.length; i++) {
      const char = chars[i];
      try {
        await char.startNotifications();
        char.addEventListener('characteristicvaluechanged', onHIDReport);
        log(`Subscribed to report characteristic #${i + 1}`, 'info');
      } catch (e) {
        log(`Report #${i + 1}: ${e.message}`, 'raw');
      }
    }

    log('Listening for button presses…');
  } catch (err) {
    const msg = err.message || String(err);
    log(`HID subscribe failed: ${msg}`, 'error');
    if (msg.includes('blocklist') || msg.includes('Blocklisted')) {
      log('⚠ The HID service (0x1812) is blocklisted. Launch Chrome with --disable-web-bluetooth-blocklist', 'error');
    }
  }
}

function parseReportMap(dataView) {
  // HID Report Map is a binary descriptor. Log summary for debugging.
  const bytes = [];
  for (let i = 0; i < dataView.byteLength; i++) {
    bytes.push(dataView.getUint8(i).toString(16).padStart(2, '0'));
  }
  log(`Report Map hex: ${bytes.join(' ')}`, 'raw');
}

// ── Report Parsing ───────────────────────────────────────
//
// Apple Siri Remote HID reports vary by model. We handle the
// common report layouts: consumer control, keyboard/buttons, and
// touchpad reports.
//
// Consumer Control report (Report ID varies):
//   Byte 0: buttons bitfield
//   Common values = play/pause, menu, home, vol+, vol-
//
// Pointer / Touch report:
//   Byte 0: button state
//   Byte 1-2: X (little-endian)
//   Byte 3-4: Y (little-endian)
//
// We use heuristics to detect which report type we're seeing.

// Track previous report bytes to detect changes
let prevReportBytes = null;

function onHIDReport(event) {
  const data = event.target.value;
  const bytes = [];
  for (let i = 0; i < data.byteLength; i++) {
    bytes.push(data.getUint8(i));
  }

  const hex = bytes.map(b => b.toString(16).padStart(2, '0')).join(' ');
  log(`HID: [${hex}]`, 'raw');

  // Skip identical consecutive reports (e.g. touch hold)
  const key = hex;
  if (key === prevReportBytes) return;
  prevReportBytes = key;

  // Attempt to decode based on report length and content
  decodeReport(bytes);
}

function decodeReport(bytes) {
  if (bytes.length === 0) return;

  const len = bytes.length;

  // ── 1-byte report: simple button bitfield ──
  if (len === 1) {
    decodeButtonByte(bytes[0]);
    return;
  }

  // ── 2-byte Consumer Control (e.g., usage page 0x0C) ──
  if (len === 2) {
    const val = bytes[0] | (bytes[1] << 8);
    decodeConsumerControl(val);
    return;
  }

  // ── Multi-byte: try various decodings ──

  // Check if it looks like a button/key report (low byte counts, mostly zeros)
  const nonZero = bytes.filter(b => b !== 0).length;

  // Touch/pointer report: typically 4-6 bytes with X/Y data
  if (len >= 4 && len <= 8) {
    // First byte often contains button state
    const btnState = bytes[0];
    const x = bytes.length >= 3 ? (bytes[1] | (bytes[2] << 8)) : 0;
    const y = bytes.length >= 5 ? (bytes[3] | (bytes[4] << 8)) : 0;

    // If x or y look like touch coordinates (non-trivial values)
    if (x > 0 || y > 0) {
      decodeTouchReport(btnState, x, y, bytes);
      return;
    }

    // Otherwise treat first bytes as button bitfield
    if (nonZero <= 2) {
      decodeButtonByte(bytes[0]);
      if (bytes[1]) decodeButtonByte(bytes[1]);
      return;
    }
  }

  // ── Fallback: look for known Apple Remote HID usage values ──
  // Report byte 0 is often the report ID or first data byte
  decodeGeneric(bytes);
}

// Consumer Control usages (HID Usage Table 0x0C)
const CONSUMER_CONTROLS = {
  0x0030: { name: 'Power',      btn: null },
  0x0040: { name: 'Menu',       btn: 'btn-menu' },
  0x0041: { name: 'Menu Pick',  btn: 'btn-menu' },
  0x0046: { name: 'Menu Escape', btn: 'btn-menu' },
  0x00CD: { name: 'Play/Pause', btn: 'btn-playpause' },
  0x00B5: { name: 'Next Track', btn: 'btn-playpause' },
  0x00B6: { name: 'Prev Track', btn: 'btn-playpause' },
  0x00E9: { name: 'Volume Up',  btn: 'btn-volup' },
  0x00EA: { name: 'Volume Down', btn: 'btn-voldown' },
  0x00E2: { name: 'Mute',       btn: 'btn-voldown' },
  0x0221: { name: 'Search',     btn: 'btn-siri' },
  0x0223: { name: 'Home',       btn: 'btn-home' },
  0x0224: { name: 'Back',       btn: 'btn-menu' },
};

function decodeConsumerControl(val) {
  if (val === 0) return; // release event

  const cc = CONSUMER_CONTROLS[val];
  if (cc) {
    showAction(cc.name);
    log(`Button: ${cc.name} (0x${val.toString(16)})`, 'button');
    if (cc.btn) highlightButton(cc.btn);
  } else {
    showAction(`CC: 0x${val.toString(16)}`);
    log(`Consumer Control: 0x${val.toString(16)}`, 'button');
  }
}

// Button bitfield decoding (common for Apple HID keyboard reports)
const BUTTON_MAP = {
  0x01: { name: 'Select',     btn: null, dir: 'center' },
  0x02: { name: 'Menu',       btn: 'btn-menu' },
  0x04: { name: 'Play/Pause', btn: 'btn-playpause' },
  0x08: { name: 'Up',         btn: null, dir: 'up' },
  0x10: { name: 'Down',       btn: null, dir: 'down' },
  0x20: { name: 'Left',       btn: null, dir: 'left' },
  0x40: { name: 'Right',      btn: null, dir: 'right' },
  0x80: { name: 'Siri',       btn: 'btn-siri' },
};

function decodeButtonByte(byte) {
  if (byte === 0) return; // all released

  for (const [mask, info] of Object.entries(BUTTON_MAP)) {
    if (byte & parseInt(mask)) {
      showAction(info.name);
      log(`Button: ${info.name}`, 'button');
      if (info.btn) highlightButton(info.btn);
      if (info.dir) highlightDirection(info.dir);
    }
  }
}

function decodeTouchReport(btnState, x, y, bytes) {
  // Normalize to 0-1 range. Apple touch surface typically 0-4095 or 0-32767
  const maxVal = Math.max(x, y) > 4096 ? 32767 : 4095;
  const nx = x / maxVal;
  const ny = y / maxVal;

  showTouchPosition(nx, ny);

  // Determine direction from center
  const dx = nx - 0.5;
  const dy = ny - 0.5;
  const dist = Math.sqrt(dx * dx + dy * dy);

  if (dist > 0.25) {
    const angle = Math.atan2(dy, dx) * (180 / Math.PI);
    let dir = '';
    if (angle > -45 && angle <= 45) dir = 'right';
    else if (angle > 45 && angle <= 135) dir = 'down';
    else if (angle > -135 && angle <= -45) dir = 'up';
    else dir = 'left';

    highlightDirection(dir, 200);
    log(`Touch: ${dir} (${x}, ${y})`, 'button');
    showAction(`Swipe ${dir.charAt(0).toUpperCase() + dir.slice(1)}`);
  } else if (btnState & 0x01) {
    highlightDirection('center', 200);
    log(`Touch: center press (${x}, ${y})`, 'button');
    showAction('Select');
  }

  // Button state in touch report
  if (btnState & 0x02) {
    log('Touch + Menu', 'button');
    highlightButton('btn-menu');
  }
}

function decodeGeneric(bytes) {
  // Look for any non-zero byte patterns that match known buttons
  const firstNonZero = bytes.find(b => b !== 0);
  if (firstNonZero === undefined) return;

  // Try to match against known patterns
  const buttonInfo = BUTTON_MAP[firstNonZero];
  if (buttonInfo) {
    showAction(buttonInfo.name);
    log(`Button: ${buttonInfo.name} (generic decode)`, 'button');
    if (buttonInfo.btn) highlightButton(buttonInfo.btn);
    if (buttonInfo.dir) highlightDirection(buttonInfo.dir);
    return;
  }

  // Try consumer control (2-byte LE from any position)
  for (let i = 0; i < bytes.length - 1; i++) {
    const val = bytes[i] | (bytes[i + 1] << 8);
    if (CONSUMER_CONTROLS[val]) {
      decodeConsumerControl(val);
      return;
    }
  }

  // Unknown report – just show it
  showAction(`0x${firstNonZero.toString(16)}`);
  log(`Unknown report byte: 0x${firstNonZero.toString(16)}`, 'raw');
}

// ── Event Listeners ──────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  UI.connectBtn().addEventListener('click', connect);
  UI.disconnectBtn().addEventListener('click', disconnect);
  UI.clearLog().addEventListener('click', () => {
    UI.eventLog().innerHTML = '';
    log('Log cleared');
  });

  // Check Web Bluetooth support
  if (!navigator.bluetooth) {
    log('Web Bluetooth is not available. Use Chrome/Edge on HTTPS or localhost.', 'error');
    UI.connectBtn().disabled = true;
    UI.connectBtn().textContent = 'Bluetooth Not Available';
  }
});
