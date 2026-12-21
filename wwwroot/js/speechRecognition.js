let currentSession = null;
let nextSessionId = 0;
let microphonePermissionGranted = false;

const longPressBindings = new Map();
let activeLongPress = null;
let globalListenersBound = false;

export function getSupportDetails() {
    const recognition = typeof window !== 'undefined' &&
        Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    const microphone = typeof navigator !== 'undefined' &&
        Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    const secureContext = typeof window !== 'undefined' && window.isSecureContext === true;

    return { recognition, microphone, secureContext };
}

export async function requestMicrophonePermission() {
    const details = getSupportDetails();

    if (!details.microphone) {
        return {
            granted: false,
            message: details.secureContext
                ? '当前环境不支持麦克风访问，请更换主流浏览器（推荐 Chrome / Edge）或手动输入。'
                : '当前页面不是安全上下文，浏览器不允许访问麦克风。请通过 HTTPS 或 localhost 打开，或手动输入。'
        };
    }

    if (microphonePermissionGranted) {
        return { granted: true, message: '' };
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(track => track.stop());
        microphonePermissionGranted = true;
        return { granted: true, message: '' };
    } catch (error) {
        microphonePermissionGranted = false;
        return { granted: false, message: describeMediaError(error) };
    }
}

export function bindLongPress(elementId, callbackRef, fieldKey, options = {}) {
    const element = typeof document !== 'undefined' ? document.getElementById(elementId) : null;
    if (!element) {
        return () => { };
    }

    const settings = {
        longPressMs: Number.isFinite(options.longPressMs) ? options.longPressMs : 480,
        moveThresholdPx: Number.isFinite(options.moveThresholdPx) ? options.moveThresholdPx : 10,
        language: options.language || 'zh-CN'
    };

    const handlers = {
        pointerdown: event => handlePointerDown(event, elementId, element, callbackRef, fieldKey, settings),
        pointermove: event => handlePointerMove(event),
        pointerup: () => handlePointerUp(),
        pointercancel: () => handlePointerCancel(),
        pointerleave: () => handlePointerLeave(),
        contextmenu: event => handleContextMenu(event)
    };

    element.addEventListener('pointerdown', handlers.pointerdown);
    element.addEventListener('pointermove', handlers.pointermove);
    element.addEventListener('pointerup', handlers.pointerup);
    element.addEventListener('pointercancel', handlers.pointercancel);
    element.addEventListener('pointerleave', handlers.pointerleave);
    element.addEventListener('contextmenu', handlers.contextmenu);

    const binding = {
        element,
        cleanup: () => {
            element.removeEventListener('pointerdown', handlers.pointerdown);
            element.removeEventListener('pointermove', handlers.pointermove);
            element.removeEventListener('pointerup', handlers.pointerup);
            element.removeEventListener('pointercancel', handlers.pointercancel);
            element.removeEventListener('pointerleave', handlers.pointerleave);
            element.removeEventListener('contextmenu', handlers.contextmenu);

            if (activeLongPress && activeLongPress.elementId === elementId) {
                cancelLongPress(activeLongPress, false);
            }
        }
    };

    longPressBindings.set(elementId, binding);
    ensureGlobalListeners();

    return () => {
        if (longPressBindings.get(elementId) === binding) {
            unbindLongPress(elementId);
        }
    };
}

export function unbindLongPress(elementId) {
    const binding = longPressBindings.get(elementId);
    if (!binding) {
        return;
    }

    binding.cleanup();
    longPressBindings.delete(elementId);
    releaseGlobalListeners();
}

export function unbindAllLongPress() {
    for (const elementId of Array.from(longPressBindings.keys())) {
        const binding = longPressBindings.get(elementId);
        if (binding) {
            binding.cleanup();
        }
        longPressBindings.delete(elementId);
    }

    if (activeLongPress) {
        cancelLongPress(activeLongPress, false);
    }

    releaseGlobalListeners();
}

export function start(elementId, callbackRef, fieldKey, language = 'zh-CN', options = {}) {
    resetActiveSession();

    const details = getSupportDetails();
    if (!details.recognition || !details.microphone) {
        notifyDirect(callbackRef, 'OnSpeechError', {
            code: 'unsupported',
            message: details.microphone
                ? '当前浏览器不支持语音识别，请使用 Chrome / Edge 等支持 Web Speech API 的浏览器，或手动输入。'
                : (details.secureContext
                    ? '当前环境不支持麦克风访问，请更换主流浏览器或手动输入。'
                    : '当前页面不是安全上下文，请通过 HTTPS 或 localhost 打开后再使用语音输入。')
        });
        return false;
    }

    const element = typeof document !== 'undefined' ? document.getElementById(elementId) : null;
    if (!element) {
        notifyDirect(callbackRef, 'OnSpeechError', {
            code: 'element-missing',
            message: '未找到对应的输入框，请刷新页面后重试或手动输入。'
        });
        return false;
    }

    const rawValue = typeof element.value === 'string' ? element.value : '';
    const requestedStart = Number.isFinite(options.insertStart) ? options.insertStart : rawValue.length;
    const insertStart = Math.max(0, Math.min(requestedStart, rawValue.length));
    const requestedEnd = Number.isFinite(options.insertEnd) ? options.insertEnd : insertStart;
    const insertEnd = Math.max(insertStart, Math.min(requestedEnd, rawValue.length));

    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const session = {
        id: ++nextSessionId,
        element,
        callbackRef,
        fieldKey,
        language,
        prefix: rawValue.slice(0, insertStart),
        suffix: rawValue.slice(insertEnd),
        insertOffset: insertStart,
        finalText: '',
        interimText: '',
        nextFinalIndex: 0,
        recognition: null,
        stopRequested: false,
        finalized: false,
        ended: false,
        lastError: null,
        restartTimer: null
    };

    currentSession = session;

    try {
        const recognition = new Recognition();
        session.recognition = recognition;

        recognition.lang = language;
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;

        recognition.onstart = () => {
            notify(session, 'OnSpeechStarted', { fieldKey: session.fieldKey });
        };

        recognition.onresult = event => {
            const results = event.results;
            let finalChunk = '';

            for (let i = session.nextFinalIndex; i < results.length; i++) {
                if (results[i].isFinal) {
                    finalChunk += results[i][0]?.transcript ?? '';
                    session.nextFinalIndex = i + 1;
                }
            }

            let interimChunk = '';
            for (let i = session.nextFinalIndex; i < results.length; i++) {
                if (!results[i].isFinal) {
                    interimChunk += results[i][0]?.transcript ?? '';
                }
            }

            session.finalText += finalChunk;
            session.interimText = interimChunk;
            pushValue(session);
        };

        recognition.onerror = event => {
            const code = event.error || 'unknown';
            session.lastError = code;

            if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
                microphonePermissionGranted = false;
            }

            if (code === 'aborted' && session.stopRequested) {
                return;
            }

            notify(session, 'OnSpeechError', describeSpeechError(code));

            if (code !== 'aborted') {
                session.stopRequested = true;
                try {
                    recognition.stop();
                } catch {
                    finalize(session);
                }
            }
        };

        recognition.onend = () => {
            if (currentSession !== session || session.finalized) {
                return;
            }

            session.ended = true;

            if (session.interimText) {
                session.finalText += session.interimText;
                session.interimText = '';
                pushValue(session);
            }

            if (session.stopRequested || session.lastError) {
                finalize(session);
                return;
            }

            session.nextFinalIndex = 0;
            session.restartTimer = window.setTimeout(() => {
                session.restartTimer = null;
                if (currentSession !== session || session.stopRequested || session.finalized) {
                    return;
                }

                try {
                    recognition.start();
                } catch {
                    notify(session, 'OnSpeechError', {
                        code: 'restart-failed',
                        message: '语音识别连接中断，请重新长按输入框或手动输入。'
                    });
                    finalize(session);
                }
            }, 250);
        };

        recognition.start();
        return true;
    } catch {
        notify(session, 'OnSpeechError', {
            code: 'start-failed',
            message: '无法启动语音识别，请检查麦克风权限后重新长按或手动输入。'
        });
        finalize(session);
        return false;
    }
}

export function stop() {
    const session = currentSession;
    if (!session) {
        return;
    }

    session.stopRequested = true;

    if (session.restartTimer !== null) {
        window.clearTimeout(session.restartTimer);
        session.restartTimer = null;
    }

    if (session.recognition) {
        try {
            session.recognition.stop();
        } catch {
            finalize(session);
        }
    } else {
        finalize(session);
    }
}

function handlePointerDown(event, elementId, element, callbackRef, fieldKey, settings) {
    if (event.button !== 0 || event.isPrimary === false) {
        return;
    }

    if (activeLongPress) {
        cancelLongPress(activeLongPress, false);
    }

    const selection = readSelection(element);
    const details = getSupportDetails();
    const press = {
        elementId,
        element,
        callbackRef,
        fieldKey,
        settings,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startedAt: Date.now(),
        selectionStart: selection.start,
        selectionEnd: selection.end,
        timer: null,
        triggered: false,
        cancelled: false,
        waitingForPermission: false,
        permissionResult: null,
        support: details,
        supportError: null,
        hasPointerCapture: false
    };

    activeLongPress = press;
    notifyDirect(callbackRef, 'OnLongPressPending', { fieldKey });

    try {
        element.setPointerCapture(event.pointerId);
        press.hasPointerCapture = true;
    } catch {
        press.hasPointerCapture = false;
    }

    if (!details.recognition || !details.microphone) {
        press.supportError = details.microphone
            ? '当前浏览器不支持语音识别，请使用 Chrome / Edge 等支持 Web Speech API 的浏览器，或手动输入。'
            : (details.secureContext
                ? '当前环境不支持麦克风访问，请更换主流浏览器或手动输入。'
                : '当前页面不是安全上下文，请通过 HTTPS 或 localhost 打开后再使用语音输入。');
    } else {
        requestMicrophonePermission()
            .then(result => {
                if (activeLongPress !== press || press.cancelled) {
                    return;
                }

                press.permissionResult = result;
                if (press.waitingForPermission || Date.now() - press.startedAt >= settings.longPressMs) {
                    tryTrigger(press);
                }
            })
            .catch(() => {
                if (activeLongPress === press && !press.cancelled) {
                    press.permissionResult = { granted: false, message: '无法访问麦克风，请检查浏览器权限设置后重试，或手动输入。' };
                    tryTrigger(press);
                }
            });
    }

    press.timer = window.setTimeout(() => tryTrigger(press), settings.longPressMs);
}

function handlePointerMove(event) {
    const press = activeLongPress;
    if (!press || press.cancelled || press.triggered) {
        return;
    }

    const distance = Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
    if (distance > press.settings.moveThresholdPx) {
        cancelLongPress(press);
    }
}

function handlePointerUp() {
    const press = activeLongPress;
    if (!press) {
        return;
    }

    if (press.triggered) {
        stop();
        finishLongPress(press);
    } else {
        cancelLongPress(press);
    }
}

function handlePointerCancel() {
    const press = activeLongPress;
    if (!press) {
        return;
    }

    if (press.triggered) {
        stop();
    }

    cancelLongPress(press, false);
}

function handlePointerLeave() {
    const press = activeLongPress;
    if (press && !press.triggered) {
        cancelLongPress(press);
    }
}

function handleContextMenu(event) {
    if (activeLongPress) {
        event.preventDefault();
    }
}

function tryTrigger(press) {
    if (activeLongPress !== press || press.cancelled || press.triggered) {
        return;
    }

    if (press.timer !== null) {
        window.clearTimeout(press.timer);
        press.timer = null;
    }

    if (!press.support.recognition || !press.support.microphone) {
        notifyDirect(press.callbackRef, 'OnSpeechError', {
            code: 'unsupported',
            message: press.supportError || '当前环境不支持语音识别，请手动输入。'
        });
        cancelLongPress(press, false);
        return;
    }

    if (!press.permissionResult) {
        press.waitingForPermission = true;
        notifyDirect(press.callbackRef, 'OnLongPressPending', { fieldKey: press.fieldKey });
        return;
    }

    if (!press.permissionResult.granted) {
        notifyDirect(press.callbackRef, 'OnSpeechError', {
            code: 'permission',
            message: press.permissionResult.message || '无法访问麦克风，请检查权限后重试，或手动输入。'
        });
        cancelLongPress(press, false);
        return;
    }

    press.triggered = true;

    try {
        if (typeof window.getSelection === 'function') {
            window.getSelection()?.removeAllRanges();
        }
    } catch {
        // 清除选区失败时不影响识别
    }

    const started = start(press.elementId, press.callbackRef, press.fieldKey, press.settings.language, {
        insertStart: press.selectionStart,
        insertEnd: press.selectionEnd
    });

    if (!started) {
        cancelLongPress(press, false);
    }
}

function cancelLongPress(press, notifyCancelled = true) {
    if (!press || press.cancelled) {
        return;
    }

    press.cancelled = true;

    if (press.timer !== null) {
        window.clearTimeout(press.timer);
        press.timer = null;
    }

    releasePointerCapture(press);

    if (activeLongPress === press) {
        activeLongPress = null;
    }

    if (notifyCancelled && !press.triggered) {
        notifyDirect(press.callbackRef, 'OnLongPressCancelled', { fieldKey: press.fieldKey });
    }
}

function finishLongPress(press) {
    if (press.timer !== null) {
        window.clearTimeout(press.timer);
        press.timer = null;
    }

    releasePointerCapture(press);

    if (activeLongPress === press) {
        activeLongPress = null;
    }
}

function releasePointerCapture(press) {
    if (!press.hasPointerCapture) {
        return;
    }

    try {
        press.element.releasePointerCapture(press.pointerId);
    } catch {
        // 指针已释放时忽略异常
    }
    press.hasPointerCapture = false;
}

function readSelection(element) {
    const length = typeof element.value === 'string' ? element.value.length : 0;

    try {
        if (typeof element.selectionStart === 'number') {
            return {
                start: element.selectionStart,
                end: typeof element.selectionEnd === 'number' ? element.selectionEnd : element.selectionStart
            };
        }
    } catch {
        // 某些输入类型不支持读取选区时回退到末尾插入
    }

    return { start: length, end: length };
}

function ensureGlobalListeners() {
    if (globalListenersBound || typeof window === 'undefined') {
        return;
    }

    window.addEventListener('blur', handleGlobalCancel);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    globalListenersBound = true;
}

function releaseGlobalListeners() {
    if (globalListenersBound && longPressBindings.size === 0 && typeof window !== 'undefined') {
        window.removeEventListener('blur', handleGlobalCancel);
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
        globalListenersBound = false;
    }
}

function handleGlobalCancel() {
    const press = activeLongPress;
    if (!press) {
        return;
    }

    if (press.triggered) {
        stop();
    }

    cancelLongPress(press, false);
}

function handleVisibilityChange() {
    if (typeof document !== 'undefined' && document.hidden) {
        handleGlobalCancel();
    }
}

function pushValue(session) {
    if (session.finalized) {
        return;
    }

    const recognizedText = `${session.finalText}${session.interimText}`;
    const value = `${session.prefix}${recognizedText}${session.suffix}`;

    if (session.element && session.element.value !== value) {
        session.element.value = value;
        session.element.dispatchEvent(new Event('input', { bubbles: true }));

        try {
            const caret = session.insertOffset + recognizedText.length;
            session.element.setSelectionRange(caret, caret);
        } catch {
            // 不支持设置选区的输入类型忽略
        }
    }

    notify(session, 'OnSpeechResult', {
        fieldKey: session.fieldKey,
        value,
        finalText: session.finalText,
        interimText: session.interimText
    });
}

function resetActiveSession() {
    const session = currentSession;
    if (!session) {
        return;
    }

    session.stopRequested = true;
    session.ended = true;

    if (session.restartTimer !== null) {
        window.clearTimeout(session.restartTimer);
        session.restartTimer = null;
    }

    if (session.recognition) {
        try {
            session.recognition.abort();
        } catch {
            // 识别实例已结束时忽略中止异常
        }
    }

    finalize(session);
}

function finalize(session) {
    if (session.finalized) {
        return;
    }

    session.finalized = true;

    if (session.restartTimer !== null) {
        window.clearTimeout(session.restartTimer);
        session.restartTimer = null;
    }

    if (session.recognition) {
        if (!session.ended) {
            try {
                session.recognition.abort();
            } catch {
                // 识别实例已结束时忽略中止异常
            }
        }

        session.recognition.onstart = null;
        session.recognition.onresult = null;
        session.recognition.onerror = null;
        session.recognition.onend = null;
        session.recognition = null;
    }

    if (currentSession === session) {
        currentSession = null;
    }

    notify(session, 'OnSpeechStopped', { fieldKey: session.fieldKey });
}

function notify(session, method, payload) {
    if (session.finalized && method !== 'OnSpeechStopped') {
        return;
    }

    notifyDirect(session.callbackRef, method, payload);
}

function notifyDirect(callbackRef, method, payload) {
    if (!callbackRef || typeof callbackRef.invokeMethodAsync !== 'function') {
        return;
    }

    const promise = callbackRef.invokeMethodAsync(method, payload);
    if (promise && typeof promise.catch === 'function') {
        promise.catch(() => { });
    }
}

function describeMediaError(error) {
    const name = error && error.name ? error.name : '';

    switch (name) {
        case 'NotAllowedError':
        case 'PermissionDeniedError':
            return '麦克风权限被拒绝。请在浏览器地址栏的权限设置中允许麦克风访问，然后重试；也可以手动输入。';
        case 'NotFoundError':
        case 'DevicesNotFoundError':
            return '未检测到可用的麦克风设备，请连接麦克风后重试或手动输入。';
        case 'NotReadableError':
        case 'TrackStartError':
            return '麦克风被其他程序占用，请关闭占用设备的应用后重试或手动输入。';
        case 'SecurityError':
            return '浏览器因安全策略拒绝访问麦克风。请通过 HTTPS 或 localhost 打开页面，或手动输入。';
        case 'OverconstrainedError':
            return '当前麦克风设备不满足使用要求，请更换设备后重试或手动输入。';
        default:
            return '无法访问麦克风，请检查设备与浏览器权限设置后重试，或手动输入。';
    }
}

function describeSpeechError(code) {
    switch (code) {
        case 'not-allowed':
        case 'service-not-allowed':
            return {
                code,
                message: '麦克风权限被拒绝或语音服务被禁用。请允许浏览器使用麦克风后重新长按输入框；iOS Safari 对语音识别支持有限，建议改用 Chrome / Edge 或手动输入。'
            };
        case 'audio-capture':
            return { code, message: '未检测到可用的麦克风设备，请连接麦克风后重新长按输入框或手动输入。' };
        case 'network':
            return { code, message: '语音识别需要网络连接，请检查网络后重新长按输入框或手动输入。' };
        case 'no-speech':
            return { code, message: '未检测到语音内容，请靠近麦克风后重新长按输入框，或手动输入。' };
        case 'language-not-supported':
            return { code, message: '当前浏览器不支持所选语音识别语言，请手动输入。' };
        case 'bad-grammar':
            return { code, message: '语音识别服务暂时不可用，请稍后重新长按输入框或手动输入。' };
        case 'aborted':
            return { code, message: '语音输入已中止，请重新长按输入框。' };
        default:
            return { code, message: `语音识别失败（${code}），请重新长按输入框或手动输入。` };
    }
}
