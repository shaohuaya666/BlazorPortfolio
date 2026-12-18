let currentSession = null;
let nextSessionId = 0;
let microphonePermissionGranted = false;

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

export function start(elementId, callbackRef, fieldKey, language = 'zh-CN') {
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

    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const session = {
        id: ++nextSessionId,
        element,
        callbackRef,
        fieldKey,
        language,
        baseText: typeof element.value === 'string' ? element.value : '',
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
                } catch (error) {
                    notify(session, 'OnSpeechError', {
                        code: 'restart-failed',
                        message: '语音识别连接中断，请重新点击语音输入或手动输入。'
                    });
                    finalize(session);
                }
            }, 250);
        };

        recognition.start();
        return true;
    } catch (error) {
        notify(session, 'OnSpeechError', {
            code: 'start-failed',
            message: '无法启动语音识别，请检查麦克风权限后重试或手动输入。'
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

function pushValue(session) {
    if (session.finalized) {
        return;
    }

    const value = `${session.baseText}${session.finalText}${session.interimText}`;

    if (session.element && session.element.value !== value) {
        session.element.value = value;
        session.element.dispatchEvent(new Event('input', { bubbles: true }));
    }

    notify(session, 'OnSpeechResult', {
        fieldKey: session.fieldKey,
        value,
        finalText: session.finalText,
        interimText: session.interimText
    });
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
                message: '麦克风权限被拒绝或语音服务被禁用。请允许浏览器使用麦克风后重试；iOS Safari 对语音识别支持有限，建议改用 Chrome / Edge 或手动输入。'
            };
        case 'audio-capture':
            return { code, message: '未检测到可用的麦克风设备，请连接麦克风后重试或手动输入。' };
        case 'network':
            return { code, message: '语音识别需要网络连接，请检查网络后重试或手动输入。' };
        case 'no-speech':
            return { code, message: '未检测到语音内容，请靠近麦克风后重新点击语音输入，或手动输入。' };
        case 'language-not-supported':
            return { code, message: '当前浏览器不支持所选语音识别语言，请手动输入。' };
        case 'bad-grammar':
            return { code, message: '语音识别服务暂时不可用，请稍后重试或手动输入。' };
        case 'aborted':
            return { code, message: '语音输入已中止，请重新点击语音输入。' };
        default:
            return { code, message: `语音识别失败（${code}），请重试或手动输入。` };
    }
}
