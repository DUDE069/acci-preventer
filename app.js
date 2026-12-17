/**
 * Editable HUD Configuration
 */
const CONFIG = {
  title: "Life-Saving Smart Glass",
  subtitle: "Drowsiness Cutoff HUD",
  baudRate: 9600,
  signalTimeoutMs: 1500,
  beepCooldownMs: 900,
};

// DOM Elements
const el = {
  appTitle: document.getElementById("app-title"),
  modeSubtitle: document.getElementById("mode-subtitle"),
  serialNotice: document.getElementById("serial-notice"),
  serialNoticeText: document.getElementById("serial-notice-text"),

  btnConnect: document.getElementById("btn-connect"),
  btnMute: document.getElementById("btn-mute"),
  btnInvert: document.getElementById("btn-invert"),
  btnTest: document.getElementById("btn-test"),
  btnResetCount: document.getElementById("btn-reset-count"),

  statusBanner: document.getElementById("status-banner"),
  statusTag: document.getElementById("status-tag"),
  statusHeadline: document.getElementById("status-headline"),

  cutoffCounterText: document.getElementById("cutoff-counter-text"),
  lastCutoffText: document.getElementById("last-cutoff-text"),
  lastPacketText: document.getElementById("last-packet-text"),

  carBadge: document.getElementById("car-badge"),
  carOverlayBadge: document.getElementById("car-overlay-badge"),
  carOverlayText: document.getElementById("car-overlay-text"),

  pillUsb: document.getElementById("pill-usb"),
  valUsb: document.getElementById("val-usb"),
  pillSignal: document.getElementById("pill-signal"),
  valSignal: document.getElementById("val-signal"),
  pillIr: document.getElementById("pill-ir"),
  valIr: document.getElementById("val-ir"),
  pillPower: document.getElementById("pill-power"),
  valPower: document.getElementById("val-power"),
  pillBuzzer: document.getElementById("pill-buzzer"),
  valBuzzer: document.getElementById("val-buzzer"),
};

// Runtime State
let serialPort = null;
let serialReader = null;
let readableStreamClosed = null;
let keepReading = false;
let isConnected = false;

let isMuted = true; // Muted by default to obey browser autoplay rules
let isInverted = false;
let isTestActive = false;
let testTimer = null;
let testPhaseClosed = false;

let lastPacketAt = 0;
let lastBeepAt = 0;
let audioCtx = null;

let cutoffCount = 0;
let lastCutoffTimeStr = "--";
let prevCarPower = null;

function initConfig() {
  el.appTitle.textContent = CONFIG.title;
  el.modeSubtitle.textContent = CONFIG.subtitle;
  document.title = `${CONFIG.title} — ${CONFIG.subtitle}`;

  if (!("serial" in navigator)) {
    el.btnConnect.textContent = "Web Serial Unsupported";
    el.btnConnect.disabled = true;
    showNotice(
      "Web Serial API is not supported in this browser. Open this HUD via http://localhost in Chrome or Edge."
    );
  }
}

function showNotice(msg) {
  el.serialNoticeText.textContent = msg;
  el.serialNotice.classList.remove("hidden");
}

function hideNotice() {
  el.serialNotice.classList.add("hidden");
}

function setPill(pillEl, valEl, text, tone = "") {
  valEl.textContent = text;
  pillEl.className = "health-pill" + (tone ? ` ${tone}` : "");
}

function formatTime(date) {
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function playWarningBeep() {
  if (isMuted) return;
  const now = Date.now();
  if (now - lastBeepAt < CONFIG.beepCooldownMs) return;
  lastBeepAt = now;

  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }

    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc.type = "square";
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.setValueAtTime(660, t + 0.1);

    gain.gain.setValueAtTime(0.001, t);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.24);

    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.25);
  } catch {
    // Ignore audio errors if blocked by browser policy
  }
}

function setWaitingState() {
  document.body.className = "state-waiting";
  el.statusBanner.className = "status-banner waiting";
  el.statusTag.textContent = "STANDBY";
  el.statusHeadline.textContent = "Connect hardware to start live monitoring";

  el.carBadge.className = "car-badge waiting";
  el.carBadge.textContent = "WAITING";
  el.carOverlayBadge.classList.add("hidden");

  setPill(el.pillUsb, el.valUsb, isConnected ? "USB CONNECTED" : "DISCONNECTED", isConnected ? "ok" : "");
  setPill(el.pillSignal, el.valSignal, "WAITING", "");
  setPill(el.pillIr, el.valIr, "--", "");
  setPill(el.pillPower, el.valPower, "--", "");
  setPill(el.pillBuzzer, el.valBuzzer, "STANDBY", "");
  prevCarPower = null;
}

function applyTelemetry(rawPacket) {
  if (!rawPacket || typeof rawPacket !== "object") return;

  const rawEyes = String(rawPacket.eyes || "").toUpperCase();
  const carPower = String(rawPacket.car_power || "").toUpperCase();
  const buzzerActive = Boolean(rawPacket.buzzer);

  if (rawEyes !== "OPEN" && rawEyes !== "CLOSED") return;
  if (carPower !== "ON" && carPower !== "OFF") return;

  const now = Date.now();
  lastPacketAt = now;
  el.lastPacketText.textContent = `Last packet: ${formatTime(new Date(now))}`;

  // Apply UI-only Invert Sensor toggle
  const displayEyes = isInverted
    ? rawEyes === "OPEN"
      ? "CLOSED"
      : "OPEN"
    : rawEyes;

  const isAlert = displayEyes === "CLOSED" || carPower === "OFF";

  // Count transition into cutoff state
  if (carPower === "OFF" && prevCarPower !== "OFF") {
    cutoffCount += 1;
    lastCutoffTimeStr = formatTime(new Date(now));
    el.cutoffCounterText.textContent = `Cutoffs: ${cutoffCount}`;
    el.lastCutoffText.textContent = `Last cutoff: ${lastCutoffTimeStr}`;
  }
  prevCarPower = carPower;

  // Update Primary Status Banner & Body State
  if (isAlert) {
    document.body.className = "state-alert";
    el.statusBanner.className = "status-banner alert";
    el.statusTag.textContent = "DROWSINESS CUTOFF";
    el.statusHeadline.textContent = "EYES CLOSED — CAR POWER OFF";

    el.carBadge.className = "car-badge alert";
    el.carBadge.textContent = "POWER OFF";
    el.carOverlayText.textContent = buzzerActive ? "STOPPED • BUZZER ACTIVE" : "STOPPED";
    el.carOverlayBadge.classList.remove("hidden");

    playWarningBeep();
  } else {
    document.body.className = "state-safe";
    el.statusBanner.className = "status-banner safe";
    el.statusTag.textContent = "ACTIVE MONITORING";
    el.statusHeadline.textContent = "EYES OPEN — DRIVE POWER ON";

    el.carBadge.className = "car-badge safe";
    el.carBadge.textContent = "DRIVE ON";
    el.carOverlayBadge.classList.add("hidden");
  }

  // Update 5 Hardware Health Pills
  setPill(
    el.pillUsb,
    el.valUsb,
    isConnected ? "USB CONNECTED" : isTestActive ? "TEST MODE" : "DISCONNECTED",
    isConnected ? "ok" : isTestActive ? "warn" : ""
  );
  setPill(el.pillSignal, el.valSignal, "OK", "ok");
  setPill(el.pillIr, el.valIr, displayEyes, displayEyes === "OPEN" ? "ok" : "danger");
  setPill(el.pillPower, el.valPower, carPower, carPower === "ON" ? "ok" : "danger");
  setPill(
    el.pillBuzzer,
    el.valBuzzer,
    buzzerActive ? "ACTIVATED" : "STANDBY",
    buzzerActive ? "danger" : "ok"
  );
}

function handleSerialLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return;
  try {
    const parsed = JSON.parse(trimmed);
    applyTelemetry(parsed);
  } catch {
    // Ignore malformed or partial startup JSON lines
  }
}

async function connectSerial() {
  if (!("serial" in navigator)) return;

  try {
    hideNotice();
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: CONFIG.baudRate });

    isConnected = true;
    keepReading = true;
    lastPacketAt = Date.now();

    el.btnConnect.textContent = "Disconnect";
    el.btnConnect.classList.add("connected");
    setPill(el.pillUsb, el.valUsb, "USB CONNECTED", "ok");
    setPill(el.pillSignal, el.valSignal, "WAITING", "warn");

    if (isTestActive) toggleTestSignal(false);

    const textDecoder = new TextDecoderStream();
    readableStreamClosed = serialPort.readable.pipeTo(textDecoder.writable);
    serialReader = textDecoder.readable.getReader();

    let buffer = "";
    while (keepReading) {
      const { value, done } = await serialReader.read();
      if (done) break;
      if (value) {
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          handleSerialLine(line);
        }
      }
    }
  } catch (err) {
    if (err && err.name !== "NotFoundError") {
      showNotice(`Serial error: ${err.message || err}`);
    }
    await disconnectSerial();
  }
}

async function disconnectSerial() {
  keepReading = false;

  try {
    if (serialReader) {
      await serialReader.cancel();
      serialReader = null;
    }
  } catch {
    // Ignore cancel errors
  }

  try {
    if (readableStreamClosed) {
      await readableStreamClosed.catch(() => {});
      readableStreamClosed = null;
    }
  } catch {
    // Ignore pipe close errors
  }

  try {
    if (serialPort) {
      await serialPort.close();
      serialPort = null;
    }
  } catch {
    // Ignore port close errors
  }

  isConnected = false;
  el.btnConnect.textContent = "Connect Arduino (USB)";
  el.btnConnect.classList.remove("connected");

  if (!isTestActive) {
    setWaitingState();
  }
}

function toggleTestSignal(forceState) {
  const next = typeof forceState === "boolean" ? forceState : !isTestActive;
  isTestActive = next;

  el.btnTest.textContent = `TEST SIGNAL: ${isTestActive ? "ON" : "OFF"}`;
  el.btnTest.setAttribute("aria-pressed", String(isTestActive));
  el.btnTest.classList.toggle("active-toggle", isTestActive);

  if (testTimer) {
    clearInterval(testTimer);
    testTimer = null;
  }

  if (isTestActive) {
    testPhaseClosed = false;
    const emit = () => {
      testPhaseClosed = !testPhaseClosed;
      applyTelemetry({
        eyes: testPhaseClosed ? "CLOSED" : "OPEN",
        car_power: testPhaseClosed ? "OFF" : "ON",
        buzzer: testPhaseClosed,
      });
    };
    emit();
    testTimer = setInterval(emit, 2200);
  } else if (!isConnected) {
    setWaitingState();
  }
}

// Heartbeat Watchdog (1,500 ms)
setInterval(() => {
  if (!isConnected || isTestActive) return;
  if (lastPacketAt > 0 && Date.now() - lastPacketAt > CONFIG.signalTimeoutMs) {
    setPill(el.pillSignal, el.valSignal, "NO SIGNAL", "danger");
  }
}, 400);

// Event Listeners
el.btnConnect.addEventListener("click", () => {
  if (isConnected) {
    disconnectSerial();
  } else {
    connectSerial();
  }
});

el.btnMute.addEventListener("click", () => {
  isMuted = !isMuted;
  el.btnMute.textContent = isMuted ? "AUDIO: MUTED" : "AUDIO: ON";
  el.btnMute.setAttribute("aria-pressed", String(isMuted));
  el.btnMute.classList.toggle("unmuted", !isMuted);

  if (!isMuted) {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }
  }
});

el.btnInvert.addEventListener("click", () => {
  isInverted = !isInverted;
  el.btnInvert.textContent = `INVERT: ${isInverted ? "ON" : "OFF"}`;
  el.btnInvert.setAttribute("aria-pressed", String(isInverted));
  el.btnInvert.classList.toggle("active-toggle", isInverted);
});

el.btnTest.addEventListener("click", () => {
  toggleTestSignal();
});

el.btnResetCount.addEventListener("click", () => {
  cutoffCount = 0;
  lastCutoffTimeStr = "--";
  el.cutoffCounterText.textContent = "Cutoffs: 0";
  el.lastCutoffText.textContent = "Last cutoff: --";
});

if ("serial" in navigator) {
  navigator.serial.addEventListener("disconnect", (event) => {
    if (serialPort && event.target === serialPort) {
      disconnectSerial();
    }
  });
}

// Boot
initConfig();
setWaitingState();
