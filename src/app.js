import * as pronounce from "./pronounce.js";
import * as speech from "./speech.js";
import {DEFAULT_TEXT_SIZE, initSettings, refreshSettings, showError} from "./settings.js";
import {addRecent, listRecent, loadSettings, saveSettings} from "./store.js";
import {checkNow, initUpdates, updateReady} from "./update.js";
import {VERSION} from "./version.js";

const PREVIEW_TEXT = "Hello! This is how I sound.";

const mainView = document.getElementById("main-view");
const settingsView = document.getElementById("settings-view");
const input = document.getElementById("input");
const recentList = document.getElementById("recent");
const quickButtons = document.getElementById("quick-buttons");
const banner = document.getElementById("banner");
const updateBanner = document.getElementById("update-banner");
const speakToggle = document.getElementById("speak-toggle");
const voiceWarning = document.getElementById("voice-warning");

// On Android the system default voice often never starts speaking (the
// utterance just times out), so until a voice is picked, say so.
const isAndroid = /android/i.test(navigator.userAgentData?.platform ?? navigator.userAgent);

function refreshVoiceWarning() {
    voiceWarning.hidden = !(isAndroid && !loadSettings().voiceURI);
}

// Firefox on macOS 27 plays a loud pop at the end of every utterance
// (https://bugzilla.mozilla.org/show_bug.cgi?id=2076248). Nothing the page
// does can stop it, so say so and point at browsers that work. The bug is in
// the engine, so this matches Gecko itself rather than the Firefox name, which
// covers forks like Waterfox, LibreWolf, Floorp, Zen, and SeaMonkey. Chrome and
// Safari say "like Gecko" but never "Gecko/". Privacy-minded forks report a
// Windows user agent while leaving navigator.platform honest, so that's
// checked first. (Full fingerprinting resistance spoofs both; then there's
// nothing to go on, and the banner stays hidden.)
const isGecko = /\bGecko\/\d/.test(navigator.userAgent);
const isMac = /^mac/i.test(navigator.platform) || /macintosh/i.test(navigator.userAgent);
const isFirefoxOnMac = isGecko && isMac;

let speaking = false;

// While anything is being spoken, the play button by the text box becomes a stop button.
function setSpeaking(on) {
    speaking = on;
    updateSpeakToggle();
}

function updateSpeakToggle() {
    speakToggle.classList.toggle("speaking", speaking);
    const label = speaking ? "Stop speaking" : "Speak";
    speakToggle.title = label;
    speakToggle.setAttribute("aria-label", label);
    speakToggle.disabled = !speaking && !input.value.trim();
}

// --- sizing ---

// Grow the text box with its content up to half the visible height, then scroll.
//
// iOS Safari answers any size change of the focused box, with the keyboard up,
// by scrolling the page (often all the way down, out from under the box). So
// where the browser can size the box itself (field-sizing, in style.css) this
// only caps the height, and the box is never touched while typing. Elsewhere,
// measuring the content means collapsing the box first: that's only done when
// text may have been removed (growth shows in scrollHeight as is), styles are
// only written when they change, and the page is put back where it was if the
// browser moved it anyway.
const nativeSizing = CSS.supports("field-sizing", "content");
function autosize({shrink = true} = {}) {
    const maxH = Math.floor((window.visualViewport?.height ?? window.innerHeight) * 0.5);
    if (nativeSizing) {
        const maxHeight = `${maxH}px`;
        if (input.style.maxHeight !== maxHeight) input.style.maxHeight = maxHeight;
        return;
    }
    const {scrollX, scrollY} = window;
    if (shrink) input.style.height = "auto";
    const needed = input.scrollHeight + 2; // + borders
    const height = `${Math.min(needed, maxH)}px`;
    const overflowY = needed > maxH ? "auto" : "hidden";
    if (input.style.height !== height) input.style.height = height;
    if (input.style.overflowY !== overflowY) input.style.overflowY = overflowY;
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) window.scrollTo(scrollX, scrollY);
}

// Everything in the stylesheet is sized in rem, so the root font size scales
// the whole UI. A percentage keeps the browser's (and the OS's) text size as the base.
function applyTextSize(percent) {
    document.documentElement.style.fontSize = percent === DEFAULT_TEXT_SIZE ? "" : `${percent}%`;
    autosize();
}

// --- banner ---

const UNSUPPORTED = "This browser can't speak text. Try Safari on iPhone or iPad, or Chrome on Android.";

function showBanner(msg) {
    banner.textContent = msg;
    banner.hidden = !msg;
}

// --- quick buttons ---

// One button per non-blank label. They're a fixed part of the screen, so
// speaking one doesn't add it to the recent list.
function refreshQuickButtons() {
    const labels = loadSettings().quickButtons.map((t) => t.trim()).filter(Boolean);
    quickButtons.replaceChildren(...labels.map((label) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "quick-button";
        b.textContent = label;
        b.addEventListener("click", () => speak(label, {remember: false}));
        return b;
    }));
    quickButtons.hidden = labels.length === 0;
}

// --- recent ---

function refreshRecent() {
    const entries = listRecent();
    recentList.replaceChildren();
    if (entries.length === 0) {
        const li = document.createElement("li");
        li.className = "empty";
        li.textContent = "Phrases you speak today show up here.";
        recentList.append(li);
    }
    for (const e of entries) {
        const li = document.createElement("li");
        li.title = e.text;

        // Speak the phrase directly, leaving whatever is in the text box alone.
        const play = document.createElement("button");
        play.className = "icon-btn play";
        play.title = "Speak";
        play.setAttribute("aria-label", `Speak: ${e.text}`);
        // A circled play symbol; a bare triangle reads as an "expand" disclosure arrow.
        play.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M10 8.2v7.6l6-3.8z"/></svg>';
        play.addEventListener("click", (ev) => {
            ev.stopPropagation(); // don't also copy it into the text box
            speak(e.text);
        });

        const text = document.createElement("span");
        text.className = "text";
        text.textContent = e.text;

        li.append(play, text);
        // Tapping the rest of the row puts the phrase in the text box for editing.
        li.addEventListener("click", () => {
            input.value = e.text;
            autosize();
            updateSpeakToggle();
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            input.scrollTop = input.scrollHeight;
        });
        recentList.append(li);
    }
}

// --- speech ---

/** Speak text with the chosen voice. remember=false skips the recent list (previews). */
function speak(text, {remember = true} = {}) {
    showBanner("");
    showError("");
    if (!speech.supported) {
        showBanner(UNSUPPORTED);
        return;
    }
    if (remember) {
        addRecent(text);
        refreshRecent();
    }
    const {voiceURI, pronunciations} = loadSettings();
    const spoken = pronounce.apply(text, pronounce.parse(pronunciations));

    // End anything still speaking first (its onEnd resets this state); some
    // browsers report errors synchronously from inside speak().
    speech.stop();
    setSpeaking(true);
    speech.speak(spoken, {
        voiceURI,
        onEnd: (error) => {
            setSpeaking(false);
            if (error) {
                const msg = `Couldn't speak. ${error}`;
                if (settingsView.hidden) showBanner(msg);
                else showError(msg);
            }
        },
    });
}


// Speak the text box's contents and clear it.
function speakInput() {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    autosize();
    speak(text);
}

// Typing only adds text, so the box needs no collapsing to measure; see autosize.
let lastLength = input.value.length;
input.addEventListener("input", () => {
    if (!nativeSizing) autosize({shrink: input.value.length <= lastLength});
    lastLength = input.value.length;
    updateSpeakToggle();
});
input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    speakInput();
});

// --- scroll guard ---

// While the text box is being typed in, only a finger should move the page.
// iOS Safari sometimes decides otherwise: once the app has been open a while
// (suspended and resumed), a keystroke can scroll the page to the very bottom,
// out from under the box. It's revealing a caret it has misplaced; nothing
// here asks for that scroll, and nothing can prevent it, so it's undone. A
// scroll that follows a keystroke and isn't the user's is kept only if it
// brings more of the box into view, which is what a real reveal does.
const GUARD_MS = 1000; // how long after a keystroke a scroll is blamed on it
const MOMENTUM_MS = 1500; // how long a flick keeps scrolling after the finger lifts
let settledY = window.scrollY; // where the page was last left by the user
let typedAt = -Infinity;
let touching = false;
let dragged = false;
let userScrollUntil = 0;

// How many pixels of the text box would show with the page scrolled to y.
function boxVisibleAt(y) {
    const r = input.getBoundingClientRect();
    const top = r.top + window.scrollY;
    const viewH = window.visualViewport?.height ?? window.innerHeight;
    return Math.max(0, Math.min(top + r.height, y + viewH) - Math.max(top, y));
}

// Touch screens only: with a mouse, scrollbar drags can't be told from the browser's own scrolling.
if (matchMedia("(pointer: coarse)").matches) {
    const typed = () => {
        const now = performance.now();
        if (now - typedAt > GUARD_MS) settledY = window.scrollY;
        typedAt = now;
    };
    for (const type of ["keydown", "beforeinput", "input"]) input.addEventListener(type, typed);

    const passive = {passive: true};
    const touchEnd = () => {
        touching = false;
        if (dragged) userScrollUntil = performance.now() + MOMENTUM_MS;
        dragged = false;
    };
    window.addEventListener("touchstart", () => { touching = true; }, passive);
    window.addEventListener("touchmove", () => { dragged = true; }, passive);
    window.addEventListener("touchend", touchEnd, passive);
    window.addEventListener("touchcancel", touchEnd, passive);
    window.addEventListener("wheel", () => { userScrollUntil = performance.now() + 300; }, passive);

    window.addEventListener("scroll", () => {
        const now = performance.now();
        const y = window.scrollY;
        const users = touching || now < userScrollUntil;
        const guarded = !users && !mainView.hidden && document.activeElement === input && now - typedAt < GUARD_MS;
        if (guarded && boxVisibleAt(y) <= boxVisibleAt(settledY)) {
            if (y !== settledY) window.scrollTo(window.scrollX, settledY);
        } else {
            settledY = y;
        }
    }, passive);
}

// Keep focus in the text box, so tapping the button doesn't close the phone's keyboard.
speakToggle.addEventListener("pointerdown", (e) => e.preventDefault());
speakToggle.addEventListener("click", () => {
    if (speaking) speech.stop();
    else speakInput();
});

// --- views ---

function showSettings(show) {
    mainView.hidden = show;
    settingsView.hidden = !show;
    window.scrollTo(0, 0);
    if (show) {
        refreshSettings();
    } else {
        refreshRecent(); // phrases may have been deleted in settings
        refreshQuickButtons(); // labels may have changed in settings
        refreshVoiceWarning(); // a voice may have been chosen in settings
        autosize();
    }
}

document.getElementById("open-settings").addEventListener("click", () => showSettings(true));
document.getElementById("close-settings").addEventListener("click", () => showSettings(false));
initSettings({
    onTextSize: applyTextSize,
    onPreview: () => speak(PREVIEW_TEXT, {remember: false}),
});

// Phrases expire, so refresh the list whenever the app comes back to the foreground.
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshRecent();
});
window.visualViewport?.addEventListener("resize", autosize);

// --- add to home screen ---

const installBtn = document.getElementById("install-info");
const installDialog = document.getElementById("install-dialog");
// Already running from the home screen: the instructions have done their job.
const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
installBtn.hidden = installed;
installBtn.addEventListener("click", () => installDialog.showModal());
// A tap on the backdrop closes the dialog too.
installDialog.addEventListener("click", (e) => {
    if (e.target === installDialog) installDialog.close();
});

// --- first run ---

// A short welcome the first time the app is opened. Closing it, however
// that happens (the button, Escape, a tap outside), means it's never shown again.
const welcomeDialog = document.getElementById("welcome-dialog");
welcomeDialog.addEventListener("click", (e) => {
    if (e.target === welcomeDialog) welcomeDialog.close();
});
welcomeDialog.addEventListener("close", () => saveSettings({welcomed: true}));
// Following the link closes the dialog too, so it doesn't come back on return.
welcomeDialog.querySelector("a").addEventListener("click", () => saveSettings({welcomed: true}));

// --- updates ---

const checkBtn = document.getElementById("check-updates");
checkBtn.addEventListener("click", async () => {
    checkBtn.disabled = true;
    checkBtn.textContent = "Checking…";
    checkBtn.textContent = await checkNow();
    // The new version is installed but this page is still the old one.
    if (updateReady()) return location.reload();
    setTimeout(() => {
        checkBtn.textContent = "Check for updates";
        checkBtn.disabled = false;
    }, 3000);
});

updateBanner.addEventListener("click", () => location.reload());

// A new version has taken over. Reload right away unless that would lose
// something: text being typed, speech in progress, or an open settings view.
function onUpdated() {
    const busy = input.value.trim() || speaking || !settingsView.hidden;
    if (busy) updateBanner.hidden = false;
    else location.reload();
}

// --- startup ---

document.getElementById("version").textContent = `Version ${VERSION}`;
applyTextSize(loadSettings().textSize || DEFAULT_TEXT_SIZE);
refreshQuickButtons();
refreshRecent();
refreshVoiceWarning();
document.getElementById("firefox-banner").hidden = !isFirefoxOnMac;
if (!speech.supported) showBanner(UNSUPPORTED);
// Don't pop up the keyboard on phones; it would cover the recent list.
if (!matchMedia("(pointer: coarse)").matches) input.focus();
if (!loadSettings().welcomed) welcomeDialog.showModal();
void initUpdates(onUpdated);
