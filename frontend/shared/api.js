/* Performance Eval Agent · 统一请求层
 * 提供：超时 / 指数退避重试（仅幂等 GET）/ 同 URL 并发去重 / 401 自动 refresh 并重放 /
 *      统一错误对象 {code, message, retryable, status, requestId} / 请求 ID 透传。
 */
(function (global) {
    'use strict';

    var CFG = global.APP_CONFIG || {};
    var API_CFG = CFG.api || {};
    var DEFAULT_TIMEOUT = API_CFG.timeout || 30000;
    var LONG_TIMEOUT = API_CFG.longTimeout || 120000;
    var MAX_RETRIES = API_CFG.maxRetries === undefined ? 2 : API_CFG.maxRetries;
    var BASE_DELAY = API_CFG.retryBaseDelay || 400;
    var MAX_DELAY = API_CFG.retryMaxDelay || 4000;

    function newRequestId() {
        var rand = Math.random().toString(36).slice(2, 10);
        return 'req_' + Date.now().toString(36) + '_' + rand;
    }

    var RETRYABLE_STATUS = { 408: 1, 425: 1, 429: 1, 500: 1, 502: 1, 503: 1, 504: 1 };

    function ApiError(message, meta) {
        var err = new Error(message);
        err.name = 'ApiError';
        err.code = (meta && meta.code) || 'unknown';
        err.status = (meta && meta.status) || 0;
        err.retryable = !!(meta && meta.retryable);
        err.requestId = (meta && meta.requestId) || '';
        err.payload = meta && meta.payload;
        return err;
    }

    var generation = 0;

    function tokenIn(store) {
        return store.getItem('token') || store.getItem('access_token') || store.getItem('auth_token') || '';
    }

    function authStore() {
        if (tokenIn(sessionStorage)) return sessionStorage;
        return tokenIn(localStorage) ? localStorage : sessionStorage;
    }

    function readToken() {
        try { return tokenIn(authStore()); } catch (e) { return ''; }
    }

    function readRefreshToken() {
        try { return authStore().getItem('refresh_token') || ''; } catch (e) { return ''; }
    }

    function getUser() {
        try { return readToken() ? JSON.parse(authStore().getItem('user')) : null; }
        catch (e) { return null; }
    }

    function updateSession(key, value) {
        var active = authStore(), previous = tokenIn(active);
        // 旧登录页会同时写两种存储。只同步属于同一次登录的副本。
        [sessionStorage, localStorage].forEach(function (store) {
            if (store !== active && (!previous || tokenIn(store) !== previous)) return;
            store.setItem(key, value);
        });
    }

    function writeAccessToken(token, refresh) {
        if (refresh) updateSession('refresh_token', refresh);
        var previous = readToken();
        updateSession('token', token);
        [sessionStorage, localStorage].forEach(function (store) {
            ['access_token', 'auth_token'].forEach(function (key) {
                if (previous && store.getItem(key) === previous) store.setItem(key, token);
            });
        });
    }

    function clearAuth() {
        generation++;
        ['token', 'access_token', 'auth_token', 'refresh_token', 'user', 'must_change_password',
         'aiGradeWorkflowSession', 'ai_selected_model'].forEach(function (key) {
            try { sessionStorage.removeItem(key); } catch (e) {}
            try { localStorage.removeItem(key); } catch (e) {}
        });
        try {
            for (var i = sessionStorage.length - 1; i >= 0; i--) {
                var key = sessionStorage.key(i);
                if (key && /^wb_(session|store):/.test(key)) sessionStorage.removeItem(key);
            }
        } catch (e) {}
        [global.WBStore, global.WBStoreSession].forEach(function (store) {
            if (store && store.invalidate) store.invalidate();
        });
    }

    function setSession(data, remember) {
        if (!data || !data.access_token) throw ApiError('登录响应中缺少访问令牌');
        clearAuth();
        var store = remember ? localStorage : sessionStorage;
        try {
            store.setItem('user', JSON.stringify({ id: data.user_id, username: data.username, role: data.role }));
            if (data.refresh_token) store.setItem('refresh_token', data.refresh_token);
            if (data.must_change_password) store.setItem('must_change_password', '1');
            store.setItem('token', data.access_token);
        } catch (error) {
            clearAuth();
            throw ApiError('浏览器无法保存登录信息，请允许本站使用本地存储');
        }
    }

    function safeRedirect(value) {
        var fallback = '/client';
        if (typeof value !== 'string' || !/^\/(?!\/)/.test(value) || /[\\\x00-\x1F\x7F]/.test(value)) return fallback;
        try {
            var target = new URL(value, 'https://local.invalid');
            if (target.origin !== 'https://local.invalid' ||
                !/^\/(client|workflow|questionnaire|admin|report)?\/?$/.test(target.pathname)) return fallback;
            return target.pathname + target.search + target.hash;
        } catch (error) { return fallback; }
    }

    function redirectToLogin() {
        if (location.pathname === CFG.routes?.login || location.pathname === '/login') return;
        var target = (CFG.routes && CFG.routes.login) || '/login';
        location.href = target + '?redirect=' + encodeURIComponent(safeRedirect(location.pathname + (location.search || '') + (location.hash || '')));
    }

    /* 首登未改密：后端用 403 + 该响应头表示。不能走 401 的「清 token 跳登录」，
       否则用户改不了密、也进不了系统，被死循环踢出。 */
    var PWD_CHANGE_HEADER = 'X-Password-Change-Required';

    /* 导出闸门：报告有缺章/步骤没跑完时后端返回 409 + 该响应头。
       前端在这里问一次「仍要导出」，确认后带 force 重放 —— 否则缺一章的会话
       会彻底导不出去，用户只能干看着。 */
    var EXPORT_BLOCKED_HEADER = 'X-Export-Blocked';

    function isExportBlocked(response) {
        try { return response.headers.get(EXPORT_BLOCKED_HEADER) === '1'; } catch (e) { return false; }
    }

    function isPasswordChangeRequired(response) {
        try { return response.headers.get(PWD_CHANGE_HEADER) === '1'; } catch (e) { return false; }
    }

    function redirectToChangePassword() {
        var target = (CFG.routes && CFG.routes.client) || '/client/';
        if (location.pathname.indexOf('/client') === 0) {
            location.hash = '#settings';
            return;
        }
        location.href = target + '#settings';
    }

    function delay(ms) {
        return new Promise(function (r) { setTimeout(r, ms); });
    }

    function backoff(attempt) {
        var base = Math.min(BASE_DELAY * Math.pow(2, attempt), MAX_DELAY);
        return base + Math.floor(Math.random() * 120);
    }

    function ApiClient(options) {
        options = options || {};
        this.getToken = options.getToken || readToken;
        this.getRefreshToken = options.getRefreshToken || readRefreshToken;
        this.onAuthFailure = options.onAuthFailure || function () { clearAuth(); redirectToLogin(); };
        /* 被强制改密时只跳转、不清 token —— 用户还要用这个 token 去调改密接口 */
        this.onPasswordChangeRequired = options.onPasswordChangeRequired || redirectToChangePassword;
        this._refreshing = null;
        this._inflight = Object.create(null); // key -> Promise（并发去重）
        this.metrics = { total: 0, failed: 0, retried: 0, refreshed: 0, deduped: 0 };
    }

    /* 核心请求。opts: {timeout, long, retries, dedupe, signal, headers, raw} */
    ApiClient.prototype.request = function (method, url, body, opts) {
        var self = this;
        opts = opts || {};
        var upper = String(method || 'GET').toUpperCase();
        var isGet = upper === 'GET' || upper === 'HEAD';
        // noTimeout：工作流步进动辄几分钟，调用方明确要求不设超时。
        // 注意超时只覆盖「等到响应头」，流式响应开始后本来就不受它影响。
        var timeout = opts.noTimeout ? 0 : (opts.timeout || (opts.long ? LONG_TIMEOUT : DEFAULT_TIMEOUT));
        var maxRetries = isGet ? (opts.retries === undefined ? MAX_RETRIES : opts.retries) : 0;
        var session = generation;
        var startedWith = opts.anonymous ? '' : self.getToken();
        var dedupe = !opts.signal && !opts.raw && !opts.headers && (opts.dedupe === undefined ? isGet : !!opts.dedupe);
        var dedupeKey = session + ' ' + startedWith + ' ' + upper + ' ' + url + ' ' + (body ? JSON.stringify(body) : '');

        if (dedupe && this._inflight[dedupeKey]) {
            this.metrics.deduped++;
            return this._inflight[dedupeKey];
        }

        var run = (function attempt(attemptNo, authRetried) {
            if (generation !== session && !opts.anonymous) return Promise.reject(ApiError('登录账号已切换', { code: 'abort' }));
            var sentWith = self.getToken();
            return self._send(upper, url, body, timeout, opts).then(function (value) {
                if (generation !== session && !opts.anonymous) throw ApiError('登录账号已切换', { code: 'abort' });
                return value;
            }).catch(function (err) {
                if (generation !== session && !opts.anonymous) throw ApiError('登录账号已切换', { code: 'abort' });
                if (err && err.name === 'AbortError') {
                    throw ApiError('请求已取消', { code: 'abort', retryable: false, requestId: err.requestId });
                }
                if (err && err.code === 'auth' && !opts.anonymous) {
                    if (authRetried) { self.onAuthFailure(); throw err; }
                    if (sentWith && sentWith !== self.getToken()) return attempt(attemptNo, true);
                    return self._refresh().then(function (ok) {
                        if (session !== generation) throw ApiError('登录账号已切换', { code: 'abort' });
                        if (!ok) { self.onAuthFailure(); throw err; }
                        return attempt(attemptNo, true);
                    });
                }
                var canRetry = err && err.retryable && attemptNo < maxRetries;
                if (!canRetry) throw err;
                self.metrics.retried++;
                return delay(backoff(attemptNo)).then(function () { return attempt(attemptNo + 1, authRetried); });
            });
        })(0, false);

        this.metrics.total++;
        if (dedupe) {
            this._inflight[dedupeKey] = run;
            var cleanup = function () { delete self._inflight[dedupeKey]; };
            run.then(cleanup, cleanup);
        }
        run.catch(function () { self.metrics.failed++; });
        return run;
    };

    ApiClient.prototype._send = function (method, url, body, timeout, opts) {
        var self = this;
        var requestId = newRequestId();
        var headers = Object.assign({}, opts.headers || {});
        var token = !opts.anonymous && this.getToken();
        if (token) headers['Authorization'] = 'Bearer ' + token;
        if (body !== undefined && body !== null && !(body instanceof FormData)) {
            headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        }
        headers['X-Request-ID'] = requestId;

        var controller = new AbortController();
        var timedOut = false;
        var timer = null;
        /* 超时用独立的 deferred 判定，不依赖 fetch 是否响应 abort */
        var timeoutPromise = timeout > 0 ? new Promise(function (_, reject) {
            timer = setTimeout(function () {
                timedOut = true;
                controller.abort();
                reject(ApiError('请求超时（' + Math.round(timeout / 1000) + ' 秒），请稍后重试', {
                    code: 'timeout', retryable: true, requestId: requestId
                }));
            }, timeout);
        }) : new Promise(function () {});   // 永不 settle：保留错误归一化，又不会自己 abort
        if (opts.signal) {
            if (opts.signal.aborted) controller.abort();
            else opts.signal.addEventListener('abort', function () { controller.abort(); }, { once: true });
        }

        var init = { method: method, headers: headers, signal: controller.signal };
        if (body !== undefined && body !== null) {
            init.body = (body instanceof FormData || typeof body === 'string')
                ? body : JSON.stringify(body);
        }

        var fetchPromise = fetch(url, init).then(function (response) {
            if (response.status === 401 || response.status === 403) {
                /* 先判「首登未改密」：它是 403，但语义不是登录失效 */
                if (response.status === 403 && isPasswordChangeRequired(response)) {
                    return response.json().catch(function () { return {}; }).then(function (payload) {
                        var err = ApiError((payload && payload.detail) || '首次登录请先修改初始密码', {
                            code: 'password_change_required', status: 403, retryable: false,
                            requestId: requestId, payload: payload
                        });
                        err.passwordChangeRequired = true;
                        if (self.onPasswordChangeRequired) self.onPasswordChangeRequired(err);
                        throw err;
                    });
                }
                return response.json().catch(function () { return {}; }).then(function (payload) {
                    if (response.status === 403) {
                        throw ApiError(payload.detail || '没有操作权限', {
                            code: 'forbidden', status: 403, requestId: requestId, payload: payload
                        });
                    }
                    throw ApiError((payload && payload.detail) || '登录状态已失效', {
                        code: 'auth', status: response.status, retryable: false, requestId: requestId, payload: payload
                    });
                });
            }
            if (opts.raw) {
                if (!response.ok && !opts.rawAll) {
                    throw ApiError('请求失败（HTTP ' + response.status + '）', {
                        code: 'http_' + response.status, status: response.status,
                        retryable: !!RETRYABLE_STATUS[response.status], requestId: requestId
                    });
                }
                return response;
            }
            return response.text().then(function (text) {
                var data = null;
                if (text) {
                    try { data = JSON.parse(text); } catch (e) { data = { detail: text }; }
                }
                if (!response.ok) {
                    var message = (data && (data.detail || data.message)) || ('请求失败：' + response.status);
                    if (Array.isArray(message)) {
                        message = message.map(function (item) { return item.msg || '参数格式有误'; }).join('，');
                    }
                    if (typeof message !== 'string') message = '请求未完成，请检查提交内容';
                    /* 导出闸门：先问一次「仍要导出」，用户确认后带 force 重放一次。
                       只重放一次（forceRetried），避免后端持续 409 时打成循环。 */
                    if (response.status === 409 && isExportBlocked(response)
                        && !opts.forceRetried
                        && body && typeof body === 'object' && !(body instanceof FormData)
                        && body.force === undefined
                        && typeof confirm === 'function'
                        && confirm(message + '\n\n仍要导出吗？缺失的章节会原样保留为一句占位说明。')) {
                        return self._send(method, url, Object.assign({}, body, { force: true }),
                            timeout, Object.assign({}, opts, { forceRetried: true }));
                    }
                    throw ApiError(message, {
                        code: 'http_' + response.status,
                        status: response.status,
                        retryable: !!RETRYABLE_STATUS[response.status],
                        requestId: response.headers.get('X-Request-ID') || requestId,
                        payload: data
                    });
                }
                var body2 = data || {};
                if (body2 && typeof body2 === 'object' && body2.request_id === undefined) {
                    body2.request_id = response.headers.get('X-Request-ID') || requestId;
                }
                return body2;
            });
        });
        /* 超时后 fetch 仍可能自行拒绝，这里吸收掉，避免未处理拒绝 */
        fetchPromise.catch(function () {});

        return Promise.race([fetchPromise, timeoutPromise]).then(function (value) {
            clearTimeout(timer);
            return value;
        }, function (err) {
            clearTimeout(timer);
            if (err && err.name === 'ApiError') throw err;
            if (timedOut) {
                throw ApiError('请求超时（' + Math.round(timeout / 1000) + ' 秒），请稍后重试', {
                    code: 'timeout', retryable: true, requestId: requestId
                });
            }
            if (err && err.name === 'AbortError') {
                throw ApiError('请求已取消', { code: 'abort', retryable: false, requestId: requestId });
            }
            throw ApiError('网络连接失败，请检查网络', {
                code: 'network', retryable: true, requestId: requestId
            });
        });
    };

    /* 401 后刷新令牌：多个并发 401 只触发一次刷新 */
    ApiClient.prototype._refresh = function () {
        var self = this;
        var session = generation;
        if (this._refreshing && this._refreshGeneration === session) return this._refreshing;
        var refreshToken = this.getRefreshToken();
        if (!refreshToken) return Promise.resolve(false);
        this._refreshGeneration = session;
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, DEFAULT_TIMEOUT);
        var pending = fetch(API_CFG.refreshPath || '/api/auth/refresh', {
            method: 'POST', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: refreshToken })
        }).then(function (res) {
            if (res.status === 401 || res.status === 403 || res.status === 422) return false;
            if (!res.ok) throw ApiError('暂时无法刷新登录，请稍后重试', { code: 'network', status: res.status });
            return res.json().then(function (data) {
                var token = data && data.data && data.data.access_token;
                if (!token || generation !== session || self.getRefreshToken() !== refreshToken) return false;
                writeAccessToken(token, data.data.refresh_token);
                self.metrics.refreshed++;
                return true;
            });
        }).catch(function (err) {
            if (err.name === 'ApiError') throw err;
            throw ApiError('网络异常，登录信息已保留，请重试', { code: 'network' });
        }).finally(function () {
            clearTimeout(timer);
            if (self._refreshing === pending) self._refreshing = null;
        });
        this._refreshing = pending;
        return pending;
    };

    ApiClient.prototype.get = function (url, opts) { return this.request('GET', url, null, opts); };
    ApiClient.prototype.post = function (url, body, opts) { return this.request('POST', url, body, opts); };
    ApiClient.prototype.put = function (url, body, opts) { return this.request('PUT', url, body, opts); };
    ApiClient.prototype.del = function (url, opts) { return this.request('DELETE', url, null, opts); };
    ApiClient.prototype.upload = function (url, formData, opts) {
        return this.request('POST', url, formData, Object.assign({ long: true }, opts || {}));
    };
    /* 需要「拿到原始 Response 自己处理」的场景（读流、看状态码）。
       仍然走统一层：带令牌、401 自动刷新并重放、错误归一化。 */
    ApiClient.prototype.raw = function (method, url, body, opts) {
        return this.request(method, url, body,
            Object.assign({ raw: true, rawAll: true }, opts || {}));
    };
    ApiClient.prototype.blob = function (url, opts) {
        return this.request('GET', url, null, Object.assign({ raw: true, long: true }, opts || {}));
    };
    /* 改密后服务端会补发一枚新令牌（旧令牌随 token_version 作废），
       调用方拿到后交给这里落盘，避免刚改完密码就被自己的 401 踢下线。 */
    ApiClient.prototype.setToken = function (token, refresh) {
        if (!token) return;
        writeAccessToken(token, refresh);
        [sessionStorage, localStorage].forEach(function (store) {
            if (tokenIn(store) === token) store.removeItem('must_change_password');
        });
    };
    ApiClient.prototype.getUser = getUser;
    ApiClient.prototype.setUser = function (user) { updateSession('user', JSON.stringify(user)); };
    ApiClient.prototype.setSession = setSession;
    ApiClient.prototype.clearAuth = clearAuth;
    ApiClient.prototype.safeRedirect = safeRedirect;

    global.WBApiClass = ApiClient;
    global.WBApi = new ApiClient();
})(window);
