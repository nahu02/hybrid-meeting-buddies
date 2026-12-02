// Copyright (c) 2020 by Juliusz Chroboczek.

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.  IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

'use strict';

/**
 * The name of the group that we join.
 *
 * @type {string}
 */
let group;

/**
 * The connection to the server.
 *
 * @type {ServerConnection}
 */
let serverConnection;

/**
 * The group status.  This is set twice, once over HTTP in the start
 * function in order to obtain the WebSocket address, and a second time
 * after joining.
 *
 * @type {Record<string,any>}
 */
let groupStatus = {};

/**
 * True if we need to request a password.
 *
 * @type {boolean}
 */
let pwAuth = false;

/**
 * The token we use to login.  This is erased as soon as possible.
 *
 * @type {string}
 */
let token = null;

/**
 * The query parameters of the page URL, sent to the server as join data.
 *
 * @type {Record<string,any>}
 */
let queryData = {};

const validRoles = ['remote', 'buddyDevice', 'leader'];

function ownUserData() {
    if (!serverConnection || !serverConnection.id) return {};
    let user = serverConnection.users[serverConnection.id];
    return user && user.data ? user.data : {};
}

function refreshPeerLabels() {
    if (!serverConnection) return;
    for (let c of Object.values(serverConnection.up)) setLabel(c);
    for (let c of Object.values(serverConnection.down)) setLabel(c);
}

function joinedRole() {
    let role = ownUserData().role;
    return validRoles.includes(role) ? role : null;
}

function updateRoleURL() {
    let params = new URLSearchParams();
    for (let key in queryData) {
        if (queryData[key] !== undefined && queryData[key] !== null)
            params.set(key, String(queryData[key]));
    }
    let query = params.toString();
    history.replaceState(
        null,
        '',
        location.pathname + (query ? '?' + query : '') + location.hash,
    );
}

function setRole(role, updateUrl) {
    if (!validRoles.includes(role)) role = 'remote';
    queryData.role = role;
    updateSettings({ role: role });
    let select = document.getElementById('roleselect');
    if (select instanceof HTMLSelectElement) select.value = role;
    if (updateUrl) updateRoleURL();
}

function updateRoleClasses() {
    let data = ownUserData();
    let role = joinedRole();
    let body = document.body;
    // Only our own assignment hides the link: a new round's link
    // arrives before the old round's assignments are cleared.
    if (data.assignedTo) document.getElementById('assignment-toast')?.remove();
    for (let r of validRoles) body.classList.remove('role-' + r);
    body.classList.remove('assigned', 'unassigned');
    if (role) body.classList.add('role-' + role);
    if (role === 'remote' || role === 'buddyDevice')
        body.classList.add(data.assignedTo ? 'assigned' : 'unassigned');
    return { role: role, data: data };
}

function ensureBuddyVideoQuality(c) {
    if (
        !c ||
        !c.userdata.buddyHighLayerNeeded ||
        !c.userdata.negotiationCompleted ||
        c.userdata.buddyHighLayerApplied
    )
        return;
    c.userdata.buddyHighLayerApplied = true;
    forceDownRate(c.id, true, false);
    reconsiderDownRate(c.id);
}

function updateRoleView() {
    let { role, data } = updateRoleClasses();
    let assigned = !!data.assignedTo;
    let waiting = document.getElementById('buddy-waiting');
    if (waiting)
        waiting.classList.toggle(
            'invisible',
            role !== 'buddyDevice' || assigned,
        );

    let peers = document.getElementById('peers');
    for (let peer of Array.from(peers.children)) {
        peer.classList.remove('peer-fullscreen');
        let localId = peer.id.replace(/^peer-/, '');
        // Stream maps are keyed by server stream id, while peer elements
        // are keyed by the client-local id (which can change on replace).
        let up = Object.values(serverConnection.up).find(
            (c) => c.localId === localId,
        );
        let down = Object.values(serverConnection.down).find(
            (c) => c.localId === localId,
        );
        let stream = down || up;
        if (stream) setLabel(stream);
        let sourceId = down ? down.source : serverConnection.id;
        let sourceData = serverConnection.users[sourceId]?.data || {};
        let videoActive = stream?.stream
            ?.getVideoTracks()
            .some((t) => t.readyState === 'live' && !t.muted);
        peer.classList.remove('peer-buddy-priority', 'peer-buddy-preview');
        if (
            role === 'remote' &&
            assigned &&
            down &&
            down.source === data.assignedTo &&
            down.label === 'camera' &&
            videoActive
        )
            peer.classList.add('peer-buddy-priority');
        let hideRoleCamera =
            stream?.label === 'camera' &&
            ((role === 'leader' &&
                sourceData.role === 'remote' &&
                !!sourceData.assignedTo) ||
                (role === 'remote' &&
                    !!data.assignedTo &&
                    sourceData.role === 'leader'));
        peer.classList.toggle('peer-role-video-hidden', hideRoleCamera);
        peer.classList.toggle(
            'peer-video-muted',
            stream?.label === 'camera' && !videoActive,
        );
        if (role === 'buddyDevice') {
            let localCamera =
                up &&
                up.label === 'camera' &&
                up.stream?.getVideoTracks().some(
                    (t) => t.readyState === 'live',
                );
            if (assigned && localCamera) {
                // Retain the outgoing camera as a small confidence preview
                // over the remote participant's full-screen feed.
                peer.classList.remove('peer-hidden', 'peer-fullscreen');
                peer.classList.add('peer-buddy-preview');
                continue;
            }
            // The buddy device has a single video surface: its assigned
            // remote. Never keep self previews, other peers, or hidden grid
            // cells in this view.
            if (!assigned || up || !down || down.source !== data.assignedTo) {
                removePeerElement(peer);
                continue;
            }
            // Generic media visibility rules can hide downstream peers
            // (for example when displayAll is off). The assigned
            // remote is the one exception: it must always be the visible
            // full-screen peer in this view.
            peer.classList.remove('peer-hidden');
            peer.classList.add('peer-fullscreen');
        }
    }

    if (role === 'buddyDevice' && assigned) {
        let selfCamera = Object.values(serverConnection.up).find(
            (c) =>
                c.label === 'camera' &&
                c.stream?.getVideoTracks().some(
                    (t) => t.readyState === 'live',
                ),
        );
        if (
            selfCamera &&
            !document.getElementById('peer-' + selfCamera.localId)
        )
            setMedia(selfCamera, shouldMirrorCamera(), null);

        // A video stream may have arrived while the role was still
        // unassigned. Render it now if its video track is live.
        let target = Object.values(serverConnection.down).find(
            (c) =>
                c.source === data.assignedTo &&
                c.stream?.getVideoTracks().some((t) => t.readyState === 'live'),
        );
        if (target && !document.getElementById('peer-' + target.localId))
            setMedia(target, false, null);
        let peer = target && document.getElementById('peer-' + target.localId);
        if (peer) {
            peer.classList.remove('peer-hidden');
            peer.classList.add('peer-fullscreen');
            let media = peer.querySelector('.media');
            if (media) media.classList.remove('invisible');
            target.userdata.buddyHighLayerNeeded = true;
            ensureBuddyVideoQuality(target);
        }
    }
    if (role === 'buddyDevice' && peers.childElementCount === 0)
        hideVideo(true);

    setButtonsVisibility();
    resizePeers();
}

let autoPresentAttempted = false;
let joinedSuccessfully = false;

function autoPresentForRole() {
    let role = joinedRole();
    if (
        (role !== 'leader' && role !== 'buddyDevice' && role !== 'remote') ||
        autoPresentAttempted ||
        !serverConnection ||
        serverConnection.permissions.indexOf('present') < 0 ||
        !('mediaDevices' in navigator) ||
        !('getUserMedia' in navigator.mediaDevices) ||
        findUpMedia('camera')
    )
        return;
    autoPresentAttempted = true;
    addLocalMedia();
}

/**
 * The state of the login automaton.
 *
 * @type {"probing" | "need-username" | "success"}
 */
let probingState = null;
let resumeAttemptTicket = null;
let resumeReconnectTimer = null;
let resumeReconnectAttempt = 0;

function resumeStorageKey() {
    return `galene-resume:${group}`;
}

function getResumeTicket() {
    try {
        return sessionStorage.getItem(resumeStorageKey());
    } catch (e) {
        return null;
    }
}

function clearResumeTicket() {
    try {
        sessionStorage.removeItem(resumeStorageKey());
    } catch (e) {
        // Session storage can be disabled; normal login remains available.
    }
}

function scheduleResumeReconnect() {
    if (token || !getResumeTicket() || resumeReconnectTimer) return;
    let delay = Math.min(500 * 2 ** resumeReconnectAttempt, 8000);
    resumeReconnectTimer = setTimeout(async () => {
        resumeReconnectTimer = null;
        resumeReconnectAttempt++;
        await serverConnect();
        if (
            (!serverConnection ||
                !serverConnection.socket ||
                serverConnection.socket.readyState === WebSocket.CLOSED) &&
            getResumeTicket()
        )
            scheduleResumeReconnect();
    }, delay);
}

/**
 * getElementById, then assert that the result is an HTMLSelectElement.
 *
 * @param {string} id
 */
function getSelectElement(id) {
    let elt = document.getElementById(id);
    if (!elt || !(elt instanceof HTMLSelectElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * getElementById, then assert that the result is an HTMLInputElement.
 *
 * @param {string} id
 */
function getInputElement(id) {
    let elt = document.getElementById(id);
    if (!elt || !(elt instanceof HTMLInputElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * getElementById, then assert that the result is an HTMLButtonElement.
 *
 * @param {string} id
 */
function getButtonElement(id) {
    let elt = document.getElementById(id);
    if (!elt || !(elt instanceof HTMLButtonElement))
        throw new Error(`Couldn't find ${id}`);
    return elt;
}

/**
 * Ensure that the UI reflects the stored settings.
 */
function reflectSettings() {
    let settings = getSettings();
    let store = false;

    setLocalMute(settings.localMute);

    let videoselect = getSelectElement('videoselect');
    if (
        !settings.hasOwnProperty('video') ||
        !selectOptionAvailable(videoselect, settings.video)
    ) {
        settings.video = selectOptionDefault(videoselect);
        store = true;
    }
    videoselect.value = settings.video;

    let audioselect = getSelectElement('audioselect');
    if (
        !settings.hasOwnProperty('audio') ||
        !selectOptionAvailable(audioselect, settings.audio)
    ) {
        settings.audio = selectOptionDefault(audioselect);
        store = true;
    }
    audioselect.value = settings.audio;

    if (settings.hasOwnProperty('filter')) {
        getSelectElement('filterselect').value = settings.filter;
    } else {
        let s = getSelectElement('filterselect').value;
        if (s) {
            settings.filter = s;
            store = true;
        }
    }

    if (settings.hasOwnProperty('request')) {
        getSelectElement('requestselect').value = settings.request;
    } else {
        settings.request = getSelectElement('requestselect').value;
        store = true;
    }

    if (settings.hasOwnProperty('send')) {
        getSelectElement('sendselect').value = settings.send;
    } else {
        settings.send = getSelectElement('sendselect').value;
        store = true;
    }

    if (settings.hasOwnProperty('simulcast')) {
        getSelectElement('simulcastselect').value = settings.simulcast;
    } else {
        settings.simulcast = getSelectElement('simulcastselect').value;
        store = true;
    }

    if (settings.hasOwnProperty('blackboardMode')) {
        getInputElement('blackboardbox').checked = settings.blackboardMode;
    } else {
        settings.blackboardMode = getInputElement('blackboardbox').checked;
        store = true;
    }

    if (settings.hasOwnProperty('mirrorView')) {
        getInputElement('mirrorbox').checked = settings.mirrorView;
    } else {
        settings.mirrorView = getInputElement('mirrorbox').checked;
        store = true;
    }

    if (settings.hasOwnProperty('activityDetection')) {
        getInputElement('activitybox').checked = settings.activityDetection;
    } else {
        settings.activityDetection = getInputElement('activitybox').checked;
        store = true;
    }

    if (settings.hasOwnProperty('displayAll')) {
        getInputElement('displayallbox').checked = settings.displayAll;
    } else {
        settings.displayAll = getInputElement('displayallbox').checked;
        store = true;
    }

    if (settings.hasOwnProperty('preprocessing')) {
        getInputElement('preprocessingbox').checked = settings.preprocessing;
    } else {
        settings.preprocessing = getInputElement('preprocessingbox').checked;
        store = true;
    }

    if (settings.hasOwnProperty('hqaudio')) {
        getInputElement('hqaudiobox').checked = settings.hqaudio;
    } else {
        settings.hqaudio = getInputElement('hqaudiobox').checked;
        store = true;
    }

    if (store) storeSettings(settings);
}

/**
 * Returns true if we should use the mobile layout.  This should be kept
 * in sync with the CSS.
 */
function isMobileLayout() {
    return !!window.matchMedia('only screen and (max-width: 1024px)').matches;
}

/**
 * Conditionally hide the video pane.  If force is true, hide it even if
 * there are videos.
 *
 * @param {boolean} [force]
 */
function hideVideo(force) {
    let mediadiv = document.getElementById('peers');
    if (mediadiv.childElementCount > 0 && !force) return;
    setVisibility('video-container', false);
    scheduleReconsiderDownRate();
}

/**
 * Show the video pane.
 */
function showVideo() {
    let hasmedia = document.getElementById('peers').childElementCount > 0;
    if (isMobileLayout()) {
        setVisibility('show-video', false);
    }
    setVisibility('video-container', hasmedia);
    scheduleReconsiderDownRate();
}

/**
 * Returns true if we are running on Safari.
 */
function isSafari() {
    let ua = navigator.userAgent.toLowerCase();
    return ua.indexOf('safari') >= 0 && ua.indexOf('chrome') < 0;
}

/**
 * Returns true if we are running on Firefox.
 */
function isFirefox() {
    let ua = navigator.userAgent.toLowerCase();
    return ua.indexOf('firefox') >= 0;
}

/**
 * setConnected is called whenever we connect or disconnect to the server.
 *
 * @param{boolean} connected
 */
function setConnected(connected) {
    let userbox = document.getElementById('profile');
    let connectionbox = document.getElementById('login-container');
    if (connected) {
        let testCamera =
            /** @type{HTMLDetailsElement} */
            (document.getElementById('test-camera'));
        // this causes the camera test to stop running
        testCamera.open = false;
        userbox.classList.remove('invisible');
        connectionbox.classList.add('invisible');
        displayUsername();
        window.onresize = function (e) {
            scheduleReconsiderDownRate();
        };
    } else {
        userbox.classList.add('invisible');
        connectionbox.classList.remove('invisible');
        hideVideo();
        window.onresize = null;
    }
}

/**
 * Called when we connect to the server.
 *
 * @this {ServerConnection}
 */
async function gotConnected() {
    setConnected(true);
    await join();
}

/**
 * Sets the href field of the "change password" link.
 *
 * @param {string} username
 */
function setChangePassword(username) {
    let s = document.getElementById('chpwspan');
    let a = s.children[0];
    if (!(a instanceof HTMLAnchorElement))
        throw new Error('Bad type for chpwspan');
    if (username) {
        a.href = `/change-password.html?group=${encodeURIComponent(group)}&username=${encodeURIComponent(username)}`;
        a.target = '_blank';
        s.classList.remove('invisible');
    } else {
        a.href = null;
        s.classList.add('invisible');
    }
}

/**
 * Join a group.
 */
async function join() {
    let username = getInputElement('username').value.trim();
    let credentials;
    let savedResumeTicket = token ? null : getResumeTicket();
    resumeAttemptTicket = savedResumeTicket;
    if (savedResumeTicket) {
        username = null;
        credentials = '';
    } else if (token) {
        pwAuth = false;
        credentials = {
            type: 'token',
            token: token,
        };
        switch (probingState) {
            case null:
                // when logging in with a token, we need to give the user
                // a chance to interact with the page in order to enable
                // autoplay.  Probe the group first in order to determine if
                // we need a username.  We should really extend the protocol
                // to have a simpler protocol for probing.
                probingState = 'probing';
                username = null;
                break;
            case 'need-username':
            case 'success':
                probingState = null;
                break;
            default:
                console.warn(`Unexpected probing state ${probingState}`);
                probingState = null;
                break;
        }
    } else {
        if (probingState !== null) {
            console.warn(`Unexpected probing state ${probingState}`);
            probingState = null;
        }
        let pw = getInputElement('password').value;
        getInputElement('password').value = '';
        if (!groupStatus.authServer) {
            pwAuth = true;
            credentials = pw;
        } else {
            pwAuth = false;
            credentials = {
                type: 'authServer',
                authServer: groupStatus.authServer,
                location: location.href,
                password: pw,
            };
        }
    }

    try {
        let data = Object.assign({}, queryData);
        if (savedResumeTicket) data.resumeTicket = savedResumeTicket;
        await serverConnection.join(group, username, credentials, data);
    } catch (e) {
        console.error(e);
        displayError(e);
        serverConnection.close();
    }
}

/**
 * @this {ServerConnection}
 */
function onPeerConnection() {
    if (!getSettings().forceRelay) return null;
    let old = this.rtcConfiguration;
    /** @type {RTCConfiguration} */
    let conf = {};
    for (let key in old) conf[key] = old[key];
    conf.iceTransportPolicy = 'relay';
    return conf;
}

/**
 * @this {ServerConnection}
 * @param {number} code
 * @param {string} reason
 */
function gotClose(code, reason) {
    closeUpMedia();
    closeSafariStream();
    setConnected(false);
    if (code !== 1000) {
        console.warn('Socket close', code, reason);
    }
    if (getResumeTicket() && !token) {
        document.getElementById('login-container')?.classList.add('invisible');
        displayMessage('Connection lost. Reconnecting to the meeting…');
        scheduleResumeReconnect();
    }
    let form = document.getElementById('loginform');
    if (!(form instanceof HTMLFormElement))
        throw new Error('Bad type for loginform');
}

/**
 * @this {ServerConnection}
 * @param {Stream} c
 */
function gotDownStream(c) {
    c.onclose = function (replace) {
        if (!replace) delMedia(c.localId);
    };
    c.onerror = function (e) {
        console.error(e);
        displayError(e);
    };
    c.ondowntrack = function (track, transceiver, stream) {
        setMedia(c);
    };
    c.onnegotiationcompleted = function () {
        resetMedia(c);
        c.userdata.negotiationCompleted = true;
        ensureBuddyVideoQuality(c);
    };
    c.onstatus = function (status) {
        setMediaStatus(c);
    };
    c.onstats = gotDownStats;
    if (getSettings().activityDetection)
        c.setStatsInterval(activityDetectionInterval);

    setMedia(c);
}

// Store current browser viewport height in css variable
function setViewportHeight() {
    document.documentElement.style.setProperty(
        '--vh',
        `${window.innerHeight / 100}px`,
    );
    showVideo();
    // Ajust video component size
    resizePeers();
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    let socket = serverConnection && serverConnection.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) {
        if (resumeReconnectTimer) {
            clearTimeout(resumeReconnectTimer);
            resumeReconnectTimer = null;
        }
        resumeReconnectAttempt = 0;
        scheduleResumeReconnect();
        return;
    }
    updateRoleView();
    scheduleReconsiderDownRate();
    Object.values(serverConnection.up).forEach((c) =>
        scheduleIceRestart(serverConnection, c),
    );
    Object.values(serverConnection.down).forEach((c) =>
        scheduleIceRestart(serverConnection, c),
    );
});

// On resize and orientation change, we update viewport height
addEventListener('resize', setViewportHeight);
addEventListener('orientationchange', setViewportHeight);

getButtonElement('presentbutton').onclick = async function (e) {
    e.preventDefault();
    let button = this;
    if (!(button instanceof HTMLButtonElement))
        throw new Error('Unexpected type for this.');
    // there's a potential race condition here: the user might click the
    // button a second time before the stream is set up and the button hidden.
    button.disabled = true;
    try {
        let id = findUpMedia('camera');
        if (!id) await addLocalMedia();
    } finally {
        button.disabled = false;
    }
};

getButtonElement('startassignmentsbutton').onclick = async function (e) {
    e.preventDefault();
    // Handled by the assignment service behind Galene's /assignment/
    // proxy.  Pressing again starts a new round that replaces the old one.
    let button = this;
    button.disabled = true;
    try {
        let r = await fetch('/assignment/api/rounds', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ group: group }),
        });
        if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    } catch (err) {
        displayError(`Couldn't start assignments: ${err.message}`);
    } finally {
        button.disabled = false;
    }
};

getSelectElement('roleselect').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    setRole(this.value, true);
};

let statusToastTimer = null;
let knownAudioRoutes = new Map();

function showStatusToast(message) {
    let toast = document.getElementById('audio-route-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'audio-route-toast';
        toast.className = 'audio-route-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    if (statusToastTimer) clearTimeout(statusToastTimer);
    statusToastTimer = setTimeout(() => {
        toast.remove();
        statusToastTimer = null;
    }, 5000);
}

function audioRouteFor(user) {
    return user?.data?.audioRoute === 'local' ? 'local' : 'leader';
}

function notifyLeaderOfAudioRoute(id, user) {
    if (joinedRole() !== 'leader' || user?.data?.role !== 'buddyDevice') return;
    let remote =
        user.data.assignedTo && serverConnection.users[user.data.assignedTo];
    let remoteName = remote?.username || 'your buddy';
    if (audioRouteFor(user) === 'leader') {
        showStatusToast(
            `Passing ${remoteName}'s audio through your device`,
        );
    } else {
        let buddyName = user.username || 'buddy';
        showStatusToast(
            `Passing ${remoteName};s audio through ${buddyName} device`,
        );
    }
}

getButtonElement('audioroutebutton').onclick = function (e) {
    e.preventDefault();
    let data = ownUserData();
    let audioRoute = data.audioRoute === 'local' ? 'leader' : 'local';
    serverConnection.userAction('setdata', serverConnection.id, {
        audioRoute: audioRoute,
    });
    let assignedUser =
        data.assignedTo && serverConnection.users[data.assignedTo];
    let remoteName = assignedUser?.username || 'your buddy';
    let destination = audioRoute === 'leader' ? 'TV' : 'phone';
    showStatusToast(`Passing ${remoteName}'s audio through ${destination}`);
};

const buzzDurationMs = 300;
const buzzCooldownMs = 1000;

// A remote buzzes its buddy device with a targeted usermessage; the
// server relays it unchanged (see the "usermessage" case in handleClientMessage).
getButtonElement('buzzbutton').onclick = function (e) {
    e.preventDefault();
    let assignedTo = ownUserData().assignedTo;
    if (!assignedTo) return;
    serverConnection.userMessage('buzz', assignedTo, null);
    let buddyName = serverConnection.users[assignedTo]?.username || 'your buddy';
    showStatusToast(`Buzzed ${buddyName}`);
    let button = this;
    button.disabled = true;
    setTimeout(() => (button.disabled = false), buzzCooldownMs);
};

/**
 * Vibrates this buddy device and flashes the screen, because the
 * Vibration API is missing on some phones (notably iOS Safari).
 */
function gotBuzz() {
    if (typeof navigator.vibrate === 'function')
        navigator.vibrate(buzzDurationMs);
    document.body.classList.remove('buzzed');
    // force a reflow so that the animation restarts on repeated buzzes
    void document.body.offsetWidth;
    document.body.classList.add('buzzed');
}

document.body.addEventListener('animationend', (e) => {
    if (e.animationName === 'buzz-flash')
        document.body.classList.remove('buzzed');
});

getButtonElement('flipcamerabutton').onclick = function (e) {
    e.preventDefault();
    let settings = getSettings();
    let facingMode =
        settings.facingMode === 'environment' ? 'user' : 'environment';
    updateSettings({ facingMode: facingMode });
    if (findUpMedia('camera')) replaceCameraStream();
    else addLocalMedia();
};

getButtonElement('unpresentbutton').onclick = function (e) {
    e.preventDefault();
    closeUpMedia('camera');
    resizePeers();
};

/**
 * @param {string} id
 * @param {boolean} visible
 */
function setVisibility(id, visible) {
    let elt = document.getElementById(id);
    if (visible) elt.classList.remove('invisible');
    else elt.classList.add('invisible');
}

/**
 * getVisibility tells whether specified element is visible.
 *
 * @param {string} id
 */
function getVisibility(id) {
    let elt = document.getElementById(id);
    return !elt.classList.contains('invisible');
}

/**
 * Shows and hides various UI elements depending on the protocol state.
 */
function setButtonsVisibility() {
    let connected = serverConnection && serverConnection.socket;
    let permissions = serverConnection.permissions;
    let canWebrtc = !(typeof RTCPeerConnection === 'undefined');
    let canPresent =
        canWebrtc &&
        'mediaDevices' in navigator &&
        'getUserMedia' in navigator.mediaDevices &&
        permissions.indexOf('present') >= 0;
    let canShare =
        canWebrtc &&
        'mediaDevices' in navigator &&
        'getDisplayMedia' in navigator.mediaDevices &&
        permissions.indexOf('present') >= 0;
    let local = !!findUpMedia('camera');
    let mediacount = document.getElementById('peers').childElementCount;
    let mobilelayout = isMobileLayout();

    // don't allow multiple presentations
    setVisibility('presentbutton', canPresent && !local);
    setVisibility('unpresentbutton', local);

    setVisibility('mutebutton', !connected || canPresent);

    let role = joinedRole();
    let assigned = !!ownUserData().assignedTo;
    let managedAudioRole = role === 'leader' || role === 'buddyDevice';
    setVisibility('preprocessingform', !managedAudioRole);
    setVisibility('hqaudioform', !managedAudioRole);
    setVisibility('startassignmentsbutton', !!connected && role === 'leader');
    setVisibility('buzzbutton', !!connected && role === 'remote' && assigned);
    setVisibility(
        'audioroutebutton',
        !!connected && role === 'buddyDevice' && assigned,
    );
    setVisibility(
        'flipcamerabutton',
        !!connected && role === 'buddyDevice' && assigned,
    );
    let audioRoute = ownUserData().audioRoute === 'local' ? 'local' : 'leader';
    getButtonElement('audioroutebutton').textContent =
        audioRoute === 'local' ? 'Audio: phone' : 'Audio: TV';

    // allow multiple shared documents
    setVisibility('sharebutton', canShare);

    setVisibility('mediaoptions', canPresent);
    setVisibility('sendform', canPresent);
    setVisibility('simulcastform', canPresent);
}

/**
 * Sets the local mute state.  If reflect is true, updates the stored settings.
 *
 * @param {boolean} mute
 * @param {boolean} [reflect]
 */
function setLocalMute(mute, reflect) {
    muteLocalTracks(mute);
    let button = document.getElementById('mutebutton');
    let icon = button.querySelector('span .fas');
    if (mute) {
        icon.classList.add('fa-microphone-slash');
        icon.classList.remove('fa-microphone');
        button.classList.add('muted');
    } else {
        icon.classList.remove('fa-microphone-slash');
        icon.classList.add('fa-microphone');
        button.classList.remove('muted');
    }
    if (reflect) updateSettings({ localMute: mute });
}

getSelectElement('videoselect').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ video: this.value });
    delSetting('facingMode');
    replaceCameraStream();
};

getSelectElement('audioselect').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ audio: this.value });
    replaceCameraStream();
};

getInputElement('mirrorbox').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ mirrorView: this.checked });
    // no need to reopen the camera
    replaceUpStreams('camera');
};

getInputElement('blackboardbox').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ blackboardMode: this.checked });
    replaceCameraStream();
};

getInputElement('preprocessingbox').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ preprocessing: this.checked });
    replaceCameraStream();
};

getInputElement('hqaudiobox').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ hqaudio: this.checked });
    replaceCameraStream();
};

document.getElementById('mutebutton').onclick = function (e) {
    e.preventDefault();
    let localMute = getSettings().localMute;
    if (localMute && !findUpMedia('camera')) {
        displayMessage(
            'Please use Enable to enable your camera or microphone.',
        );
    } else {
        localMute = !localMute;
        setLocalMute(localMute, true);
    }
};

document.getElementById('sharebutton').onclick = function (e) {
    e.preventDefault();
    addShareMedia();
};

getSelectElement('filterselect').onchange = async function (e) {
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ filter: this.value });
    let c = findUpMedia('camera');
    if (c) {
        let filter = (this.value && filters[this.value]) || null;
        if (filter) c.userdata.filterDefinition = filter;
        else delete c.userdata.filterDefinition;
        replaceUpStream(c);
    }
};

/**
 * Returns the desired max video throughput depending on the settings.
 *
 * @returns {number}
 */
function getMaxVideoThroughput() {
    let v = getSettings().send;
    switch (v) {
        case 'lowest':
            return 150000;
        case 'low':
            return 300000;
        case 'normal':
            return 700000;
        case 'unlimited':
            return null;
        default:
            console.error('Unknown video quality', v);
            return 700000;
    }
}

getSelectElement('sendselect').onchange = async function (e) {
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ send: this.value });
    await reconsiderSendParameters();
};

getSelectElement('simulcastselect').onchange = async function (e) {
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ simulcast: this.value });
    await reconsiderSendParameters();
};

/**
 * Maps the state of the receive UI element to a protocol request.
 *
 * @param {string} what
 * @returns {Record<string,Array<string>>}
 */

function mapRequest(what) {
    switch (what) {
        case '':
            return { '': [] };
        case 'audio':
            return { '': ['audio'] };
        case 'screenshare':
            return { screenshare: ['audio', 'video'], '': ['audio'] };
        case 'everything-low':
            return { '': ['audio', 'video-low'] };
        case 'everything':
            return { '': ['audio', 'video'] };
        default:
            throw new Error(`Unknown value ${what} in request`);
    }
}

/**
 * Like mapRequest, but for a single label.
 *
 * @param {string} what
 * @param {string} label
 * @returns {Array<string>}
 */

function mapRequestLabel(what, label) {
    let r = mapRequest(what);
    if (label in r) return r[label];
    else return r[''];
}

getSelectElement('requestselect').onchange = function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    updateSettings({ request: this.value });
    serverConnection.request(mapRequest(this.value));
    reconsiderDownRate();
};

const activityDetectionInterval = 200;
const activityDetectionPeriod = 700;
const activityDetectionThreshold = 0.2;

getInputElement('activitybox').onchange = function (e) {
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ activityDetection: this.checked });
    for (let id in serverConnection.down) {
        let c = serverConnection.down[id];
        if (this.checked) c.setStatsInterval(activityDetectionInterval);
        else {
            c.setStatsInterval(0);
            setActive(c, false);
        }
    }
};

getInputElement('displayallbox').onchange = function (e) {
    if (!(this instanceof HTMLInputElement))
        throw new Error('Unexpected type for this');
    updateSettings({ displayAll: this.checked });
    for (let id in serverConnection.down) {
        let c = serverConnection.down[id];
        let elt = document.getElementById('peer-' + c.localId);
        showHideMedia(c, elt);
    }
};

/**
 * @this {Stream}
 * @param {Record<string,any>} stats
 */
function gotUpStats(stats) {
    let c = this;

    let values = [];

    for (let id in stats) {
        if (stats[id] && stats[id]['outbound-rtp']) {
            let rate = stats[id]['outbound-rtp'].rate;
            if (typeof rate === 'number') {
                values.push(rate);
            }
        }
    }

    if (values.length === 0) {
        setLabel(c, '');
    } else {
        values.sort((x, y) => x - y);
        setLabel(
            c,
            values
                .map((x) => Math.round(x / 1000).toString())
                .reduce((x, y) => x + '+' + y),
        );
    }
}

/**
 * @param {Stream} c
 * @param {boolean} value
 */
function setActive(c, value) {
    let peer = document.getElementById('peer-' + c.localId);
    if (value) peer.classList.add('peer-active');
    else peer.classList.remove('peer-active');
}

/**
 * @this {Stream}
 * @param {Record<string,any>} stats
 */
function gotDownStats(stats) {
    if (!getInputElement('activitybox').checked) return;

    let c = this;

    let maxEnergy = 0;

    c.pc.getReceivers().forEach((r) => {
        let tid = r.track && r.track.id;
        let s = tid && stats[tid];
        let energy = s && s['inbound-rtp'] && s['inbound-rtp'].audioEnergy;
        if (typeof energy === 'number') maxEnergy = Math.max(maxEnergy, energy);
    });

    // totalAudioEnergy is defined as the integral of the square of the
    // volume, so square the threshold.
    if (maxEnergy > activityDetectionThreshold * activityDetectionThreshold) {
        c.userdata.lastVoiceActivity = Date.now();
        setActive(c, true);
    } else {
        let last = c.userdata.lastVoiceActivity;
        if (!last || Date.now() - last > activityDetectionPeriod)
            setActive(c, false);
    }
}

/**
 * Add an option to an HTMLSelectElement.
 *
 * @param {HTMLSelectElement} select
 * @param {string} label
 * @param {string} [value]
 */
function addSelectOption(select, label, value) {
    if (!value) value = label;
    for (let i = 0; i < select.children.length; i++) {
        let child = select.children[i];
        if (!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if (child.value === value) {
            if (child.label !== label) {
                child.label = label;
            }
            return;
        }
    }

    let option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
}

/**
 * Returns true if an HTMLSelectElement has an option with a given value.
 *
 * @param {HTMLSelectElement} select
 * @param {string} value
 */
function selectOptionAvailable(select, value) {
    let children = select.children;
    for (let i = 0; i < children.length; i++) {
        let child = select.children[i];
        if (!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if (child.value === value) return true;
    }
    return false;
}

/**
 * @param {HTMLSelectElement} select
 * @returns {string}
 */
function selectOptionDefault(select) {
    /* First non-empty option. */
    for (let i = 0; i < select.children.length; i++) {
        let child = select.children[i];
        if (!(child instanceof HTMLOptionElement)) {
            console.warn('Unexpected select child');
            continue;
        }
        if (child.value) return child.value;
    }
    /* The empty option is always available. */
    return '';
}

/**
 * True if we already went through setMediaChoices twice.
 *
 * @type {boolean}
 */
let mediaChoicesDone = false;

/**
 * Populate the media choices menu.
 *
 * Since media names might not be available before we call
 * getDisplayMedia, we call this function twice, the second time in order
 * to update the menu with user-readable labels.
 *
 * @param{boolean} done
 */
async function setMediaChoices(done) {
    if (mediaChoicesDone) return;

    let devices = [];
    try {
        if ('mediaDevices' in navigator)
            devices = await navigator.mediaDevices.enumerateDevices();
    } catch (e) {
        console.error(e);
        return;
    }

    let cn = 1,
        mn = 1;

    devices.forEach((d) => {
        let label = d.label;
        if (d.kind === 'videoinput') {
            if (!label) label = `Camera ${cn}`;
            addSelectOption(getSelectElement('videoselect'), label, d.deviceId);
            cn++;
        } else if (d.kind === 'audioinput') {
            if (!label) label = `Microphone ${mn}`;
            addSelectOption(getSelectElement('audioselect'), label, d.deviceId);
            mn++;
        }
    });

    mediaChoicesDone = done;
}

/**
 * @param {string} [localId]
 */
function newUpStream(localId) {
    if (!serverConnection) throw new Error('Not connected');
    let c = serverConnection.newUpStream(localId);
    c.onstatus = function (status) {
        setMediaStatus(c);
    };
    c.onerror = function (e) {
        console.error(e);
        displayError(e);
    };
    return c;
}

/**
 * Sets an up stream's video throughput and simulcast parameters.
 *
 * @param {Stream} c
 * @param {number} bps
 * @param {boolean} simulcast
 */
async function setSendParameters(c, bps, simulcast) {
    if (!c.up) throw new Error('Setting throughput of down stream');
    if (c.label === 'screenshare') simulcast = false;
    let senders = c.pc.getSenders();
    for (let i = 0; i < senders.length; i++) {
        let s = senders[i];
        if (!s.track || s.track.kind !== 'video') continue;
        let p = s.getParameters();
        if (
            !p.encodings ||
            (!simulcast && p.encodings.length !== 1) ||
            (simulcast && p.encodings.length !== 2)
        ) {
            await replaceUpStream(c);
            return;
        }
        p.encodings.forEach((e) => {
            if (!e.rid || e.rid === 'h') e.maxBitrate = bps || unlimitedRate;
        });
        await s.setParameters(p);
    }
}

let reconsiderParametersTimer = null;

/**
 * Sets the send parameters for all up streams.
 */
async function reconsiderSendParameters() {
    cancelReconsiderParameters();
    let t = getMaxVideoThroughput();
    let s = doSimulcast();
    let promises = [];
    for (let id in serverConnection.up) {
        let c = serverConnection.up[id];
        promises.push(setSendParameters(c, t, s));
    }
    await Promise.all(promises);
}

/**
 * Schedules a call to reconsiderSendParameters after a delay.
 * The delay avoids excessive flapping.
 */
function scheduleReconsiderParameters() {
    cancelReconsiderParameters();
    reconsiderParametersTimer = setTimeout(
        reconsiderSendParameters,
        10000 + Math.random() * 10000,
    );
}

function cancelReconsiderParameters() {
    if (reconsiderParametersTimer) {
        clearTimeout(reconsiderParametersTimer);
        reconsiderParametersTimer = null;
    }
}

const unlimitedRate = 1000000000;
const simulcastRate = 100000;
const hqAudioRate = 128000;

/**
 * Decide whether we want to send simulcast.
 *
 * @returns {boolean}
 */
function doSimulcast() {
    switch (getSettings().simulcast) {
        case 'on':
            return true;
        case 'off':
            return false;
        default:
            let count = 0;
            for (let n in serverConnection.users) {
                if (!serverConnection.users[n].permissions['system']) {
                    count++;
                    if (count > 2) break;
                }
            }
            if (count <= 2) return false;
            let bps = getMaxVideoThroughput();
            return bps <= 0 || bps >= 2 * simulcastRate;
    }
}

/**
 * Sets up c to send the given stream.  Some extra parameters are stored
 * in c.userdata.
 *
 * @param {Stream} c
 * @param {MediaStream} stream
 */

async function setUpStream(c, stream) {
    if (c.stream !== null) throw new Error('Setting nonempty stream');

    c.setStream(stream);

    // set up the handler early, in case setFilter fails.
    c.onclose = async (replace) => {
        await removeFilter(c);
        if (!replace) {
            stopStream(c.stream);
            if (c.userdata.onclose) c.userdata.onclose.call(c);
            delMedia(c.localId);
        }
    };

    await setFilter(c);

    /**
     * @param {MediaStreamTrack} t
     */
    function addUpTrack(t) {
        let settings = getSettings();
        if (c.label === 'camera') {
            if (t.kind === 'audio') {
                if (settings.localMute) t.enabled = false;
            } else if (t.kind === 'video') {
                if (settings.blackboardMode) {
                    t.contentHint = 'detail';
                }
            }
        }
        t.onended = (e) => {
            stream.onaddtrack = null;
            stream.onremovetrack = null;
            c.close();
        };

        let encodings = [];
        let simulcast = c.label !== 'screenshare' && doSimulcast();
        if (t.kind === 'video') {
            let bps = getMaxVideoThroughput();
            // Firefox doesn't like us setting the RID if we're not
            // simulcasting.
            if (simulcast) {
                encodings.push({
                    rid: 'h',
                    maxBitrate: bps || unlimitedRate,
                });
                encodings.push({
                    rid: 'l',
                    scaleResolutionDownBy: 2,
                    maxBitrate: simulcastRate,
                });
            } else {
                encodings.push({
                    maxBitrate: bps || unlimitedRate,
                });
            }
        } else {
            let managedAudioRole =
                joinedRole() === 'leader' || joinedRole() === 'buddyDevice';
            if (settings.hqaudio || managedAudioRole) {
                encodings.push({
                    maxBitrate: hqAudioRate,
                });
            }
        }
        let tr = c.pc.addTransceiver(t, {
            direction: 'sendonly',
            streams: [stream],
            sendEncodings: encodings,
        });

        // Firefox before 110 does not implement sendEncodings, and
        // requires this hack, which throws an exception on Chromium.
        try {
            let p = tr.sender.getParameters();
            if (!p.encodings) {
                p.encodings = encodings;
                tr.sender.setParameters(p);
            }
        } catch (e) { }
    }

    // c.stream might be different from stream if there's a filter
    c.stream.getTracks().forEach(addUpTrack);

    stream.onaddtrack = function (e) {
        addUpTrack(e.track);
    };

    stream.onremovetrack = function (e) {
        let t = e.track;

        /** @type {RTCRtpSender} */
        let sender;
        c.pc.getSenders().forEach((s) => {
            if (s.track === t) sender = s;
        });
        if (sender) {
            c.pc.removeTrack(sender);
        } else {
            console.warn('Removing unknown track');
        }

        let found = false;
        c.pc.getSenders().forEach((s) => {
            if (s.track) found = true;
        });
        if (!found) {
            stream.onaddtrack = null;
            stream.onremovetrack = null;
            c.close();
        }
    };

    c.onstats = gotUpStats;
    c.setStatsInterval(2000);
}

/**
 * Replaces c with a freshly created stream, duplicating any relevant
 * parameters in c.userdata.
 *
 * @param {Stream} c
 * @returns {Promise<Stream>}
 */
async function replaceUpStream(c) {
    await removeFilter(c);
    let cn = newUpStream(c.localId);
    cn.label = c.label;
    if (c.userdata.filterDefinition)
        cn.userdata.filterDefinition = c.userdata.filterDefinition;
    if (c.userdata.onclose) cn.userdata.onclose = c.userdata.onclose;
    let media =
        /** @type{HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    try {
        await setUpStream(cn, c.stream);
    } catch (e) {
        console.error(e);
        displayError(e);
        cn.close();
        c.close();
        return null;
    }

    await setMedia(
        cn,
        cn.label === 'camera' && shouldMirrorCamera(),
        cn.label === 'video' && media,
    );

    return cn;
}

/**
 * Replaces all up streams with the given label.  If label is null,
 * replaces all up stream.
 *
 * @param {string} label
 */
async function replaceUpStreams(label) {
    let promises = [];
    for (let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if (label && c.label !== label) continue;
        promises.push(replaceUpStream(c));
    }
    await Promise.all(promises);
}

/**
 * Closes and reopens the camera then replaces the camera stream.
 */
function replaceCameraStream() {
    let c = findUpMedia('camera');
    if (c) addLocalMedia(c.localId);
}

/**
 * @param {string} [localId]
 */
async function addLocalMedia(localId) {
    let settings = getSettings();

    /** @type{boolean|MediaTrackConstraints} */
    let audio = settings.audio ? { deviceId: settings.audio } : false;
    /** @type{boolean|MediaTrackConstraints} */
    let video = settings.facingMode
        ? { facingMode: { ideal: settings.facingMode } }
        : settings.video
            ? { deviceId: settings.video }
            : false;

    if (video) {
        let resolution = settings.resolution;
        if (resolution) {
            video.width = { ideal: resolution[0] };
            video.height = { ideal: resolution[1] };
        } else if (settings.blackboardMode) {
            video.width = { min: 640, ideal: 1920 };
            video.height = { min: 400, ideal: 1080 };
        } else {
            video.aspectRatio = { ideal: 4 / 3 };
        }
    }

    if (audio) {
        let role = joinedRole();
        if (role === 'leader' || role === 'buddyDevice') {
            if (audio === true) audio = {};
            audio.echoCancellation = true;
            audio.noiseSuppression = true;
            audio.autoGainControl = true;
            if (role === 'leader') audio.channelCount = { ideal: 2 };
        } else if (!settings.preprocessing) {
            audio.echoCancellation = false;
            audio.noiseSuppression = false;
            audio.autoGainControl = false;
        }
    }

    let old = serverConnection.findByLocalId(localId);
    if (old) {
        // make sure that the camera is released before we try to reopen it
        await removeFilter(old);
        stopStream(old.stream);
    }

    let constraints = { audio: audio, video: video };
    /** @type {MediaStream} */
    let stream = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
        displayError(e);
        return;
    }

    setMediaChoices(true);

    let c;

    try {
        c = newUpStream(localId);
    } catch (e) {
        console.log(e);
        displayError(e);
        return;
    }

    c.label = 'camera';

    if (video && settings.filter) {
        let filter = filters[settings.filter];
        if (filter) c.userdata.filterDefinition = filter;
        else displayWarning(`Unknown filter ${settings.filter}`);
    }

    try {
        await setUpStream(c, stream);
        await setMedia(c, shouldMirrorCamera());
    } catch (e) {
        console.error(e);
        displayError(e);
        c.close();
    }
    setButtonsVisibility();
}

function shouldMirrorCamera() {
    if (joinedRole() === 'buddyDevice')
        return getSettings().facingMode !== 'environment';
    return !!getSettings().mirrorView;
}

let safariScreenshareDone = false;

async function addShareMedia() {
    if (!safariScreenshareDone) {
        if (isSafari()) {
            let ok = confirm(
                'Screen sharing in Safari is broken.  ' +
                'It will work at first, ' +
                'but then your video will randomly freeze.  ' +
                'Are you sure that you wish to enable screensharing?',
            );
            if (!ok) return;
        }
        safariScreenshareDone = true;
    }

    /** @type {MediaStream} */
    let stream = null;
    try {
        if (!('getDisplayMedia' in navigator.mediaDevices))
            throw new Error('Your browser does not support screen sharing');
        stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: true,
        });
    } catch (e) {
        console.error(e);
        displayError(e);
        return;
    }

    let c = newUpStream();
    c.label = 'screenshare';
    await setUpStream(c, stream);
    await setMedia(c);
    setButtonsVisibility();
}

/**
 * @param {File} file
 */
async function addFileMedia(file) {
    let url = URL.createObjectURL(file);
    let video = document.createElement('video');
    video.src = url;
    video.controls = true;
    let stream;
    /** @ts-ignore */
    if (video.captureStream)
        /** @ts-ignore */
        stream = video.captureStream();
    /** @ts-ignore */ else if (video.mozCaptureStream)
        /** @ts-ignore */
        stream = video.mozCaptureStream();
    else {
        displayError("This browser doesn't support file playback");
        return;
    }

    let c = newUpStream();
    c.label = 'video';
    c.userdata.onclose = function () {
        let media =
            /** @type{HTMLVideoElement} */
            (document.getElementById('media-' + this.localId));
        if (media && media.src) {
            URL.revokeObjectURL(media.src);
            media.src = null;
        }
    };
    await setUpStream(c, stream);

    let presenting = !!findUpMedia('camera');
    let muted = getSettings().localMute;
    if (presenting && !muted) {
        setLocalMute(true, true);
        displayWarning('You have been muted');
    }

    await setMedia(c, false, video);
    c.userdata.play = true;
    setButtonsVisibility();
}

/**
 * @param {MediaStream} s
 */
function stopStream(s) {
    s.getTracks().forEach((t) => {
        try {
            t.stop();
        } catch (e) {
            console.warn(e);
        }
    });
}

/**
 * closeUpMedia closes all up connections with the given label.  If label
 * is null, it closes all up connections.
 *
 * @param {string} [label]
 */
function closeUpMedia(label) {
    for (let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if (label && c.label !== label) continue;
        c.close();
    }
}

/**
 * @param {string} label
 * @returns {Stream}
 */
function findUpMedia(label) {
    if (!serverConnection) return null;
    for (let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if (c.label === label) return c;
    }
    return null;
}

/**
 * @param {boolean} mute
 */
function muteLocalTracks(mute) {
    if (!serverConnection) return;
    for (let id in serverConnection.up) {
        let c = serverConnection.up[id];
        if (c.label === 'camera') {
            let stream = c.stream;
            stream.getTracks().forEach((t) => {
                if (t.kind === 'audio') {
                    t.enabled = !mute;
                }
            });
        }
    }
}

/**
 * @param {string} id
 * @param {boolean} force
 * @param {boolean} [value]
 */
function forceDownRate(id, force, value) {
    let c = serverConnection.down[id];
    if (!c) return;
    if (joinedRole() === 'buddyDevice' && c.source !== ownUserData().assignedTo)
        return;
    if ('requested' in c.userdata) {
        if (force) c.userdata.requested.force = !!value;
        else delete c.userdata.requested.force;
    } else {
        if (force) c.userdata.requested = { force: value };
    }
    reconsiderDownRate(id);
}

/**
 * Maps 'video' to 'video-low'.  Returns null if nothing changed.
 *
 * @param {string[]} requested
 * @returns {string[]}
 */
function mapVideoToLow(requested) {
    let result = [];
    let found = false;
    for (let i = 0; i < requested.length; i++) {
        let r = requested[i];
        if (r === 'video') {
            r = 'video-low';
            found = true;
        }
        result.push(r);
    }
    if (!found) return null;
    return result;
}

/**
 * Reconsider the video track requested for a given down stream.
 *
 * @param {string} [id] - the id of the track to reconsider, all if null.
 */
function reconsiderDownRate(id) {
    if (!serverConnection) return;
    if (!id) {
        for (let id in serverConnection.down) {
            reconsiderDownRate(id);
        }
        return;
    }
    let c = serverConnection.down[id];
    if (!c) return;
    if (joinedRole() === 'buddyDevice' && c.source !== ownUserData().assignedTo)
        return;
    let normalrequest = mapRequestLabel(getSettings().request, c.label);

    let requestlow = mapVideoToLow(normalrequest);
    if (requestlow === null) return;

    let old = c.userdata.requested;
    let low = false;
    if (old && 'force' in old) {
        low = old.force;
    } else {
        let media =
            /** @type {HTMLVideoElement} */
            (document.getElementById('media-' + c.localId));
        if (!media) return;
        let w = media.scrollWidth;
        let h = media.scrollHeight;
        if (w && h && w * h <= 320 * 240) {
            low = true;
        }
    }

    if (low !== !!(old && old.low)) {
        if ('requested' in c.userdata) c.userdata.requested.low = low;
        else c.userdata.requested = { low: low };
        c.request(low ? requestlow : null);
    }
}

let reconsiderDownRateTimer = null;

/**
 * Schedules reconsiderDownRate() to be run later.  The delay avoids too
 * much recomputations when resizing the window.
 */
function scheduleReconsiderDownRate() {
    if (reconsiderDownRateTimer) return;
    reconsiderDownRateTimer = setTimeout(() => {
        reconsiderDownRateTimer = null;
        reconsiderDownRate();
    }, 200);
}

/**
 * setMedia adds a new media element corresponding to stream c.
 *
 * @param {Stream} c
 * @param {boolean} [mirror]
 *     - whether to mirror the video
 * @param {HTMLVideoElement} [video]
 *     - the video element to add.  If null, a new element with custom
 *       controls will be created.
 */
async function setMedia(c, mirror, video) {
    if (joinedRole() === 'buddyDevice') {
        let assignedTo = ownUserData().assignedTo;
        let videoReady =
            c.stream &&
            c.stream.getVideoTracks().some((t) => t.readyState === 'live');
        if (!c.up && (!assignedTo || c.source !== assignedTo || !videoReady))
            return;
    }

    let div = document.getElementById('peer-' + c.localId);
    if (!div) {
        div = document.createElement('div');
        div.id = 'peer-' + c.localId;
        div.classList.add('peer');
        let peersdiv = document.getElementById('peers');
        peersdiv.appendChild(div);
    }

    showHideMedia(c, div);
    if (
        joinedRole() === 'buddyDevice' &&
        c.source === ownUserData().assignedTo &&
        !c.up
    ) {
        // A paired remote's camera is the buddy-device UI, independent of
        // Galene's generic "display all peers" preference.
        div.classList.remove('peer-hidden');
        div.classList.add('peer-fullscreen');
    }
    if (joinedRole() === 'buddyDevice' && c.up && c.label === 'camera') {
        div.classList.remove('peer-hidden');
        if (ownUserData().assignedTo)
            div.classList.add('peer-buddy-preview');
    }

    let media =
        /** @type {HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    if (!media) {
        if (video) {
            media = video;
        } else {
            media = document.createElement('video');
            if (c.up) media.muted = true;
        }

        media.classList.add('media');
        media.autoplay = true;
        media.playsInline = true;
        media.id = 'media-' + c.localId;
        div.appendChild(media);
        addCustomControls(media, div, c, !!video);
    }

    if (mirror) media.classList.add('mirror');
    else media.classList.remove('mirror');

    if (!video && media.srcObject !== c.stream) media.srcObject = c.stream;
    // Assignment data and the first decoded video frame can arrive in
    // either order. Re-evaluate the label when this stream becomes usable.
    media.onloadedmetadata = () => {
        setLabel(c);
        resizePeers();
    };
    media.onplaying = () => setLabel(c);

    if (!c.up) {
        media.onfullscreenchange = function (e) {
            forceDownRate(c.id, document.fullscreenElement === media, false);
        };
    }

    let label = document.getElementById('label-' + c.localId);
    if (!label) {
        label = document.createElement('div');
        label.id = 'label-' + c.localId;
        label.classList.add('label');
        div.appendChild(label);
    }

    setLabel(c);
    setMediaStatus(c);

    showVideo();
    updateRoleView();
    resizePeers();
}

/**
 * @param {Stream} c
 * @param {HTMLElement} elt
 */
function showHideMedia(c, elt) {
    let display = c.up || getSettings().displayAll;
    if (!display && c.stream) {
        let tracks = c.stream.getTracks();
        for (let i = 0; i < tracks.length; i++) {
            let t = tracks[i];
            if (t.kind === 'video') {
                display = true;
                break;
            }
        }
    }
    if (display) elt.classList.remove('peer-hidden');
    else elt.classList.add('peer-hidden');
}

/**
 * resetMedia resets the source stream of the media element associated
 * with c.  This has the side-effect of resetting any frozen frames.
 *
 * @param {Stream} c
 */
function resetMedia(c) {
    let media =
        /** @type {HTMLVideoElement} */
        (document.getElementById('media-' + c.localId));
    if (!media) {
        console.error('Resetting unknown media element');
        return;
    }
    media.srcObject = media.srcObject;
}

/**
 * @param {Element} elt
 */
function cloneHTMLElement(elt) {
    if (!(elt instanceof HTMLElement))
        throw new Error('Unexpected element type');
    return /** @type{HTMLElement} */ (elt.cloneNode(true));
}

/**
 * @param {HTMLVideoElement} media
 * @param {HTMLElement} container
 * @param {Stream} c
 * @param {boolean} toponly
 */
function addCustomControls(media, container, c, toponly) {
    if (!toponly && !document.getElementById('controls-' + c.localId)) {
        media.controls = false;

        let template = document.getElementById(
            'videocontrols-template',
        ).firstElementChild;
        let controls = cloneHTMLElement(template);
        controls.id = 'controls-' + c.localId;

        let volume = getVideoButton(controls, 'volume');

        if (c.up && c.label === 'camera') {
            volume.remove();
        } else {
            setVolumeButton(
                media.muted,
                getVideoButton(controls, 'volume-mute'),
                getVideoButton(controls, 'volume-slider'),
            );
        }
        container.appendChild(controls);
    }

    if (c.up && !document.getElementById('topcontrols-' + c.localId)) {
        let toptemplate = document.getElementById(
            'topvideocontrols-template',
        ).firstElementChild;
        let topcontrols = cloneHTMLElement(toptemplate);
        topcontrols.id = 'topcontrols-' + c.localId;
        container.appendChild(topcontrols);
    }
    registerControlHandlers(c.localId, media, container);
}

/**
 * @param {HTMLElement} container
 * @param {string} name
 */
function getVideoButton(container, name) {
    return /** @type {HTMLElement} */ (
        container.getElementsByClassName(name)[0]
    );
}

/**
 * @param {boolean} muted
 * @param {HTMLElement} button
 * @param {HTMLElement} slider
 */
function setVolumeButton(muted, button, slider) {
    if (!muted) {
        button.classList.remove('fa-volume-mute');
        button.classList.add('fa-volume-up');
    } else {
        button.classList.remove('fa-volume-up');
        button.classList.add('fa-volume-mute');
    }

    if (!(slider instanceof HTMLInputElement))
        throw new Error("Couldn't find volume slider");
    slider.disabled = muted;
}

/**
 * @param {string} localId
 * @param {HTMLVideoElement} media
 * @param {HTMLElement} container
 */
function registerControlHandlers(localId, media, container) {
    let play = getVideoButton(container, 'video-play');
    if (play) {
        play.onclick = function (event) {
            event.preventDefault();
            media.play();
        };
    }

    let stop = getVideoButton(container, 'video-stop');
    if (stop) {
        stop.onclick = function (event) {
            event.preventDefault();
            try {
                let c = serverConnection.findByLocalId(localId);
                if (!c) throw new Error('Closing unknown stream');
                c.close();
            } catch (e) {
                console.error(e);
                displayError(e);
            }
        };
    }

    let volume = getVideoButton(container, 'volume');
    if (volume) {
        volume.onclick = function (event) {
            let target = /** @type{HTMLElement} */ (event.target);
            if (!target.classList.contains('volume-mute'))
                // if click on volume slider, do nothing
                return;
            event.preventDefault();
            media.muted = !media.muted;
            setVolumeButton(
                media.muted,
                target,
                getVideoButton(volume, 'volume-slider'),
            );
        };
        volume.oninput = function () {
            let slider =
                /** @type{HTMLInputElement} */
                (getVideoButton(volume, 'volume-slider'));
            media.volume = parseFloat(slider.value) / 100;
        };
    }

    let pip = getVideoButton(container, 'pip');
    if (pip) {
        if (HTMLVideoElement.prototype.requestPictureInPicture) {
            pip.onclick = function (e) {
                e.preventDefault();
                if (media.requestPictureInPicture) {
                    media.requestPictureInPicture();
                } else {
                    displayWarning('Picture in Picture not supported.');
                }
            };
        } else {
            pip.style.display = 'none';
        }
    }

    let fs = getVideoButton(container, 'fullscreen');
    if (fs) {
        if (
            HTMLVideoElement.prototype.requestFullscreen ||
            /** @ts-ignore */
            HTMLVideoElement.prototype.webkitRequestFullscreen
        ) {
            fs.onclick = function (e) {
                e.preventDefault();
                if (media.requestFullscreen) {
                    media.requestFullscreen();
                    /** @ts-ignore */
                } else if (media.webkitRequestFullscreen) {
                    /** @ts-ignore */
                    media.webkitRequestFullscreen();
                } else {
                    displayWarning('Full screen not supported!');
                }
            };
        } else {
            fs.style.display = 'none';
        }
    }
}

/**
 * @param {string} localId
 */
function delMedia(localId) {
    let mediadiv = document.getElementById('peers');
    let peer = document.getElementById('peer-' + localId);
    let media =
        /** @type{HTMLVideoElement} */
        (document.getElementById('media-' + localId));
    if (media) media.srcObject = null;
    if (peer && peer.parentElement === mediadiv) mediadiv.removeChild(peer);

    setButtonsVisibility();
    updateRoleView();
    resizePeers();
    hideVideo();
}

function removePeerElement(peer) {
    let media = peer.querySelector('video');
    if (media) media.srcObject = null;
    peer.remove();
}

/**
 * @param {Stream} c
 */
function setMediaStatus(c) {
    let state = c && c.pc && c.pc.iceConnectionState;
    let good = state === 'connected' || state === 'completed';

    let media = document.getElementById('media-' + c.localId);
    if (!media) {
        console.warn('Setting status of unknown media.');
        return;
    }
    if (good) {
        media.classList.remove('media-failed');
        if (c.userdata.play) {
            if (media instanceof HTMLMediaElement)
                media.play().catch((e) => {
                    console.error(e);
                    displayError(e);
                });
            delete c.userdata.play;
        }
    } else {
        media.classList.add('media-failed');
    }

    if (!c.up && state === 'failed') {
        let from = c.username
            ? `from user ${c.username}`
            : 'from anonymous user';
        displayWarning(`Cannot receive media ${from}, still trying...`);
    }
}

/**
 * @param {Stream} c
 * @param {string} [fallback]
 */
function setLabel(c, fallback) {
    let label = document.getElementById('label-' + c.localId);
    if (!label) return;
    let l = c.username;
    let role = joinedRole();
    let ownData = ownUserData();
    if (c.up && (role === 'leader' || role === 'remote')) {
        l = (serverConnection.username || l || 'You') + ' (you)';
    } else if (
        !c.up &&
        role === 'remote' &&
        ownData.assignedTo &&
        c.source === ownData.assignedTo
    ) {
        l = (c.username || 'Buddy device') + ' (your buddy)';
    }
    if (l) {
        label.textContent = l;
        label.classList.remove('label-fallback');
    } else if (fallback) {
        label.textContent = fallback;
        label.classList.add('label-fallback');
    } else {
        label.textContent = '';
        label.classList.remove('label-fallback');
    }
}

function resizePeers() {
    // Window resize can call this method too early
    if (!serverConnection) return;
    let peers = document.getElementById('peers');
    if (joinedRole() === 'buddyDevice') {
        peers.style['grid-template-columns'] = '1fr';
        peers.style['grid-template-rows'] = '1fr';
        let media = peers.querySelector('.peer-fullscreen .media');
        if (media instanceof HTMLMediaElement)
            media.style.removeProperty('max-height');
        return;
    }
    for (let peer of peers.children) {
        peer.style.gridRow = '';
        peer.style.gridColumn = '';
        for (let media of peer.querySelectorAll('video.media')) {
            media.style.removeProperty('height');
            media.style.removeProperty('max-height');
            media.style.removeProperty('padding-bottom');
            media.style.removeProperty('object-fit');
        }
    }
    let ownData = ownUserData();
    let priorityPeer =
        joinedRole() === 'remote' && ownData.assignedTo
            ? peers.querySelector('.peer-buddy-priority:not(.peer-hidden)')
            : null;
    let priorityVideo = priorityPeer?.querySelector('video.media');
    if (
        priorityVideo instanceof HTMLVideoElement &&
        priorityVideo.videoWidth > 0 &&
        priorityVideo.videoHeight > 0
    ) {
        let visiblePeers = Array.from(
            peers.querySelectorAll('.peer:not(.peer-hidden)'),
        );
        let otherPeers = visiblePeers.filter((peer) => peer !== priorityPeer);
        if (otherPeers.length > 0) {
            let landscape = priorityVideo.videoWidth >= priorityVideo.videoHeight;
            for (let peer of visiblePeers) {
                peer.style.gridRow = '';
                peer.style.gridColumn = '';
                for (let media of peer.querySelectorAll('video.media')) {
                    media.style.maxHeight = 'none';
                    media.style.paddingBottom = '0';
                    media.style.height = '100%';
                    media.style.objectFit = 'contain';
                }
            }
            if (landscape) {
                let columns = Math.min(3, otherPeers.length);
                let rows = Math.ceil(otherPeers.length / columns);
                peers.style.gridTemplateColumns =
                    `repeat(${columns}, minmax(0, 1fr))`;
                peers.style.gridTemplateRows =
                    `minmax(0, 2fr) repeat(${rows}, minmax(0, 1fr))`;
                priorityPeer.style.gridColumn = '1 / -1';
                priorityPeer.style.gridRow = '1';
                otherPeers.forEach((peer) => {
                    peer.style.gridColumn = 'auto';
                    peer.style.gridRow = 'auto';
                });
            } else {
                peers.style.gridTemplateColumns =
                    'minmax(0, 2fr) minmax(0, 1fr)';
                peers.style.gridTemplateRows =
                    `repeat(${otherPeers.length}, minmax(0, 1fr))`;
                priorityPeer.style.gridColumn = '1';
                priorityPeer.style.gridRow = `1 / span ${otherPeers.length}`;
                otherPeers.forEach((peer, index) => {
                    peer.style.gridColumn = '2';
                    peer.style.gridRow = String(index + 1);
                });
            }
            return;
        }
    }
    peers.style.gridTemplateColumns = '';
    peers.style.gridTemplateRows = '';
    for (let peer of peers.children) {
        peer.style.gridRow = '';
        peer.style.gridColumn = '';
    }
    let count =
        Object.keys(serverConnection.up).length +
        Object.keys(serverConnection.down).length;
    let landscapeVideos = Array.from(
        peers.querySelectorAll('.peer:not(.peer-hidden) video.media'),
    );
    let stackLandscapeVideos =
        isMobileLayout() &&
        landscapeVideos.length > 1 &&
        landscapeVideos.every(
            (media) =>
                media.videoWidth > 0 &&
                media.videoHeight > 0 &&
                media.videoWidth > media.videoHeight,
        );
    let columns = stackLandscapeVideos ? 1 : Math.ceil(Math.sqrt(count));
    if (!count)
        // No video, nothing to resize.
        return;
    let container = document.getElementById('video-container');
    // Peers div has total padding of 40px, we remove 40 on offsetHeight
    // Grid has row-gap of 5px
    let rows = Math.ceil(count / columns);
    let margins = (rows - 1) * 5 + 40;

    if (stackLandscapeVideos) {
        peers.style['grid-template-columns'] = 'repeat(1, minmax(0, 1fr))';
    } else if (count <= 2 && container.offsetHeight > container.offsetWidth) {
        peers.style['grid-template-columns'] = 'repeat(1, 1fr)';
        rows = count;
    } else {
        peers.style['grid-template-columns'] = `repeat(${columns}, 1fr)`;
    }
    if (count === 1) return;
    let max_video_height = (peers.offsetHeight - margins) / rows;
    let media_list = peers.querySelectorAll('.media');
    for (let i = 0; i < media_list.length; i++) {
        let media = media_list[i];
        if (!(media instanceof HTMLMediaElement)) {
            console.warn('Unexpected media');
            continue;
        }
        media.style['max-height'] = max_video_height + 'px';
    }
}

/**
 * Lexicographic order, with case differences secondary.
 * @param{string} a
 * @param{string} b
 */
function stringCompare(a, b) {
    let la = a.toLowerCase();
    let lb = b.toLowerCase();
    if (la < lb) return -1;
    else if (la > lb) return +1;
    else if (a < b) return -1;
    else if (a > b) return +1;
    return 0;
}

/**
 * @param {string} v
 */
function dateFromInput(v) {
    let d = new Date(v);
    if (d.toString() === 'Invalid Date') throw new Error('Invalid date');
    return d;
}

/**
 * @param {Date} d
 */
function dateToInput(d) {
    let dd = new Date(d);
    dd.setMinutes(dd.getMinutes() - dd.getTimezoneOffset());
    return dd.toISOString().slice(0, -1);
}

function inviteMenu() {
    let d =
        /** @type {HTMLDialogElement} */
        (document.getElementById('invite-dialog'));
    if (!('HTMLDialogElement' in window) || !d.showModal) {
        displayError("This browser doesn't support modal dialogs");
        return;
    }
    d.returnValue = '';
    let c = getButtonElement('invite-cancel');
    c.onclick = function (e) {
        d.close('cancel');
    };
    let u = getInputElement('invite-username');
    u.value = '';
    let now = new Date();
    now.setMilliseconds(0);
    now.setSeconds(0);
    let nb = getInputElement('invite-not-before');
    nb.min = dateToInput(now);
    let ex = getInputElement('invite-expires');
    let expires = new Date(now);
    expires.setDate(expires.getDate() + 2);
    ex.min = dateToInput(now);
    ex.value = dateToInput(expires);
    d.showModal();
}

document.getElementById('invite-dialog').onclose = function (e) {
    if (!(this instanceof HTMLDialogElement))
        throw new Error('Unexpected type for this');
    let dialog = /** @type {HTMLDialogElement} */ (this);
    if (dialog.returnValue !== 'invite') return;
    let u = getInputElement('invite-username');
    let username = u.value.trim() || null;
    let nb = getInputElement('invite-not-before');
    let notBefore = null;
    if (nb.value) {
        try {
            notBefore = dateFromInput(nb.value);
        } catch (e) {
            displayError(`Couldn't parse ${nb.value}: ${e.message}`);
            return;
        }
    }
    let ex = getInputElement('invite-expires');
    let expires = null;
    if (ex.value) {
        try {
            expires = dateFromInput(ex.value);
        } catch (e) {
            displayError(`Couldn't parse ${ex.value}: ${e.message}`);
            return;
        }
    }
    let template = {};
    if (username) template.username = username;
    if (notBefore) template['not-before'] = notBefore;
    if (expires) template.expires = expires;
    makeToken(template);
};

/**
 * @param {HTMLElement} elt
 */
function userMenu(elt) {
    if (!elt.id.startsWith('user-'))
        throw new Error('Unexpected id for user menu');
    let id = elt.id.slice('user-'.length);
    let user = serverConnection.users[id];
    if (!user) throw new Error("Couldn't find user");
    let items = [];
    if (id === serverConnection.id) {
        let mydata = serverConnection.users[serverConnection.id].data;
        if (mydata['raisehand'])
            items.push({
                label: 'Unraise hand',
                onClick: () => {
                    serverConnection.userAction(
                        'setdata',
                        serverConnection.id,
                        { raisehand: null },
                    );
                },
            });
        else
            items.push({
                label: 'Raise hand',
                onClick: () => {
                    serverConnection.userAction(
                        'setdata',
                        serverConnection.id,
                        { raisehand: true },
                    );
                },
            });
        if (
            serverConnection.version !== '1' &&
            serverConnection.permissions.indexOf('token') >= 0
        ) {
            items.push({
                label: 'Invite user',
                onClick: () => {
                    inviteMenu();
                },
            });
        }
        if (serverConnection.permissions.indexOf('present') >= 0 && canFile())
            items.push({ label: 'Broadcast file', onClick: presentFile });
        items.push({ label: 'Restart media', onClick: renegotiateStreams });
    } else {
        items.push({
            label: 'Send file',
            onClick: () => {
                sendFile(id);
            },
        });
        if (serverConnection.permissions.indexOf('op') >= 0) {
            items.push({ type: 'seperator' }); // sic
            if (user.permissions.indexOf('present') >= 0)
                items.push({
                    label: 'Forbid presenting',
                    onClick: () => {
                        serverConnection.userAction('unpresent', id);
                    },
                });
            else
                items.push({
                    label: 'Allow presenting',
                    onClick: () => {
                        serverConnection.userAction('present', id);
                    },
                });
            items.push({
                label: 'Mute',
                onClick: () => {
                    serverConnection.userMessage('mute', id);
                },
            });
            items.push({
                label: 'Kick out',
                onClick: () => {
                    serverConnection.userAction('kick', id);
                },
            });
            items.push({
                label: 'Identify',
                onClick: () => {
                    serverConnection.userAction('identify', id);
                },
            });
        }
    }
    /** @ts-ignore */
    new Contextual({
        items: items,
    });
}

/**
 * @param {string} id
 * @param {user} userinfo
 */
function addUser(id, userinfo) {
    let div = document.getElementById('users');
    let user = document.createElement('div');
    user.id = 'user-' + id;
    user.classList.add('user-p');
    setUserStatus(id, user, userinfo);
    user.addEventListener('click', function (e) {
        let elt = e.currentTarget;
        if (!elt || !(elt instanceof HTMLElement))
            throw new Error("Couldn't find user div");
        userMenu(elt);
    });

    let us = div.children;

    if (id === serverConnection.id) {
        if (us.length === 0) div.appendChild(user);
        else div.insertBefore(user, us[0]);
        return;
    }

    if (userinfo.username) {
        for (let i = 0; i < us.length; i++) {
            let child = us[i];
            let childid = child.id.slice('user-'.length);
            if (childid === serverConnection.id) continue;
            let childuser = serverConnection.users[childid] || null;
            let childname = (childuser && childuser.username) || null;
            if (!childname || stringCompare(childname, userinfo.username) > 0) {
                div.insertBefore(user, child);
                return;
            }
        }
    }

    div.appendChild(user);
}

/**
 * @param {string} id
 * @param {user} userinfo
 */
function changeUser(id, userinfo) {
    let elt = document.getElementById('user-' + id);
    if (!elt) {
        addUser(id, userinfo);
        return;
    }
    setUserStatus(id, elt, userinfo);
}

/**
 * @param {string} id
 * @param {HTMLElement} elt
 * @param {user} userinfo
 */
function setUserStatus(id, elt, userinfo) {
    elt.textContent = userinfo.username ? userinfo.username : '(anon)';
    if (userinfo.data.raisehand) elt.classList.add('user-status-raisehand');
    else elt.classList.remove('user-status-raisehand');

    let microphone = false,
        camera = false;
    for (let label in userinfo.streams) {
        for (let kind in userinfo.streams[label]) {
            if (kind === 'audio') microphone = true;
            else camera = true;
        }
    }
    if (camera) {
        elt.classList.remove('user-status-microphone');
        elt.classList.add('user-status-camera');
    } else if (microphone) {
        elt.classList.add('user-status-microphone');
        elt.classList.remove('user-status-camera');
    } else {
        elt.classList.remove('user-status-microphone');
        elt.classList.remove('user-status-camera');
    }
}

/**
 * @param {string} id
 */
function delUser(id) {
    let div = document.getElementById('users');
    let user = document.getElementById('user-' + id);
    div.removeChild(user);
}

/**
 * @param {string} id
 * @param {string} kind
 */
function gotUser(id, kind) {
    switch (kind) {
        case 'add':
            addUser(id, serverConnection.users[id]);
            knownAudioRoutes.set(id, audioRouteFor(serverConnection.users[id]));
            if (Object.keys(serverConnection.users).length === 3)
                reconsiderSendParameters();
            break;
        case 'delete':
            delUser(id);
            knownAudioRoutes.delete(id);
            if (Object.keys(serverConnection.users).length < 3)
                scheduleReconsiderParameters();
            break;
        case 'change':
            {
                let user = serverConnection.users[id];
                let route = audioRouteFor(user);
                let routeChanged =
                    knownAudioRoutes.has(id) &&
                    knownAudioRoutes.get(id) !== route;
                knownAudioRoutes.set(id, route);
                changeUser(id, user);
                if (routeChanged) notifyLeaderOfAudioRoute(id, user);
            }
            break;
        default:
            console.warn('Unknown user kind', kind);
            break;
    }
    refreshPeerLabels();
    updateRoleView();
    if (id === serverConnection.id && joinedSuccessfully) {
        autoPresentForRole();
    }
}

function displayUsername() {
    document.getElementById('userspan').textContent = serverConnection.username;
    let op = serverConnection.permissions.indexOf('op') >= 0;
    let present = serverConnection.permissions.indexOf('present') >= 0;
    let text = '';
    if (op && present) text = '(op, presenter)';
    else if (op) text = 'operator';
    else if (present) text = 'presenter';
    document.getElementById('permspan').textContent = text;
}

let presentRequested = null;

/**
 * @param {string} s
 */
function capitalise(s) {
    if (s.length <= 0) return s;
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * @param {string} title
 */
function setTitle(title) {
    function set(title) {
        document.title = title;
        document.getElementById('title').textContent = title;
    }
    if (title) set(title);
    else set('Galène');
}

/**
 * Under Safari, we request access to the camera at startup in order to
 * enable autoplay.  The camera stream is stored in safariStream.
 *
 * @type {MediaStream}
 */
let safariStream = null;

async function openSafariStream() {
    if (!isSafari()) return;

    if (!safariStream)
        safariStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
        });
}

async function closeSafariStream() {
    if (!safariStream) return;
    stopStream(safariStream);
    safariStream = null;
}

/**
 * @this {ServerConnection}
 * @param {string} kind
 * @param {string} group
 * @param {Array<string>} perms
 * @param {Record<string,any>} status
 * @param {Record<string,any>} data
 * @param {string} error
 * @param {string} message
 */
async function gotJoined(
    kind,
    group,
    perms,
    status,
    data,
    error,
    message,
    resumeToken,
) {
    let present = presentRequested;
    presentRequested = null;

    switch (kind) {
        case 'fail':
            autoPresentAttempted = false;
            joinedSuccessfully = false;
            if (resumeAttemptTicket) {
                clearResumeTicket();
                resumeAttemptTicket = null;
                setVisibility('login-container', true);
                getInputElement('username').focus();
            }
            if (probingState === 'probing' && error === 'need-username') {
                probingState = 'need-username';
                setVisibility('passwordform', false);
            } else {
                token = null;
                displayError('The server said: ' + message);
            }
            closeSafariStream();
            this.close();
            setButtonsVisibility();
            return;
        case 'redirect':
            closeSafariStream();
            this.close();
            token = null;
            document.location.href = message;
            return;
        case 'leave': {
            autoPresentAttempted = false;
            joinedSuccessfully = false;
            let socketClosed =
                this.socket && this.socket.readyState === WebSocket.CLOSED;
            if (!socketClosed) clearResumeTicket();
            resumeAttemptTicket = null;
            closeSafariStream();
            this.close();
            setVisibility('login-container', true);
            setButtonsVisibility();
            setChangePassword(null);
            return;
        }
        case 'join':
        case 'change':
            if (probingState === 'probing') {
                probingState = 'success';
                setVisibility('userform', false);
                setVisibility('passwordform', false);
                closeSafariStream();
                this.close();
                setButtonsVisibility();
                return;
            } else {
                token = null;
            }
            if (resumeToken) {
                try {
                    sessionStorage.setItem(resumeStorageKey(), resumeToken);
                } catch (e) {
                    console.warn('Could not save meeting resume ticket:', e);
                }
            }
            resumeAttemptTicket = null;
            resumeReconnectAttempt = 0;
            if (resumeReconnectTimer) {
                clearTimeout(resumeReconnectTimer);
                resumeReconnectTimer = null;
            }
            // don't discard endPoint and friends
            for (let key in status) groupStatus[key] = status[key];
            setTitle((status && status.displayName) || capitalise(group));
            displayUsername();
            setButtonsVisibility();
            updateRoleView();
            joinedSuccessfully = false;
            setChangePassword(
                pwAuth &&
                !!groupStatus.canChangePassword &&
                serverConnection.username,
            );
            openSafariStream();
            if (kind === 'change') {
                joinedSuccessfully = true;
                autoPresentForRole();
                return;
            }
            break;
        default:
            token = null;
            displayError('Unknown join message');
            closeSafariStream();
            this.close();
            return;
    }

    if (status.locked) displayWarning('This group is locked');

    if (typeof RTCPeerConnection === 'undefined')
        displayWarning("This browser doesn't support WebRTC");
    else this.request(mapRequest(getSettings().request));

    if (
        'mediaDevices' in navigator &&
        'getUserMedia' in navigator.mediaDevices &&
        serverConnection.permissions.indexOf('present') >= 0 &&
        !findUpMedia('camera')
    ) {
        if (present) {
            if (present === 'mike') updateSettings({ video: '' });
            else if (present === 'both') delSetting('video');
            reflectSettings();

            let button = getButtonElement('presentbutton');
            button.disabled = true;
            try {
                await addLocalMedia();
            } finally {
                button.disabled = false;
            }
        } else {
            displayMessage('Press Enable to enable your camera or microphone');
        }
    }
    joinedSuccessfully = true;
    if (!present) autoPresentForRole();
}

/**
 * @param {TransferredFile} f
 */
function gotFileTransfer(f) {
    f.onevent = gotFileTransferEvent;
    let p = document.createElement('p');
    if (f.up)
        p.textContent =
            `We have offered to send a file called "${f.name}" ` +
            `to user ${f.username}.`;
    else
        p.textContent =
            `User ${f.username} offered to send us a file ` +
            `called "${f.name}" of size ${f.size}.`;
    let bno = null,
        byes = null;
    if (!f.up) {
        byes = document.createElement('button');
        byes.textContent = 'Accept';
        byes.onclick = function (e) {
            f.receive();
        };
        byes.id = 'byes-' + f.fullid();
    }
    bno = document.createElement('button');
    bno.textContent = f.up ? 'Cancel' : 'Reject';
    bno.onclick = function (e) {
        f.cancel();
    };
    bno.id = 'bno-' + f.fullid();
    let status = document.createElement('span');
    status.id = 'status-' + f.fullid();
    if (!f.up) {
        status.textContent =
            '(Choosing "Accept" will disclose your IP address.)';
    }
    let statusp = document.createElement('p');
    statusp.id = 'statusp-' + f.fullid();
    statusp.appendChild(status);
    let div = document.createElement('div');
    div.id = 'file-' + f.fullid();
    div.appendChild(p);
    if (byes) div.appendChild(byes);
    if (bno) div.appendChild(bno);
    div.appendChild(statusp);
    div.classList.add('message');
    div.classList.add('message-private');
    div.classList.add('message-row');
    let box = document.getElementById('box');
    box.appendChild(div);
    return div;
}

/**
 * @param {TransferredFile} f
 * @param {string} status
 * @param {number} [value]
 */
function setFileStatus(f, status, value) {
    let statuselt = document.getElementById('status-' + f.fullid());
    if (!statuselt) throw new Error("Couldn't find statusp");
    statuselt.textContent = status;
    if (value) {
        let progress = document.getElementById('progress-' + f.fullid());
        if (!progress || !(progress instanceof HTMLProgressElement))
            throw new Error("Couldn't find progress element");
        progress.value = value;
        let label = document.getElementById('progresstext-' + f.fullid());
        let percent = Math.round((100 * value) / progress.max);
        label.textContent = `${percent}%`;
    }
}

/**
 * @param {TransferredFile} f
 * @param {number} [max]
 */
function createFileProgress(f, max) {
    let statusp = document.getElementById('statusp-' + f.fullid());
    if (!statusp) throw new Error("Couldn't find status div");
    /** @type HTMLProgressElement */
    let progress = document.createElement('progress');
    progress.id = 'progress-' + f.fullid();
    progress.classList.add('file-progress');
    progress.max = max;
    progress.value = 0;
    statusp.appendChild(progress);
    let progresstext = document.createElement('span');
    progresstext.id = 'progresstext-' + f.fullid();
    progresstext.textContent = '0%';
    statusp.appendChild(progresstext);
}

/**
 * @param {TransferredFile} f
 * @param {boolean} delyes
 * @param {boolean} delno
 * @param {boolean} [delprogress]
 */
function delFileStatusButtons(f, delyes, delno, delprogress) {
    let div = document.getElementById('file-' + f.fullid());
    if (!div) throw new Error("Couldn't find file div");
    if (delyes) {
        let byes = document.getElementById('byes-' + f.fullid());
        if (byes) div.removeChild(byes);
    }
    if (delno) {
        let bno = document.getElementById('bno-' + f.fullid());
        if (bno) div.removeChild(bno);
    }
    if (delprogress) {
        let statusp = document.getElementById('statusp-' + f.fullid());
        let progress = document.getElementById('progress-' + f.fullid());
        let progresstext = document.getElementById(
            'progresstext-' + f.fullid(),
        );
        if (progress) statusp.removeChild(progress);
        if (progresstext) statusp.removeChild(progresstext);
    }
}

/**
 * @this {TransferredFile}
 * @param {string} state
 * @param {any} [data]
 */
function gotFileTransferEvent(state, data) {
    let f = this;
    switch (state) {
        case 'inviting':
            break;
        case 'connecting':
            delFileStatusButtons(f, true, false);
            setFileStatus(f, 'Connecting...');
            createFileProgress(f, f.size);
            break;
        case 'connected':
            setFileStatus(f, f.up ? 'Sending...' : 'Receiving...', f.datalen);
            break;
        case 'done':
            delFileStatusButtons(f, true, true, true);
            setFileStatus(f, 'Done.');
            if (!f.up) {
                let url = URL.createObjectURL(data);
                let a = document.createElement('a');
                a.href = url;
                a.textContent = f.name;
                a.download = f.name;
                a.type = f.mimetype;
                a.click();
                URL.revokeObjectURL(url);
            }
            break;
        case 'cancelled':
            delFileStatusButtons(f, true, true, true);
            if (data) setFileStatus(f, `Cancelled: ${data.toString()}.`);
            else setFileStatus(f, 'Cancelled.');
            break;
        case 'closed':
            break;
        default:
            console.error(`Unexpected state "${state}"`);
            f.cancel(`unexpected state "${state}" (this shouldn't happen)`);
            break;
    }
}

/**
 * @param {string} id
 * @param {string} dest
 * @param {string} username
 * @param {Date} time
 * @param {boolean} privileged
 * @param {string} kind
 * @param {string} error
 * @param {any} message
 */
function gotUserMessage(
    id,
    dest,
    username,
    time,
    privileged,
    kind,
    error,
    message,
) {
    switch (kind) {
        case 'kicked':
        case 'error':
        case 'warning':
        case 'info': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            let from = id ? username || 'Anonymous' : 'The Server';
            displayError(`${from} said: ${message}`, kind);
            break;
        }
        case 'openUrl': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            // Browsers block window.open() unless it is triggered by a user
            // gesture. Use a normal link so the user can open it with a click.
            // Toastify positions itself by setting inline styles, which this
            // page's Content-Security-Policy blocks; the CSS class positions
            // this notice without inline styles.
            let toast = document.getElementById('assignment-toast');
            if (!toast) {
                toast = document.createElement('div');
                toast.id = 'assignment-toast';
                toast.className = 'assignment-toast';
                toast.setAttribute('role', 'status');

                let link = document.createElement('a');
                link.id = 'assignment-toast-link';
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                toast.appendChild(link);

                let close = document.createElement('button');
                close.type = 'button';
                close.className = 'assignment-toast-close';
                close.setAttribute('aria-label', 'Dismiss assignment link');
                close.textContent = '×';
                close.addEventListener('click', () => toast.remove());
                toast.appendChild(close);
                document.body.appendChild(toast);
            }
            let link = document.getElementById('assignment-toast-link');
            if (link instanceof HTMLAnchorElement) {
                link.href = String(message);
                link.textContent = 'Tap here to join the assignment';
            }
            break;
        }
        case 'mute': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            setLocalMute(true, true);
            let by = username ? ' by ' + username : '';
            displayWarning(`You have been muted${by}`);
            break;
        }
        case 'token': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            if (error) {
                displayError(`Token operation failed: ${message}`);
                return;
            }
            if (typeof message !== 'object') {
                displayError('Unexpected type for token');
                return;
            }
            let f = formatToken(message, false);
            localMessage(f[0] + ': ' + f[1]);
            if ('share' in navigator) {
                try {
                    navigator.share({
                        title: `Invitation to Galene group ${message.group}`,
                        text: f[0],
                        url: f[1],
                    });
                } catch (e) {
                    console.warn('Share failed', e);
                }
            }
            break;
        }
        case 'tokenlist': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            if (error) {
                displayError(`Token operation failed: ${message}`);
                return;
            }
            let s = '';
            for (let i = 0; i < message.length; i++) {
                let f = formatToken(message[i], true);
                s = s + f[0] + ': ' + f[1] + '\n';
            }
            localMessage(s);
            break;
        }
        case 'userinfo': {
            if (!privileged) {
                console.error(`Got unprivileged message of kind ${kind}`);
                return;
            }
            let u = message.username
                ? 'username ' + message.username
                : 'unknown username';
            let a = message.address
                ? 'address ' + message.address
                : 'unknown address';
            localMessage(`User ${message.id} has ${u} and ${a}.`);
            break;
        }
        case 'buzz': {
            // Not privileged: any participant may send it, so only accept
            // it from our assigned remote.  The server rejects messages
            // whose source isn't the sender's own id, so id is trustworthy.
            if (joinedRole() !== 'buddyDevice') return;
            let assignedTo = ownUserData().assignedTo;
            if (!assignedTo || id !== assignedTo) {
                console.warn(`Ignoring buzz from ${id}`);
                return;
            }
            gotBuzz();
            break;
        }
        default:
            console.warn(`Got unknown user message ${kind}`);
            break;
    }
}

/**
 * @param {Object} token
 * @param {boolean} [details]
 */
function formatToken(token, details) {
    let url = new URL(window.location.href);
    let params = new URLSearchParams();
    params.append('token', token.token);
    url.search = params.toString();
    let foruser = '',
        by = '',
        togroup = '';
    if (token.username) foruser = ` for user ${token.username}`;
    if (details) {
        if (token.issuedBy) by = ' issued by ' + token.issuedBy;
        if (token.issuedAt) {
            if (by === '')
                by = ' issued at ' + new Date(token.issuedAt).toLocaleString();
            else by = by + ' at ' + new Date(token.issuedAt).toLocaleString();
        }
    } else {
        if (token.group) togroup = ' to group ' + token.group;
    }
    let since = '';
    if (token['not-before'])
        since = ` since ${new Date(token['not-before']).toLocaleString()}`;
    /** @type{Date} */
    let expires = null;
    let until = '';
    if (token.expires) {
        expires = new Date(token.expires);
        until = ` until ${expires.toLocaleString()}`;
    }
    return [
        expires && expires >= new Date()
            ? `Invitation${foruser}${togroup}${by} valid${since}${until}`
            : `Expired invitation${foruser}${togroup}${by}`,
        url.toString(),
    ];
}

/**
 * @param {string|HTMLElement} message
 */
function setCaption(message) {
    let container = document.getElementById('captions-container');
    let captions = document.getElementById('captions');
    if (!message) {
        captions.replaceChildren();
        container.classList.add('invisible');
    } else {
        if (message instanceof HTMLElement) captions.replaceChildren(message);
        else captions.textContent = message;
        container.classList.remove('invisible');
    }
}

let captionsTimer = null;

/**
 * @param {string|HTMLElement} message
 */
function displayCaption(message) {
    if (captionsTimer !== null) {
        clearTimeout(captionsTimer);
        captionsTimer = null;
    }
    setCaption(message);
    captionsTimer = setTimeout(() => setCaption(null), 3000);
}

/**
 * @param {string|HTMLElement} message
 */
function localMessage(message) {
    displayMessage(message);
}

/**
 * A command known to the command-line parser.
 *
 * @typedef {Object} command
 * @property {string} [parameters]
 *     - A user-readable list of parameters.
 * @property {string} [description]
 *     - A user-readable description, null if undocumented.
 * @property {() => string} [predicate]
 *     - Returns null if the command is available.
 * @property {(c: string, r: string) => void} f
 */

/**
 * The set of commands known to the command-line parser.
 *
 * @type {Object.<string,command>}
 */
let commands = {};

function operatorPredicate() {
    if (
        serverConnection &&
        serverConnection.permissions &&
        serverConnection.permissions.indexOf('op') >= 0
    )
        return null;
    return 'You are not an operator';
}

function recordingPredicate() {
    if (
        serverConnection &&
        serverConnection.permissions &&
        serverConnection.permissions.indexOf('record') >= 0
    )
        return null;
    return 'You are not allowed to record';
}

commands.help = {
    description: 'display this help',
    f: (c, r) => {
        /** @type {string[]} */
        let cs = [];
        for (let cmd in commands) {
            let c = commands[cmd];
            if (!c.description) continue;
            if (c.predicate && c.predicate()) continue;
            cs.push(
                `/${cmd}${c.parameters ? ' ' + c.parameters : ''}: ${c.description}`,
            );
        }
        localMessage(cs.sort().join('\n'));
    },
};

commands.me = {
    f: (c, r) => {
        // handled as a special case
        throw new Error("this shouldn't happen");
    },
};

commands.set = {
    f: (c, r) => {
        if (!r) {
            let settings = getSettings();
            let s = '';
            for (let key in settings)
                s = s + `${key}: ${JSON.stringify(settings[key])}\n`;
            localMessage(s);
            return;
        }
        let p = parseCommand(r);
        let value;
        if (p[1]) {
            value = JSON.parse(p[1]);
        } else {
            value = true;
        }
        updateSetting(p[0], value);
        reflectSettings();
    },
};

commands.unset = {
    f: (c, r) => {
        delSetting(r.trim());
        return;
    },
};

commands.leave = {
    description: 'leave group',
    f: (c, r) => {
        if (!serverConnection) throw new Error('Not connected');
        serverConnection.leave(serverConnection.group);
    },
};

commands.lock = {
    predicate: operatorPredicate,
    description: 'lock this group',
    parameters: '[message]',
    f: (c, r) => {
        serverConnection.groupAction('lock', r);
    },
};

commands.unlock = {
    predicate: operatorPredicate,
    description: 'unlock this group, revert the effect of /lock',
    f: (c, r) => {
        serverConnection.groupAction('unlock');
    },
};

commands.record = {
    predicate: recordingPredicate,
    description: 'start recording',
    f: (c, r) => {
        serverConnection.groupAction('record');
    },
};

commands.unrecord = {
    predicate: recordingPredicate,
    description: 'stop recording',
    f: (c, r) => {
        serverConnection.groupAction('unrecord');
    },
};

commands.subgroups = {
    predicate: operatorPredicate,
    description: 'list subgroups',
    f: (c, r) => {
        serverConnection.groupAction('subgroups');
    },
};

/**
 * @type {Record<string,number>}
 */
const units = {
    s: 1000,
    min: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    mon: 31 * 24 * 60 * 60 * 1000,
    yr: 365 * 24 * 60 * 60 * 1000,
};

/**
 * @param {string} s
 * @returns {Date|number}
 */
function parseExpiration(s) {
    if (!s) return null;
    let re = /^([0-9]+)(s|min|h|d|mon|yr)$/;
    let e = re.exec(s);
    if (e) {
        let unit = units[e[2]];
        if (!unit) throw new Error(`Couldn't find unit ${e[2]}`);
        return parseInt(e[1]) * unit;
    }
    let d = new Date(s);
    if (d.toString() === 'Invalid Date')
        throw new Error("Couldn't parse expiration date");
    return d;
}

function makeTokenPredicate() {
    return serverConnection.permissions.indexOf('token') < 0
        ? "You don't have permission to create tokens"
        : null;
}

function editTokenPredicate() {
    return serverConnection.permissions.indexOf('token') < 0 ||
        serverConnection.permissions.indexOf('op') < 0
        ? "You don't have permission to edit or list tokens"
        : null;
}

/**
 * @param {Object} [template]
 */
function makeToken(template) {
    if (!template) template = {};
    let v = {
        group: group,
    };
    if ('username' in template) v.username = template.username;
    if ('expires' in template) v.expires = template.expires;
    else v.expires = units.d;
    if ('not-before' in template) v['not-before'] = template['not-before'];
    if ('permissions' in template) v.permissions = template.permissions;
    else {
        v.permissions = [];
        if (serverConnection.permissions.indexOf('present') >= 0)
            v.permissions.push('present');
        if (serverConnection.permissions.indexOf('message') >= 0)
            v.permissions.push('message');
    }
    serverConnection.groupAction('maketoken', v);
}

commands.invite = {
    predicate: makeTokenPredicate,
    description: 'create an invitation link',
    parameters: '[username] [expiration]',
    f: (c, r) => {
        let p = parseCommand(r);
        let template = {};
        if (p[0]) template.username = p[0];
        let expires = parseExpiration(p[1]);
        if (expires) template.expires = expires;
        makeToken(template);
    },
};

/**
 * @param {string} t
 */
function parseToken(t) {
    let m = /^https?:\/\/.*?token=([^?]+)/.exec(t);
    if (m) {
        return m[1];
    } else if (!/^https?:\/\//.exec(t)) {
        return t;
    } else {
        throw new Error("Couldn't parse link");
    }
}

commands.reinvite = {
    predicate: editTokenPredicate,
    description: 'extend an invitation link',
    parameters: 'link [expiration]',
    f: (c, r) => {
        let p = parseCommand(r);
        let v = {};
        v.token = parseToken(p[0]);
        if (p[1]) v.expires = parseExpiration(p[1]);
        else v.expires = units.d;
        serverConnection.groupAction('edittoken', v);
    },
};

commands.revoke = {
    predicate: editTokenPredicate,
    description: 'revoke an invitation link',
    parameters: 'link',
    f: (c, r) => {
        let token = parseToken(r);
        serverConnection.groupAction('edittoken', {
            token: token,
            expires: -units.s,
        });
    },
};

commands.listtokens = {
    predicate: editTokenPredicate,
    description: 'list invitation links',
    f: (c, r) => {
        serverConnection.groupAction('listtokens');
    },
};

function renegotiateStreams() {
    for (let id in serverConnection.up) serverConnection.up[id].restartIce();
    for (let id in serverConnection.down)
        serverConnection.down[id].restartIce();
}

commands.renegotiate = {
    description: 'renegotiate media streams',
    f: (c, r) => {
        renegotiateStreams();
    },
};

commands.replace = {
    f: (c, r) => {
        replaceUpStreams(null);
    },
};

commands.sharescreen = {
    description: 'start a screen share',
    f: (c, r) => {
        addShareMedia();
    },
};

commands.unsharescreen = {
    description: 'stop screen share',
    f: (c, r) => {
        closeUpMedia('screenshare');
    },
};

/**
 * parseCommand splits a string into two space-separated parts.  The first
 * part may be quoted and may include backslash escapes.
 *
 * @param {string} line
 * @returns {string[]}
 */
function parseCommand(line) {
    let i = 0;
    while (i < line.length && line[i] === ' ') i++;
    let start = ' ';
    if (i < line.length && (line[i] === '"' || line[i] === "'")) {
        start = line[i];
        i++;
    }
    let first = '';
    while (i < line.length) {
        if (line[i] === start) {
            if (start !== ' ') i++;
            break;
        }
        if (line[i] === '\\' && i < line.length - 1) i++;
        first = first + line[i];
        i++;
    }

    while (i < line.length && line[i] === ' ') i++;
    return [first, line.slice(i)];
}

/**
 * @param {string} user
 */
function findUserId(user) {
    if (user in serverConnection.users) return user;

    for (let id in serverConnection.users) {
        let u = serverConnection.users[id];
        if (u && u.username === user) return id;
    }
    return null;
}

/**
   @param {string} c
   @param {string} r
*/
function userCommand(c, r) {
    let p = parseCommand(r);
    if (!p[0]) throw new Error(`/${c} requires parameters`);
    let id = findUserId(p[0]);
    if (!id) throw new Error(`Unknown user ${p[0]}`);
    serverConnection.userAction(c, id, p[1]);
}

function userMessage(c, r) {
    let p = parseCommand(r);
    if (!p[0]) throw new Error(`/${c} requires parameters`);
    let id = findUserId(p[0]);
    if (!id) throw new Error(`Unknown user ${p[0]}`);
    serverConnection.userMessage(c, id, p[1]);
}

commands.kick = {
    parameters: 'user [message]',
    description: 'kick out a user',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.identify = {
    parameters: 'user [message]',
    description: 'identify a user',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.op = {
    parameters: 'user',
    description: 'give operator status',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unop = {
    parameters: 'user',
    description: 'revoke operator status',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.present = {
    parameters: 'user',
    description: 'give user the right to present',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unpresent = {
    parameters: 'user',
    description: 'revoke the right to present',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.shutup = {
    parameters: 'user',
    description: 'revoke the right to send chat messages',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.unshutup = {
    parameters: 'user',
    description: 'give the right to send chat messages',
    predicate: operatorPredicate,
    f: userCommand,
};

commands.mute = {
    parameters: 'user',
    description: 'mute a remote user',
    predicate: operatorPredicate,
    f: userMessage,
};

commands.muteall = {
    description: 'mute all remote users',
    predicate: operatorPredicate,
    f: (c, r) => {
        serverConnection.userMessage('mute', null, null, true);
    },
};

commands.warn = {
    parameters: 'user message',
    description: 'send a warning to a user',
    predicate: operatorPredicate,
    f: (c, r) => {
        userMessage('warning', r);
    },
};

commands.wall = {
    parameters: 'message',
    description: 'send a warning to all users',
    predicate: operatorPredicate,
    f: (c, r) => {
        if (!r) throw new Error('empty message');
        serverConnection.userMessage('warning', '', r);
    },
};

commands.raise = {
    description: 'raise hand',
    f: (c, r) => {
        serverConnection.userAction('setdata', serverConnection.id, {
            raisehand: true,
        });
    },
};

commands.unraise = {
    description: 'unraise hand',
    f: (c, r) => {
        serverConnection.userAction('setdata', serverConnection.id, {
            raisehand: null,
        });
    },
};

/** @returns {boolean} */
function canFile() {
    let v =
        /** @ts-ignore */
        !!HTMLVideoElement.prototype.captureStream ||
        /** @ts-ignore */
        !!HTMLVideoElement.prototype.mozCaptureStream;
    return v;
}

function presentFile() {
    let input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,video/*';
    input.onchange = function (e) {
        if (!(this instanceof HTMLInputElement))
            throw new Error('Unexpected type for this');
        let files = this.files;
        for (let i = 0; i < files.length; i++) {
            addFileMedia(files[i]).catch((e) => {
                console.error(e);
                displayError(e);
            });
        }
    };
    input.click();
}

commands.presentfile = {
    description: 'broadcast a video or audio file',
    f: (c, r) => {
        presentFile();
    },
    predicate: () => {
        if (!canFile())
            return 'Your browser does not support presenting arbitrary files';
        if (
            !serverConnection ||
            !serverConnection.permissions ||
            serverConnection.permissions.indexOf('present') < 0
        )
            return 'You are not authorised to present.';
        return null;
    },
};

/**
 * @param {string} id
 */
function sendFile(id) {
    let input = document.createElement('input');
    input.type = 'file';
    input.onchange = function (e) {
        if (!(this instanceof HTMLInputElement))
            throw new Error('Unexpected type for this');
        let files = this.files;
        for (let i = 0; i < files.length; i++) {
            try {
                serverConnection.sendFile(id, files[i]);
            } catch (e) {
                console.error(e);
                displayError(e);
            }
        }
    };
    input.click();
}

commands.sendfile = {
    parameters: 'user',
    description: 'send a file (this will disclose your IP address)',
    f: (c, r) => {
        let p = parseCommand(r);
        if (!p[0]) throw new Error(`/${c} requires parameters`);
        let id = findUserId(p[0]);
        if (!id) throw new Error(`Unknown user ${p[0]}`);
        sendFile(id);
    },
};

/**
 * Test loopback through a TURN relay.
 *
 * @returns {Promise<number>}
 */
async function relayTest() {
    if (!serverConnection) throw new Error('not connected');
    let conf = Object.assign({}, serverConnection.getRTCConfiguration());
    conf.iceTransportPolicy = 'relay';
    let pc1 = new RTCPeerConnection(conf);
    let pc2 = new RTCPeerConnection(conf);
    pc1.onicecandidate = (e) => {
        e.candidate && pc2.addIceCandidate(e.candidate);
    };
    pc2.onicecandidate = (e) => {
        e.candidate && pc1.addIceCandidate(e.candidate);
    };
    try {
        return await new Promise(async (resolve, reject) => {
            let d1 = pc1.createDataChannel('loopbackTest');
            d1.onopen = (e) => {
                d1.send(Date.now().toString());
            };

            let offer = await pc1.createOffer();
            await pc1.setLocalDescription(offer);
            await pc2.setRemoteDescription(pc1.localDescription);
            let answer = await pc2.createAnswer();
            await pc2.setLocalDescription(answer);
            await pc1.setRemoteDescription(pc2.localDescription);

            pc2.ondatachannel = (e) => {
                let d2 = e.channel;
                d2.onmessage = (e) => {
                    let t = parseInt(e.data);
                    if (isNaN(t)) reject(new Error('corrupt data'));
                    else resolve(Date.now() - t);
                };
            };

            setTimeout(() => reject(new Error('timeout')), 5000);
        });
    } finally {
        pc1.close();
        pc2.close();
    }
}

commands['relay-test'] = {
    f: async (c, r) => {
        localMessage('Relay test in progress...');
        try {
            let s = Date.now();
            let rtt = await relayTest();
            let e = Date.now();
            localMessage(`Relay test successful in ${e - s}ms, RTT ${rtt}ms`);
        } catch (e) {
            localMessage(`Relay test failed: ${e}`);
        }
    },
};

/**
 * @param {unknown} message
 * @param {string} [level]
 */
function displayError(message, level) {
    if (message instanceof Error) message = message.message;
    if (!level) level = 'error';
    let position = 'center';
    let gravity = 'top';

    switch (level) {
        case 'info':
            position = 'right';
            gravity = 'bottom';
            break;
        case 'warning':
            break;
        case 'kicked':
            level = 'error';
            break;
    }

    /** @ts-ignore */
    Toastify({
        text: message,
        duration: 4000,
        close: true,
        position: position,
        gravity: gravity,
        className: level,
    }).showToast();
}

/**
 * @param {unknown} message
 */
function displayWarning(message) {
    return displayError(message, 'warning');
}

/**
 * @param {unknown} message
 */
function displayMessage(message) {
    return displayError(message, 'info');
}

document.getElementById('loginform').onsubmit = async function (e) {
    e.preventDefault();

    let form = this;
    if (!(form instanceof HTMLFormElement))
        throw new Error('Bad type for loginform');

    setVisibility('passwordform', true);

    if (getInputElement('presentboth').checked) presentRequested = 'both';
    else if (getInputElement('presentmike').checked) presentRequested = 'mike';
    else presentRequested = null;
    getInputElement('presentoff').checked = true;

    // Connect to the server, gotConnected will join.
    serverConnect();
};

/** @type{CameraTest} */
let cameraTest = null;

document.getElementById('test-camera').ontoggle = async function (e) {
    let details = this;
    if (!(details instanceof HTMLDetailsElement))
        throw new Error('Unexpected type for this');
    if (details.open) {
        if (!cameraTest) {
            let video = document.getElementById('test-video');
            if (!(video instanceof HTMLVideoElement))
                throw new Error('Bad type for video');
            let canvas = document.getElementById('test-fft');
            if (!(canvas instanceof HTMLCanvasElement))
                throw new Error('Bad type for FFT canvas');
            cameraTest = new CameraTest(
                video,
                canvas,
                getSelectElement('test-videoselect'),
                getSelectElement('test-audioselect'),
            );
        }
        try {
            await cameraTest.setMediaChoices();
            cameraTest.reflectSettings();
            if (cameraTest.video.srcObject != null) return;
            await cameraTest.setStream(true);
            await cameraTest.setAnalyser();
        } catch (e) {
            displayError(e);
            await cameraTest.stopStream();
            await cameraTest.setAnalyser();
        }
    } else {
        try {
            await cameraTest.stopStream();
            await cameraTest.setAnalyser();
        } catch (e) {
            displayError(e);
        }
    }
};

getSelectElement('test-videoselect').onchange = async function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    if (!cameraTest) throw new Error('Camera test not started');
    updateSettings({ video: this.value });
    try {
        await cameraTest.setStream();
        await cameraTest.setAnalyser();
    } catch (e) {
        displayError(e);
    }
};

getSelectElement('test-audioselect').onchange = async function (e) {
    e.preventDefault();
    if (!(this instanceof HTMLSelectElement))
        throw new Error('Unexpected type for this');
    if (!cameraTest) throw new Error('Camera test not started');
    updateSettings({ audio: this.value });
    try {
        await cameraTest.setStream();
        await cameraTest.setAnalyser();
    } catch (e) {
        displayError(e);
    }
};

document.getElementById('disconnectbutton').onclick = function (e) {
    serverConnection.close();
    closeNav();
};

function openNav() {
    document.getElementById('sidebarnav').classList.add('is-open');
}

function closeNav() {
    document.getElementById('sidebarnav').classList.remove('is-open');
}

document.getElementById('sidebarCollapse').onclick = function (e) {
    document.getElementById('left-sidebar').classList.toggle('active');
    document.getElementById('mainrow').classList.toggle('full-width-active');
};

document.getElementById('openside').onclick = function (e) {
    e.preventDefault();
    if (document.getElementById('sidebarnav').classList.contains('is-open'))
        closeNav();
    else openNav();
};

document.getElementById('clodeside').onclick = function (e) {
    e.preventDefault();
    closeNav();
};

document.getElementById('show-video').onclick = function (e) {
    e.preventDefault();
    setVisibility('video-container', true);
    setVisibility('show-video', false);
};

async function serverConnect() {
    if (serverConnection && serverConnection.socket) serverConnection.close();
    serverConnection = new ServerConnection();
    serverConnection.onconnected = gotConnected;
    serverConnection.onerror = function (e) {
        console.error(e);
        displayError(e);
    };
    serverConnection.onpeerconnection = onPeerConnection;
    serverConnection.onclose = gotClose;
    serverConnection.ondownstream = gotDownStream;
    serverConnection.onuser = gotUser;
    serverConnection.onjoined = gotJoined;
    serverConnection.onusermessage = gotUserMessage;
    serverConnection.onfiletransfer = gotFileTransfer;

    let url = groupStatus.endpoint;
    if (!url) {
        console.warn('no endpoint in status');
        url = `ws${location.protocol === 'https:' ? 's' : ''}://${location.host}/ws`;
    }

    try {
        await serverConnection.connect(url);
    } catch (e) {
        console.error(e);
        displayError(`Couldn't connect to ${url}: ${e.message}`);
    }
}

async function start() {
    try {
        let r = await fetch('.status');
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        groupStatus = await r.json();
    } catch (e) {
        console.error(e);
        displayWarning("Couldn't fetch status: " + e);
        groupStatus = {};
    }

    if (groupStatus.name) {
        group = groupStatus.name;
    } else {
        console.warn('no group name in status');
        group = decodeURIComponent(
            location.pathname.replace(/^\/[a-z]*\//, '').replace(/\/$/, ''),
        );
    }

    // Disable simulcast on Firefox by default, it's buggy.
    if (isFirefox()) getSelectElement('simulcastselect').value = 'off';

    let parms = new URLSearchParams(window.location.search);
    setTitle(groupStatus.displayName || capitalise(group));

    addFilters();
    await setMediaChoices(false);
    reflectSettings();

    if (parms.has('token')) {
        token = parms.get('token');
        parms.delete('token'); // don't broadcast the login token as user data
    }
    queryData = Object.fromEntries(parms);

    let savedRole = getSettings().role;
    let initialRole = validRoles.includes(queryData.role)
        ? queryData.role
        : parms.has('role')
            ? 'remote'
            : validRoles.includes(savedRole)
                ? savedRole
                : 'remote';
    setRole(initialRole, false);
    updateRoleURL();

    if (token || getResumeTicket()) {
        await serverConnect();
    } else if (groupStatus.authPortal) {
        window.location.href = groupStatus.authPortal;
    } else {
        setVisibility('login-container', true);
        document.getElementById('username').focus();
    }
    setViewportHeight();
}

start();
