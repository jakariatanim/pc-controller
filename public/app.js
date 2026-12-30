(() => {
    // Register Service Worker for PWA install
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('/sw.js').catch(() => {});
        });
    }

    // Core State
    let ws = null;
    let isAuthenticated = false;
    let isConnecting = false;
    let reconnectAttempts = 0;
    let reconnectTimer = null;
    let lastPingTime = 0;
    let pingInterval = null;

    let pcInfo = { width: 1920, height: 1080, host: 'My PC' };
    let currentTab = 'tab-mouse';
    let sensitivity = 1.5;
    let isDragLocked = false;
    let pendingNewPin = '';
    const pendingDownloads = new Map();

    // Screen Stream State
    let isMonitorVisible = true;
    let isScreenStreaming = false;
    let isAwaitingFrame = false;
    let screenQualityMode = 'fast';
    let isTouchClickEnabled = false;
    let screenTimer = null;
    let streamWatchdog = null;
    let lastFrameTime = 0;
    let lastObjectUrl = null;

    // Zoom & Pan State
    let zoomLevel = 1.0;
    let panX = 0;
    let panY = 0;

    // Elements
    const authModal = document.getElementById('auth-modal');
    const pinInput = document.getElementById('pin-input');
    const btnLogin = document.getElementById('btn-login');
    const authError = document.getElementById('auth-error');
    const appShell = document.getElementById('app');

    const connDot = document.getElementById('conn-dot');
    const pcTitle = document.getElementById('pc-title');
    const latencyTag = document.getElementById('latency-tag');

    const monitorDock = document.getElementById('live-monitor-dock');
    const monitorRestore = document.getElementById('monitor-reopen-bar');
    const screenContainer = document.getElementById('screen-canvas-container');
    const screenImg = document.getElementById('screen-img');
    const screenLoading = document.getElementById('screen-loading');

    const btnStreamToggle = document.getElementById('btn-screen-toggle');
    const iconPause = document.getElementById('icon-stream-pause');
    const iconPlay = document.getElementById('icon-stream-play');
    const btnTouchClick = document.getElementById('btn-touch-click');
    const btnZoomFit = document.getElementById('btn-zoom-fit');
    const btnMonitorHide = document.getElementById('btn-monitor-hide');
    const btnMonitorShow = document.getElementById('btn-monitor-show');

    const trackpadSurface = document.getElementById('trackpad-surface');
    const trackpadPointer = document.getElementById('trackpad-pointer');
    const scrollStrip = document.getElementById('scroll-strip');

    const networkToast = document.getElementById('network-toast');
    const networkToastText = document.getElementById('network-toast-text');
    let toastTimer = null;

    function vibrate(ms = 12) {
        if (navigator.vibrate) {
            try { navigator.vibrate(ms); } catch (e) {}
        }
    }

    function showToast(text, ms = 2200) {
        if (!networkToast || !networkToastText) return;
        networkToastText.textContent = text;
        networkToast.classList.remove('hidden');
        if (toastTimer) clearTimeout(toastTimer);
        if (ms > 0) {
            toastTimer = setTimeout(() => networkToast.classList.add('hidden'), ms);
        }
    }

    function sendMsg(obj) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(obj));
        }
    }

    // ============================================================
    // WebSocket Connection (Binary frames + fast reconnect)
    // ============================================================
    function connectWS() {
        if (isConnecting) return;
        isConnecting = true;

        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${location.host}/ws`;

        try {
            ws = new WebSocket(wsUrl);
            ws.binaryType = 'blob';
        } catch (e) {
            isConnecting = false;
            scheduleReconnect();
            return;
        }

        ws.onopen = () => {
            isConnecting = false;
            isAuthenticated = false;
            connDot.className = 'status-dot online';
            const savedPin = localStorage.getItem('pc_remote_pin');
            if (savedPin) sendMsg({ type: 'auth', pin: savedPin });

            if (reconnectAttempts > 0) {
                showToast('পুনরায় সংযুক্ত হয়েছে', 1800);
            }
            reconnectAttempts = 0;
        };

        ws.onmessage = (event) => {
            if (event.data instanceof Blob) {
                handleBinaryFrame(event.data);
                return;
            }
            try {
                handleMessage(JSON.parse(event.data));
            } catch (e) {}
        };

        ws.onclose = () => {
            isConnecting = false;
            isAuthenticated = false;
            pendingDownloads.clear();
            stopScreenStream();
            connDot.className = 'status-dot offline';
            latencyTag.textContent = '--ms';
            scheduleReconnect();
        };

        ws.onerror = () => {
            isConnecting = false;
            connDot.className = 'status-dot offline';
        };
    }

    function scheduleReconnect() {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectAttempts++;
        if (reconnectAttempts === 1) showToast('পুনরায় সংযুক্ত হচ্ছে...', 0);
        const delay = Math.min(1800, 350 + reconnectAttempts * 250);
        reconnectTimer = setTimeout(connectWS, delay);
    }

    function triggerFastReconnect() {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
            try { ws.close(); } catch (e) {}
        }
        connectWS();
    }

    window.addEventListener('online', () => {
        showToast('Network restored', 0);
        triggerFastReconnect();
    });

    window.addEventListener('offline', () => {
        showToast('Offline', 0);
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && (!ws || ws.readyState !== WebSocket.OPEN)) {
            triggerFastReconnect();
        }
    });

    // ============================================================
    // Incoming Messages
    // ============================================================
    function handleBinaryFrame(blob) {
        isAwaitingFrame = false;
        if (!isScreenStreaming || !isMonitorVisible) return;
        lastFrameTime = Date.now();
        if (screenLoading) screenLoading.style.display = 'none';
        screenImg.style.display = 'block';

        const url = URL.createObjectURL(blob);
        const prev = lastObjectUrl;
        lastObjectUrl = url;
        screenImg.src = url;
        if (prev) setTimeout(() => URL.revokeObjectURL(prev), 120);

        if (screenTimer) clearTimeout(screenTimer);
        screenTimer = setTimeout(requestFrame, 12);
    }

    function handleMessage(msg) {
        if (msg.type === 'frame_skip') {
            isAwaitingFrame = false;
            if (isScreenStreaming && isMonitorVisible) {
                if (screenTimer) clearTimeout(screenTimer);
                screenTimer = setTimeout(requestFrame, 50);
            }
            return;
        }

        // Fallback base64 frame support (legacy bridge safety)
        if (msg.type === 'screen' && msg.data) {
            isAwaitingFrame = false;
            if (isScreenStreaming && isMonitorVisible) {
                lastFrameTime = Date.now();
                if (screenLoading) screenLoading.style.display = 'none';
                screenImg.style.display = 'block';
                screenImg.src = 'data:image/jpeg;base64,' + msg.data;
                if (screenTimer) clearTimeout(screenTimer);
                screenTimer = setTimeout(requestFrame, 12);
            }
            return;
        }

        if (msg.type === 'sys_stats') {
            const cpuEl = document.getElementById('stat-cpu');
            const ramEl = document.getElementById('stat-ram');
            const upEl = document.getElementById('stat-uptime');
            if (cpuEl) cpuEl.textContent = `${msg.cpu}%`;
            if (ramEl) ramEl.textContent = `${msg.memUsedPct}%`;
            if (upEl) upEl.textContent = `${msg.uptimeMin}m`;
            return;
        }

        if (msg.status === 'auth_ok') {
            isAuthenticated = true;
            authModal.classList.add('hidden');
            appShell.classList.remove('hidden');
            const usedPin = pinInput.value.trim() || localStorage.getItem('pc_remote_pin') || '';
            if (usedPin) localStorage.setItem('pc_remote_pin', usedPin);
            pcTitle.textContent = msg.pcName || pcInfo.host;
            sendMsg({ type: 'sys_info' });
            sendMsg({ type: 'get_stats' });
            startPingLoop();
            if (isMonitorVisible) startScreenStream();
            return;
        }

        if (msg.status === 'auth_fail') {
            isAuthenticated = false;
            stopScreenStream();
            authError.textContent = msg.msg || 'ভুল পিন কোড';
            localStorage.removeItem('pc_remote_pin');
            authModal.classList.remove('hidden');
            appShell.classList.add('hidden');
            return;
        }

        if (msg.status === 'auth_required') {
            isAuthenticated = false;
            stopScreenStream();
            authModal.classList.remove('hidden');
            appShell.classList.add('hidden');
            return;
        }

        if (msg.status === 'pc_offline') {
            showToast(msg.msg || 'পিসি বর্তমানে অফলাইনে আছে', 3000);
            return;
        }

        if (msg.status === 'pong') {
            latencyTag.textContent = `${Date.now() - lastPingTime}ms`;
            return;
        }

        if (msg.type === 'sys_info' || (msg.status === 'ok' && msg.host)) {
            pcInfo = Object.assign(pcInfo, msg);
            pcTitle.textContent = msg.host || 'My PC';
            const nameInput = document.getElementById('setting-pc-name');
            if (nameInput) nameInput.value = msg.host || '';
            return;
        }

        if (msg.status === 'clipboard_ok') {
            const clipMsg = document.getElementById('clipboard-msg');
            if (clipMsg) {
                clipMsg.className = 'inline-note success';
                clipMsg.textContent = 'পিসি ক্লিপবোর্ডে কপি হয়েছে';
                setTimeout(() => { clipMsg.textContent = ''; }, 2200);
            }
            return;
        }

        if (msg.status === 'clipboard_data') {
            const txt = msg.text || '';
            const clipMsg = document.getElementById('clipboard-msg');
            if (keyboardText) keyboardText.value = txt;
            if (txt && navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(txt).catch(() => {});
            }
            if (clipMsg) {
                clipMsg.className = txt ? 'inline-note success' : 'inline-note';
                clipMsg.textContent = txt ? 'পিসির ক্লিপবোর্ড পাওয়া গেছে' : 'পিসির ক্লিপবোর্ড খালি';
                setTimeout(() => { clipMsg.textContent = ''; }, 2200);
            }
            return;
        }

        if (msg.status === 'pin_success' || msg.status === 'pin_error') {
            const el = document.getElementById('settings-msg');
            if (el) {
                el.className = msg.status === 'pin_success' ? 'inline-note success' : 'inline-note error';
                el.textContent = msg.status === 'pin_success' ? 'পিন আপডেট হয়েছে' : (msg.msg || 'পিন পরিবর্তন ব্যর্থ হয়েছে');
            }
            if (msg.status === 'pin_success') {
                if (pendingNewPin) {
                    localStorage.setItem('pc_remote_pin', pendingNewPin);
                    pendingNewPin = '';
                }
                document.getElementById('setting-old-pin').value = '';
                document.getElementById('setting-new-pin').value = '';
            } else {
                pendingNewPin = '';
            }
            return;
        }

        if (msg.status === 'name_success') {
            pcTitle.textContent = msg.pcName;
            pcInfo.host = msg.pcName;
            const el = document.getElementById('settings-msg');
            if (el) {
                el.className = 'inline-note success';
                el.textContent = 'নাম সেভ হয়েছে';
            }
            return;
        }

        if (msg.type === 'file_status') {
            const fMsg = document.getElementById('file-status-msg');
            if (fMsg) {
                fMsg.className = msg.ok ? 'inline-note success' : 'inline-note error';
                fMsg.textContent = msg.msg || '';
            }
            if (msg.ok) sendMsg({ type: 'file_list' });
            return;
        }

        if (msg.type === 'file_list_res') {
            renderFileList(msg.files || []);
            return;
        }

        if (msg.type === 'file_data_chunk' && msg.id && msg.name) {
            let entry = pendingDownloads.get(msg.id);
            if (!entry) {
                entry = { name: msg.name, total: msg.total, chunks: new Array(msg.total), received: 0 };
                pendingDownloads.set(msg.id, entry);
            }
            if (entry.chunks[msg.index] === undefined) {
                entry.chunks[msg.index] = msg.data || '';
                entry.received++;
            }
            if (entry.received === entry.total) {
                pendingDownloads.delete(msg.id);
                triggerBase64Download(entry.name, entry.chunks.join(''));
            }
            return;
        }

        if (msg.type === 'file_data' && msg.data && msg.name) {
            triggerBase64Download(msg.name, msg.data);
        }
    }

    function triggerBase64Download(fileName, b64) {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const blob = new Blob([arr]);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function startPingLoop() {
        if (pingInterval) clearInterval(pingInterval);
        pingInterval = setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN && isAuthenticated) {
                lastPingTime = Date.now();
                sendMsg({ type: 'ping' });
            }
        }, 3000);
    }

    // Auth Login
    btnLogin.addEventListener('click', () => {
        const pin = pinInput.value.trim();
        if (!pin) {
            authError.textContent = 'Enter PIN';
            return;
        }
        authError.textContent = '';
        sendMsg({ type: 'auth', pin });
    });

    pinInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') btnLogin.click();
    });

    // ============================================================
    // 3-Tab Navigation (Mouse · Keyboard · Monitor)
    // ============================================================
    function updateMonitorDockMode(tabId) {
        if (!monitorDock) return;
        monitorDock.classList.remove('mode-mini', 'mode-keys', 'mode-expanded');
        if (tabId === 'tab-monitor') monitorDock.classList.add('mode-expanded');
        else if (tabId === 'tab-keys') monitorDock.classList.add('mode-keys');
        else monitorDock.classList.add('mode-mini');
    }

    function switchTab(tabId) {
        if (currentTab === tabId) return;
        currentTab = tabId;
        vibrate(8);

        document.querySelectorAll('.nav-item').forEach(btn => {
            btn.classList.toggle('is-active', btn.getAttribute('data-tab') === tabId);
        });
        document.querySelectorAll('.pane').forEach(pane => {
            pane.classList.toggle('is-active', pane.id === tabId);
        });

        updateMonitorDockMode(tabId);
        if (isMonitorVisible && isAuthenticated && !isScreenStreaming) {
            startScreenStream();
        }
    }

    document.querySelectorAll('.nav-item').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            switchTab(btn.getAttribute('data-tab'));
        });
    });

    // ============================================================
    // Live Monitor Streaming (Low-latency frame pacing)
    // ============================================================
    function requestFrame() {
        if (!isScreenStreaming || !isMonitorVisible || isAwaitingFrame) return;
        isAwaitingFrame = true;

        let quality = 36;
        let scale = 0.55;
        if (screenQualityMode === 'hd') {
            quality = 62;
            scale = 0.9;
        } else if (screenQualityMode === 'med') {
            quality = 46;
            scale = 0.7;
        }
        sendMsg({ type: 'screenshot', quality, scale });
    }

    function updateStreamToggleUI() {
        btnStreamToggle.classList.toggle('is-active', isScreenStreaming);
        iconPause.classList.toggle('hidden', !isScreenStreaming);
        iconPlay.classList.toggle('hidden', isScreenStreaming);
    }

    function startScreenStream() {
        if (isScreenStreaming) return;
        isScreenStreaming = true;
        isAwaitingFrame = false;
        lastFrameTime = Date.now();
        updateStreamToggleUI();
        requestFrame();

        if (streamWatchdog) clearInterval(streamWatchdog);
        streamWatchdog = setInterval(() => {
            if (isScreenStreaming && isMonitorVisible && Date.now() - lastFrameTime > 1200) {
                isAwaitingFrame = false;
                lastFrameTime = Date.now();
                requestFrame();
            }
        }, 500);
    }

    function stopScreenStream() {
        isScreenStreaming = false;
        isAwaitingFrame = false;
        if (screenTimer) clearTimeout(screenTimer);
        if (streamWatchdog) clearInterval(streamWatchdog);
        updateStreamToggleUI();
    }

    btnStreamToggle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(10);
        if (isScreenStreaming) stopScreenStream();
        else startScreenStream();
    });

    document.querySelectorAll('[data-quality]').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(8);
            screenQualityMode = btn.getAttribute('data-quality');
            document.querySelectorAll('[data-quality]').forEach(b => {
                b.classList.toggle('is-active', b === btn);
            });
            if (isScreenStreaming) {
                isAwaitingFrame = false;
                requestFrame();
            }
        });
    });

    btnTouchClick.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(10);
        isTouchClickEnabled = !isTouchClickEnabled;
        btnTouchClick.classList.toggle('is-active', isTouchClickEnabled);
        btnTouchClick.setAttribute('aria-pressed', String(isTouchClickEnabled));
    });

    btnMonitorHide.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(10);
        isMonitorVisible = false;
        monitorDock.classList.add('hidden');
        monitorRestore.classList.remove('hidden');
        stopScreenStream();
    });

    btnMonitorShow.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(10);
        isMonitorVisible = true;
        monitorDock.classList.remove('hidden');
        monitorRestore.classList.add('hidden');
        startScreenStream();
    });

    // ============================================================
    // Zoom, Pan & Direct Tap-to-Click on Monitor
    // ============================================================
    function updateZoom() {
        screenImg.style.transform = `scale(${zoomLevel}) translate(${panX / zoomLevel}px, ${panY / zoomLevel}px)`;
        if (btnZoomFit) {
            btnZoomFit.textContent = zoomLevel === 1.0 ? '1x' : `${zoomLevel.toFixed(1)}x`;
        }
    }

    function setZoom(next) {
        zoomLevel = Math.max(1.0, Math.min(3.5, next));
        if (zoomLevel === 1.0) {
            panX = 0;
            panY = 0;
        }
        updateZoom();
    }

    btnZoomFit.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        vibrate(8);
        setZoom(1.0);
    });

    const btnZoomIn = document.getElementById('btn-zoom-in');
    const btnZoomOut = document.getElementById('btn-zoom-out');
    if (btnZoomIn) {
        btnZoomIn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(8);
            setZoom(zoomLevel + 0.4);
        });
    }
    if (btnZoomOut) {
        btnZoomOut.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(8);
            setZoom(zoomLevel - 0.4);
        });
    }

    let mStartX = 0;
    let mStartY = 0;
    let mMoved = false;
    let pinchDist = 0;
    let pinchZoom = 1.0;

    if (screenContainer) {
        screenContainer.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1) {
                mStartX = e.touches[0].clientX;
                mStartY = e.touches[0].clientY;
                mMoved = false;
            } else if (e.touches.length === 2) {
                pinchDist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
                pinchZoom = zoomLevel;
                mMoved = true;
            }
        }, { passive: true });

        screenContainer.addEventListener('touchmove', (e) => {
            if (e.touches.length === 1 && zoomLevel > 1.05) {
                const dx = e.touches[0].clientX - mStartX;
                const dy = e.touches[0].clientY - mStartY;
                if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
                    mMoved = true;
                    panX += dx;
                    panY += dy;
                    mStartX = e.touches[0].clientX;
                    mStartY = e.touches[0].clientY;
                    updateZoom();
                }
            } else if (e.touches.length === 2 && pinchDist > 0) {
                const dist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
                setZoom(pinchZoom * (dist / pinchDist));
            }
        }, { passive: true });

        screenContainer.addEventListener('touchend', (e) => {
            if (!mMoved && isTouchClickEnabled && e.changedTouches.length === 1 && e.touches.length === 0) {
                const t = e.changedTouches[0];
                const rect = screenImg.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                    const pcX = Math.round(((t.clientX - rect.left) / rect.width) * pcInfo.width);
                    const pcY = Math.round(((t.clientY - rect.top) / rect.height) * pcInfo.height);
                    if (pcX >= 0 && pcX <= pcInfo.width && pcY >= 0 && pcY <= pcInfo.height) {
                        vibrate(14);
                        sendMsg({ type: 'mouse_abs', x: pcX, y: pcY });
                        setTimeout(() => sendMsg({ type: 'mouse_click', btn: 'left' }), 24);
                    }
                }
            }
        }, { passive: true });
    }

    // ============================================================
    // Precision Trackpad (Sub-pixel accumulator + 2-finger right click)
    // ============================================================
    let pendingDx = 0;
    let pendingDy = 0;
    let flushTimer = null;

    function flushMouse() {
        flushTimer = null;
        if (pendingDx !== 0 || pendingDy !== 0) {
            sendMsg({ type: 'm', dx: pendingDx, dy: pendingDy });
            pendingDx = 0;
            pendingDy = 0;
        }
    }

    function queueMouse(dx, dy) {
        if (!flushTimer && pendingDx === 0 && pendingDy === 0) {
            sendMsg({ type: 'm', dx, dy });
            flushTimer = setTimeout(flushMouse, 16);
            return;
        }
        pendingDx += dx;
        pendingDy += dy;
        if (!flushTimer) {
            flushTimer = setTimeout(flushMouse, 16);
        }
    }

    let tStartX = 0;
    let tStartY = 0;
    let tLastX = 0;
    let tLastY = 0;
    let tAccumDx = 0;
    let tAccumDy = 0;
    let tStartTime = 0;
    let tMoved = false;
    let tMaxTouches = 0;
    let tTwoFingerY = 0;

    function placeReticle(clientX, clientY) {
        if (!trackpadPointer) return;
        const rect = trackpadSurface.getBoundingClientRect();
        trackpadPointer.style.left = `${clientX - rect.left}px`;
        trackpadPointer.style.top = `${clientY - rect.top}px`;
        trackpadPointer.classList.add('is-active');
    }

    trackpadSurface.addEventListener('touchstart', (e) => {
        e.preventDefault();
        if (e.touches.length === 1) {
            tMaxTouches = 1;
            tStartTime = Date.now();
            tMoved = false;
            tAccumDx = 0;
            tAccumDy = 0;
            tStartX = tLastX = e.touches[0].clientX;
            tStartY = tLastY = e.touches[0].clientY;
            placeReticle(tStartX, tStartY);
        } else {
            tMaxTouches = Math.max(tMaxTouches, e.touches.length);
            if (e.touches.length === 2) {
                tTwoFingerY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
            }
        }
    }, { passive: false });

    trackpadSurface.addEventListener('touchmove', (e) => {
        e.preventDefault();
        tMaxTouches = Math.max(tMaxTouches, e.touches.length);

        if (e.touches.length === 1 && tMaxTouches < 2) {
            const x = e.touches[0].clientX;
            const y = e.touches[0].clientY;
            if (Math.hypot(x - tStartX, y - tStartY) > 5) tMoved = true;

            tAccumDx += (x - tLastX) * sensitivity;
            tAccumDy += (y - tLastY) * sensitivity;
            tLastX = x;
            tLastY = y;

            const dx = Math.trunc(tAccumDx);
            const dy = Math.trunc(tAccumDy);
            if (dx !== 0 || dy !== 0) {
                tAccumDx -= dx;
                tAccumDy -= dy;
                queueMouse(dx, dy);
            }
            placeReticle(x, y);
        } else if (e.touches.length === 2) {
            const curY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
            const diff = curY - tTwoFingerY;
            if (Math.abs(diff) > 6) {
                tMoved = true;
                sendMsg({ type: 'mouse_wheel', delta: diff > 0 ? -140 : 140 });
                tTwoFingerY = curY;
            }
        }
    }, { passive: false });

    trackpadSurface.addEventListener('touchend', (e) => {
        e.preventDefault();
        flushMouse();

        if (e.touches.length === 0) {
            if (trackpadPointer) trackpadPointer.classList.remove('is-active');
            const duration = Date.now() - tStartTime;
            if (!tMoved && duration < 320) {
                if (tMaxTouches >= 2) {
                    vibrate(20);
                    sendMsg({ type: 'mouse_click', btn: 'right' });
                } else {
                    vibrate(12);
                    sendMsg({ type: 'mouse_click', btn: 'left' });
                }
            }
            tMaxTouches = 0;
            tAccumDx = 0;
            tAccumDy = 0;
        }
    }, { passive: false });

    // Prevent stuck touch state if browser fires touchcancel
    trackpadSurface.addEventListener('touchcancel', () => {
        flushMouse();
        if (trackpadPointer) trackpadPointer.classList.remove('is-active');
        tMaxTouches = 0;
        tAccumDx = 0;
        tAccumDy = 0;
    }, { passive: true });

    // Pointer fallback for non-touch devices / desktop testing
    let pDragging = false;
    trackpadSurface.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') return;
        pDragging = true;
        tLastX = e.clientX;
        tLastY = e.clientY;
        tAccumDx = 0;
        tAccumDy = 0;
        placeReticle(e.clientX, e.clientY);
    });
    trackpadSurface.addEventListener('pointermove', (e) => {
        if (!pDragging || e.pointerType === 'touch') return;
        tAccumDx += (e.clientX - tLastX) * sensitivity;
        tAccumDy += (e.clientY - tLastY) * sensitivity;
        tLastX = e.clientX;
        tLastY = e.clientY;
        const dx = Math.trunc(tAccumDx);
        const dy = Math.trunc(tAccumDy);
        if (dx !== 0 || dy !== 0) {
            tAccumDx -= dx;
            tAccumDy -= dy;
            queueMouse(dx, dy);
        }
        placeReticle(e.clientX, e.clientY);
    });
    trackpadSurface.addEventListener('pointerup', (e) => {
        if (e.pointerType === 'touch') return;
        pDragging = false;
        flushMouse();
        if (trackpadPointer) trackpadPointer.classList.remove('is-active');
    });

    // Scroll Rail
    let scrollY = 0;
    scrollStrip.addEventListener('touchstart', (e) => {
        e.preventDefault();
        scrollY = e.touches[0].clientY;
    }, { passive: false });

    scrollStrip.addEventListener('touchmove', (e) => {
        e.preventDefault();
        const curY = e.touches[0].clientY;
        const diff = curY - scrollY;
        if (Math.abs(diff) > 8) {
            sendMsg({ type: 'mouse_wheel', delta: diff > 0 ? -150 : 150 });
            scrollY = curY;
        }
    }, { passive: false });

    // Mouse Buttons
    function bindFast(id, fn) {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('pointerdown', (e) => {
                e.preventDefault();
                fn(el);
            });
        }
    }

    bindFast('btn-left-click', () => { vibrate(12); sendMsg({ type: 'mouse_click', btn: 'left' }); });
    bindFast('btn-right-click', () => { vibrate(16); sendMsg({ type: 'mouse_click', btn: 'right' }); });
    bindFast('btn-dbl-click', () => { vibrate(16); sendMsg({ type: 'mouse_dblclick' }); });
    bindFast('btn-focus-left', () => { vibrate(12); sendMsg({ type: 'mouse_click', btn: 'left' }); });
    bindFast('btn-focus-right', () => { vibrate(16); sendMsg({ type: 'mouse_click', btn: 'right' }); });

    bindFast('btn-drag-lock', (el) => {
        isDragLocked = !isDragLocked;
        vibrate(20);
        el.setAttribute('aria-pressed', String(isDragLocked));
        el.textContent = isDragLocked ? 'ড্র্যাগ (অন)' : 'ড্র্যাগ';
        sendMsg({ type: isDragLocked ? 'mouse_down' : 'mouse_up', btn: 'left' });
    });

    // Cursor Speed Selector (1x - 4x)
    document.querySelectorAll('.speed-btn').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(8);
            const val = parseFloat(btn.getAttribute('data-sens'));
            if (!isNaN(val)) {
                sensitivity = val;
                document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('is-active', b === btn));
            }
        });
    });

    // ============================================================
    // Keyboard & Clipboard
    // ============================================================
    const keyboardText = document.getElementById('keyboard-text');
    const btnSendText = document.getElementById('btn-send-text');
    const btnSendClip = document.getElementById('btn-send-clip');
    const btnGetClip = document.getElementById('btn-get-clip');

    // Sticky Modifier Keys (Ctrl, Alt, Shift, Win)
    const activeMods = new Set();

    function clearStickyMods() {
        activeMods.clear();
        document.querySelectorAll('[data-mod]').forEach(b => {
            b.classList.remove('is-sticky');
            b.setAttribute('aria-pressed', 'false');
        });
    }

    document.querySelectorAll('[data-mod]').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(10);
            const mod = btn.getAttribute('data-mod');
            if (activeMods.has(mod)) {
                activeMods.delete(mod);
                btn.classList.remove('is-sticky');
                btn.setAttribute('aria-pressed', 'false');
            } else {
                activeMods.add(mod);
                btn.classList.add('is-sticky');
                btn.setAttribute('aria-pressed', 'true');
            }
        });
    });

    btnSendText.addEventListener('click', () => {
        const text = keyboardText.value;
        if (text) {
            vibrate(14);
            if (activeMods.size > 0 && text.trim().length === 1) {
                const combo = [...activeMods, text.trim().toLowerCase()].join('+');
                sendMsg({ type: 'hotkey', keys: combo });
                clearStickyMods();
            } else {
                sendMsg({ type: 'type_text', text });
            }
            keyboardText.value = '';
        }
    });

    keyboardText.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') btnSendText.click();
    });

    if (btnSendClip) {
        btnSendClip.addEventListener('click', async () => {
            let text = keyboardText.value;
            if (!text && navigator.clipboard && navigator.clipboard.readText) {
                try { text = await navigator.clipboard.readText(); } catch (e) {}
            }
            if (text) {
                vibrate(14);
                sendMsg({ type: 'clipboard_set', text });
                keyboardText.value = '';
            }
        });
    }

    if (btnGetClip) {
        btnGetClip.addEventListener('click', () => {
            vibrate(14);
            sendMsg({ type: 'clipboard_get' });
        });
    }

    document.querySelectorAll('[data-key]').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(10);
            const key = btn.getAttribute('data-key');
            if (activeMods.size > 0) {
                const combo = [...activeMods, key].join('+');
                sendMsg({ type: 'hotkey', keys: combo });
                clearStickyMods();
            } else {
                sendMsg({ type: 'key_tap', key });
            }
        });
    });

    document.querySelectorAll('[data-combo]').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(14);
            sendMsg({ type: 'hotkey', keys: btn.getAttribute('data-combo') });
        });
    });

    document.querySelectorAll('[data-sys]').forEach(btn => {
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(14);
            sendMsg({ type: 'system', action: btn.getAttribute('data-sys') });
        });
    });

    // ============================================================
    // ============================================================
    // Two-Way File Transfer Sheet
    // ============================================================
    const filesModal = document.getElementById('files-modal');
    const fileUploadInput = document.getElementById('file-upload-input');
    const fileStatusMsg = document.getElementById('file-status-msg');
    const pcFileList = document.getElementById('pc-file-list');

    function renderFileList(files) {
        if (!pcFileList) return;
        if (!files.length) {
            pcFileList.innerHTML = '<p class="muted-copy">Downloads ফোল্ডারে ৫MB-এর নিচে কোনো ফাইল নেই</p>';
            return;
        }
        pcFileList.innerHTML = '';
        for (const f of files) {
            const row = document.createElement('div');
            row.className = 'file-row';
            const kb = f.size < 1024 * 1024 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${(f.size / (1024 * 1024)).toFixed(1)} MB`;

            const meta = document.createElement('div');
            meta.className = 'file-meta';
            const nameEl = document.createElement('span');
            nameEl.className = 'file-name';
            nameEl.textContent = f.name;
            const sizeEl = document.createElement('span');
            sizeEl.className = 'file-size';
            sizeEl.textContent = kb;
            meta.appendChild(nameEl);
            meta.appendChild(sizeEl);

            const dlBtn = document.createElement('button');
            dlBtn.className = 'tool-chip is-active';
            dlBtn.textContent = 'নিন';
            dlBtn.addEventListener('click', () => {
                vibrate(12);
                sendMsg({ type: 'file_download', name: f.name });
            });

            row.appendChild(meta);
            row.appendChild(dlBtn);
            pcFileList.appendChild(row);
        }
    }

    bindFast('btn-files', () => {
        if (fileStatusMsg) fileStatusMsg.textContent = '';
        filesModal.classList.remove('hidden');
        sendMsg({ type: 'file_list' });
    });

    bindFast('btn-close-files', () => filesModal.classList.add('hidden'));
    bindFast('btn-refresh-files', () => sendMsg({ type: 'file_list' }));

    if (filesModal) {
        filesModal.addEventListener('pointerdown', (e) => {
            if (e.target === filesModal) filesModal.classList.add('hidden');
        });
    }

    const btnPickFile = document.getElementById('btn-pick-file');
    if (btnPickFile && fileUploadInput) {
        btnPickFile.addEventListener('click', () => fileUploadInput.click());
        fileUploadInput.addEventListener('change', () => {
            const file = fileUploadInput.files && fileUploadInput.files[0];
            if (!file) return;
            if (file.size > 5 * 1024 * 1024) {
                fileStatusMsg.className = 'inline-note error';
                fileStatusMsg.textContent = 'সর্বোচ্চ ৫MB ফাইল পাঠানো যাবে';
                fileUploadInput.value = '';
                return;
            }
            fileStatusMsg.className = 'inline-note';
            fileStatusMsg.textContent = 'পাঠানো হচ্ছে...';
            const reader = new FileReader();
            reader.onload = () => {
                const res = String(reader.result || '');
                const b64 = res.includes(',') ? res.split(',')[1] : res;
                const CHUNK_SIZE = 262144;
                if (b64.length <= CHUNK_SIZE) {
                    sendMsg({ type: 'file_upload', name: file.name, data: b64 });
                } else {
                    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                    const total = Math.ceil(b64.length / CHUNK_SIZE);
                    for (let i = 0; i < total; i++) {
                        const slice = b64.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
                        sendMsg({
                            type: 'file_upload_chunk',
                            id,
                            name: file.name,
                            index: i,
                            total,
                            data: slice
                        });
                    }
                }
                fileUploadInput.value = '';
            };
            reader.readAsDataURL(file);
        });
    }

    // Header Controls, Settings & Power Sheet
    // ============================================================
    bindFast('btn-fullscreen', () => {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
        else document.exitFullscreen().catch(() => {});
    });

    bindFast('btn-refresh', () => location.reload());

    const settingsModal = document.getElementById('settings-modal');
    const settingsMsg = document.getElementById('settings-msg');

    bindFast('btn-settings', () => {
        settingsMsg.textContent = '';
        document.getElementById('setting-pc-name').value = pcInfo.host || '';
        settingsModal.classList.remove('hidden');
        sendMsg({ type: 'get_stats' });
    });

    bindFast('btn-close-settings', () => settingsModal.classList.add('hidden'));

    settingsModal.addEventListener('pointerdown', (e) => {
        if (e.target === settingsModal) settingsModal.classList.add('hidden');
    });

    document.getElementById('btn-save-name').addEventListener('click', () => {
        const newName = document.getElementById('setting-pc-name').value.trim();
        if (newName) sendMsg({ type: 'change_name', newName });
    });

    document.getElementById('btn-save-pin').addEventListener('click', () => {
        const oldPin = document.getElementById('setting-old-pin').value.trim();
        const newPin = document.getElementById('setting-new-pin').value.trim();
        if (!oldPin || newPin.length < 4) {
            settingsMsg.className = 'inline-note error';
            settingsMsg.textContent = 'Enter current PIN and a 4+ digit new PIN';
            return;
        }
        pendingNewPin = newPin;
        sendMsg({ type: 'change_pin', oldPin, newPin });
    });

    // Confirmation Dialog for Restart / Shutdown
    const confirmModal = document.getElementById('confirm-modal');
    const confirmTitle = document.getElementById('confirm-title');
    const confirmMsg = document.getElementById('confirm-msg');
    let pendingConfirm = null;

    function openConfirm(title, message, onYes) {
        confirmTitle.textContent = title;
        confirmMsg.textContent = message;
        pendingConfirm = onYes;
        confirmModal.classList.remove('hidden');
    }

    bindFast('btn-restart', () => {
        openConfirm('পিসি রিস্টার্ট', 'আপনি কি পিসি রিস্টার্ট করতে চান?', () => {
            settingsModal.classList.add('hidden');
            sendMsg({ type: 'system', action: 'restart' });
        });
    });

    bindFast('btn-shutdown', () => {
        openConfirm('পিসি শাটডাউন', 'আপনি কি পিসি বন্ধ করতে চান?', () => {
            settingsModal.classList.add('hidden');
            sendMsg({ type: 'system', action: 'shutdown' });
        });
    });

    bindFast('btn-confirm-cancel', () => {
        confirmModal.classList.add('hidden');
        pendingConfirm = null;
    });

    bindFast('btn-confirm-ok', () => {
        vibrate(20);
        confirmModal.classList.add('hidden');
        if (pendingConfirm) pendingConfirm();
        pendingConfirm = null;
    });

    // Start
    connectWS();
})();
