/* 登录与注册共享同一套请求、身份和跳转规则。 */
        const query = new URLSearchParams(location.search);
        const requested = query.get('redirect') || query.get('next');
        const desktopMotion = window.matchMedia('(min-width: 1024px) and (prefers-reduced-motion: no-preference)');
        const field = id => document.getElementById(id);
        let submitting = false;
        let pendingFrame = false;
        let blurTimer;

        // ===== GLOBAL STATE =====
        let mouseX = 0, mouseY = 0;
        let isTyping = false;
        let isLookingAtEachOther = false;
        let showPassword = false;
        let passwordLength = 0;
        const purpleChar = document.getElementById('purpleChar');
        const purpleEyes = document.getElementById('purpleEyes');
        const blackEyes = document.getElementById('blackEyes');
        const orangeEyes = document.getElementById('orangeEyes');
        const yellowEyes = document.getElementById('yellowEyes');

        // ===== MOUSE TRACKING =====
        document.addEventListener('mousemove', (e) => {
            if (!desktopMotion.matches || document.hidden) return;
            mouseX = e.clientX;
            mouseY = e.clientY;
            if (pendingFrame) return;
            pendingFrame = true;
            requestAnimationFrame(() => {
                pendingFrame = false;
                updateBodyLean();
            });
        });

        function getEyeCenter(el) {
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }

        function calcPupil(el, maxDist, fx, fy) {
            if (fx !== undefined && fy !== undefined) return { x: fx, y: fy };
            const c = getEyeCenter(el);
            const dx = mouseX - c.x, dy = mouseY - c.y;
            const dist = Math.min(Math.sqrt(dx * dx + dy * dy), maxDist);
            const angle = Math.atan2(dy, dx);
            return { x: Math.cos(angle) * dist, y: Math.sin(angle) * dist };
        }

        function updateAllEyes() {
            if (!desktopMotion.matches || document.hidden) return;
            purpleEyes.querySelectorAll('.eye-white .pupil').forEach(p => {
                const pos = calcPupil(p.parentElement, 5,
                    (showPassword && passwordLength > 0) ? -4 : (isLookingAtEachOther ? 3 : undefined),
                    (showPassword && passwordLength > 0) ? -4 : (isLookingAtEachOther ? 4 : undefined));
                p.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
            });

            blackEyes.querySelectorAll('.eye-white .pupil').forEach(p => {
                const pos = calcPupil(p.parentElement, 4,
                    (showPassword && passwordLength > 0) ? -4 : (isLookingAtEachOther ? 0 : undefined),
                    (showPassword && passwordLength > 0) ? -4 : (isLookingAtEachOther ? -4 : undefined));
                p.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
            });

            const orangeChar = document.getElementById('orangeChar');
            orangeEyes.querySelectorAll('.pupil').forEach(p => {
                const pos = calcPupil(orangeChar, 5,
                    (showPassword && passwordLength > 0) ? -5 : undefined,
                    (showPassword && passwordLength > 0) ? -4 : undefined);
                p.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
            });

            const yellowChar = document.getElementById('yellowChar');
            yellowEyes.querySelectorAll('.pupil').forEach(p => {
                const pos = calcPupil(yellowChar, 5,
                    (showPassword && passwordLength > 0) ? -5 : undefined,
                    (showPassword && passwordLength > 0) ? -4 : undefined);
                p.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
            });
        }

        function calcBodySkew(el) {
            const r = el.getBoundingClientRect();
            const dx = mouseX - (r.left + r.width / 2);
            return Math.max(-6, Math.min(6, -dx / 120));
        }

        function updateBodyLean() {
            if (!desktopMotion.matches || document.hidden) return;
            const blackChar = document.getElementById('blackChar');
            const orangeChar = document.getElementById('orangeChar');
            const yellowChar = document.getElementById('yellowChar');

            if (showPassword && passwordLength > 0) {
                purpleChar.style.transform = 'skewX(0deg)';
                blackChar.style.transform = 'skewX(0deg)';
                orangeChar.style.transform = 'skewX(0deg)';
                yellowChar.style.transform = 'skewX(0deg)';
            } else if (isLookingAtEachOther) {
                purpleChar.style.transform = `skewX(${calcBodySkew(purpleChar)-12}deg) translateX(40px)`;
                blackChar.style.transform = `skewX(${calcBodySkew(blackChar)*1.5+10}deg) translateX(20px)`;
                orangeChar.style.transform = `skewX(${calcBodySkew(orangeChar)}deg)`;
                yellowChar.style.transform = `skewX(${calcBodySkew(yellowChar)}deg)`;
            } else if (isTyping) {
                purpleChar.style.transform = `skewX(${calcBodySkew(purpleChar)-12}deg) translateX(40px)`;
                blackChar.style.transform = `skewX(${calcBodySkew(blackChar)*1.5}deg)`;
                orangeChar.style.transform = `skewX(${calcBodySkew(orangeChar)}deg)`;
                yellowChar.style.transform = `skewX(${calcBodySkew(yellowChar)}deg)`;
            } else {
                purpleChar.style.transform = `skewX(${calcBodySkew(purpleChar)}deg)`;
                blackChar.style.transform = `skewX(${calcBodySkew(blackChar)}deg)`;
                orangeChar.style.transform = `skewX(${calcBodySkew(orangeChar)}deg)`;
                yellowChar.style.transform = `skewX(${calcBodySkew(yellowChar)}deg)`;
            }
            updateAllEyes();
        }

        function onFieldFocus() {
            if (!desktopMotion.matches) return;
            clearTimeout(blurTimer);
            isTyping = true;
            isLookingAtEachOther = true;
            purpleChar.style.height = '440px';
            purpleEyes.style.left = '55px'; purpleEyes.style.top = '65px';
            blackEyes.style.left = '32px'; blackEyes.style.top = '12px';
            updateAllEyes();
        }

        function onFieldBlur() {
            if (!desktopMotion.matches) return;
            isTyping = false;
            blurTimer = setTimeout(() => {
                isLookingAtEachOther = false;
                purpleChar.style.height = '400px';
                purpleEyes.style.left = '45px'; purpleEyes.style.top = '40px';
                blackEyes.style.left = '26px'; blackEyes.style.top = '32px';
                updateAllEyes();
            }, 200);
        }

        function onFieldInput() {
            if (!desktopMotion.matches) return;
            isTyping = isLookingAtEachOther = true;
            purpleChar.style.height = '440px';
            purpleEyes.style.left = '55px'; purpleEyes.style.top = '65px';
            blackEyes.style.left = '32px'; blackEyes.style.top = '12px';
            updateAllEyes();
            clearTimeout(window._typingTimer);
            window._typingTimer = setTimeout(() => {
                isLookingAtEachOther = false;
                if (isTyping) { purpleChar.style.height = '440px'; }
                updateAllEyes();
            }, 1000);
        }

        function onPasswordInput() {
            if (!desktopMotion.matches) return;
            passwordLength = field('loginPassword').value.length;
            if (!showPassword && passwordLength > 0) {
                isTyping = isLookingAtEachOther = true;
                purpleChar.style.height = '440px';
                purpleEyes.style.left = '55px'; purpleEyes.style.top = '65px';
                blackEyes.style.left = '32px'; blackEyes.style.top = '12px';
            }
            if (showPassword && passwordLength > 0) {
                purpleChar.style.height = '400px';
                purpleEyes.style.left = '20px'; purpleEyes.style.top = '35px';
                blackEyes.style.left = '10px'; blackEyes.style.top = '28px';
                orangeEyes.style.left = '50px'; orangeEyes.style.top = '85px';
                yellowEyes.style.left = '20px'; yellowEyes.style.top = '35px';
            }
            updateAllEyes();
        }

        function maskPassword(id,visible) {
            const control = field(id);
            control.type = visible ? 'text' : 'password';
            const button = field(id + 'Toggle');
            button.setAttribute('aria-pressed', String(visible));
            button.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
            button.textContent = visible ? '隐藏' : '显示';
        }

        function togglePassword(id) {
            showPassword = field(id).type === 'password';
            maskPassword(id, showPassword);
            passwordLength = field(id).value.length;
            updateBodyLean();
        }

        // 保留原有角色反馈，窄屏、隐藏页面和减少动态效果模式下不执行动画。
        function blink(id) {
            setTimeout(() => {
                if (desktopMotion.matches && !document.hidden) {
                    const eyes = field(id).querySelectorAll('.eye-white');
                    eyes.forEach(eye => eye.style.height = '2px');
                    setTimeout(() => eyes.forEach(eye => eye.style.height = ''), 150);
                }
                if (desktopMotion.matches) blink(id);
            }, Math.random() * 4000 + 3000);
        }
        function startMotion() {
            if (!desktopMotion.matches) return;
            blink('purpleEyes');
            blink('blackEyes');
            updateBodyLean();
        }
        desktopMotion.addEventListener('change', startMotion);
        startMotion();

        function passwordChecks(value) {
            const groups = [/[a-z]/, /[A-Z]/, /\p{Nd}/u, /[^\p{L}\p{N}\s]/u];
            return [
                ['reqLen', Array.from(value).length >= 8, '密码至少 8 个字符'],
                ['reqTypes', groups.filter(group => group.test(value)).length >= 3, '大小写字母、数字、特殊字符中至少包含三类'],
                ['reqSpace', !/\s/.test(value), '密码不能包含空白字符']
            ];
        }

        function validatePasswordStrength(value) {
            return passwordChecks(value).filter(check => !check[1]).map(check => check[2]);
        }

        function onRegPasswordInput() {
            const value = field('regPassword').value;
            passwordLength = value.length;
            const bar = field('pwStrengthBar');
            const text = field('pwStrengthText');
            const checks = passwordChecks(value);
            field('pwRequirements').style.display = value ? 'block' : 'none';
            const passed = checks.filter(check => check[1]).length;
            bar.style.width = value ? Math.round(100 * passed / checks.length) + '%' : '0%';
            bar.style.background = passed === checks.length ? '#167441' : '#b45309';
            text.style.color = bar.style.background;
            text.textContent = !value ? '' : passed === checks.length ? '已满足密码要求' : '已满足 ' + passed + ' 项，共 3 项';
            for (const [id, pass, hint] of checks) {
                field(id).style.color = pass ? '#166534' : '#9f302a';
                field(id).textContent = (pass ? '✓ ' : '○ ') + hint;
            }
            updateBodyLean();
        }

        function switchTab(tab) {
            if (submitting) return;
            for (const name of ['Login', 'Register']) {
                const active = name.toLowerCase() === tab;
                const button = field('tab' + name);
                button.classList.toggle('active', active);
                button.setAttribute('aria-selected', String(active));
                button.tabIndex = active ? 0 : -1;
                field(name.toLowerCase() + 'Form').classList.toggle('active', active);
            }
            hideAllMessages();
            maskPassword('loginPassword', false);
            maskPassword('regPassword', false);
            isTyping = isLookingAtEachOther = showPassword = false;
            passwordLength = 0;
            purpleChar.style.height = '400px';
            purpleEyes.style.left = '45px'; purpleEyes.style.top = '40px';
            blackEyes.style.left = '26px'; blackEyes.style.top = '32px';
            orangeEyes.style.left = '82px'; orangeEyes.style.top = '90px';
            yellowEyes.style.left = '52px'; yellowEyes.style.top = '40px';
            updateBodyLean();
        }

        for (const id of ['tabLogin', 'tabRegister']) {
            field(id).addEventListener('keydown', e => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) || submitting) return;
                e.preventDefault();
                const login = e.key === 'Home' || (e.key !== 'End' && id === 'tabRegister');
                switchTab(login ? 'login' : 'register');
                field(login ? 'tabLogin' : 'tabRegister').focus();
            });
        }

        function hideAllMessages() {
            for (const id of ['loginError','loginSuccess','registerError','registerSuccess']) {
                field(id).classList.remove('show');
                field(id).textContent = '';
            }
        }
        function showMessage(id, message, focusId) {
            field(id).textContent = message;
            field(id).classList.add('show');
            if (focusId) field(focusId).focus();
        }
        function setBusy(busy) {
            submitting = busy;
            for (const id of ['tabLogin','tabRegister','loginBtn','registerBtn']) field(id).disabled = busy;
            for (const id of ['loginUsername','loginPassword','regUsername','regPhone','regPassword','regConfirmPassword']) {
                field(id).readOnly = busy;
            }
            field('rememberMe').disabled = busy;
            field('loginBtn').textContent = busy ? '登录中…' : '登 录';
            field('registerBtn').textContent = busy ? '注册中…' : '注 册';
        }
        function destination(user) {
            const admin = user.role === 'admin';
            if (user.must_change_password) return admin ? '/admin' : '/client/#settings';
            if (!requested) return admin ? '/admin' : '/client';
            const target = WBApi.safeRedirect(requested);
            if (!admin && /^\/admin(?:[/?#]|$)/.test(target)) return '/client';
            return target;
        }
        async function sendAuth(route, payload) {
            const result = await WBApi.post('/api/auth/' + route, payload, { anonymous: true });
            if (!result?.success || !result.data) throw new Error(result?.detail || '未收到有效响应，请稍后重试');
            return result.data;
        }
        async function handleLogin(event) {
            event.preventDefault();
            if (submitting) return;
            hideAllMessages();
            const username = field('loginUsername').value.trim();
            const password = field('loginPassword').value;
            const remember = field('rememberMe').checked;
            if (!username || !password) {
                showMessage('loginError','请输入用户名和密码',username ? 'loginPassword' : 'loginUsername');
                return;
            }
            setBusy(true);
            try {
                const user = await sendAuth('login', { username, password });
                WBApi.setSession(user, remember);
                field('loginPassword').value = '';
                maskPassword('loginPassword', false);
                showMessage('loginSuccess', user.must_change_password ? '请先修改初始密码。' : '登录成功，正在进入系统…');
                window.location.replace(destination(user));
            } catch (err) {
                setBusy(false);
                showMessage('loginError', err.message || '登录失败，请重试', 'loginPassword');
            }
        }

        async function handleRegister(event) {
            event.preventDefault();
            if (submitting) return;
            hideAllMessages();
            const username = field('regUsername').value.trim();
            const password = field('regPassword').value;
            const confirm = field('regConfirmPassword').value;
            const phone = field('regPhone').value.trim();
            if (!/^[\p{L}\p{N}_]{2,50}$/u.test(username)) {
                showMessage('registerError','用户名需为 2 至 50 个字符，可使用中文、字母、数字或下划线。','regUsername');
                return;
            }
            if (Array.from(phone).length > 20) {
                showMessage('registerError','手机号不能超过 20 个字符。','regPhone');
                return;
            }
            const errors = validatePasswordStrength(password);
            if (errors.length) {
                showMessage('registerError',errors.join('，'),'regPassword');
                return;
            }
            if (password !== confirm) {
                showMessage('registerError','两次输入的密码不一致。','regConfirmPassword');
                return;
            }
            setBusy(true);
            try {
                const user = await sendAuth('register', { username, password, ...(phone ? { phone } : {}) });
                for (const id of ['regUsername','regPhone','regPassword','regConfirmPassword','loginPassword']) field(id).value = '';
                field('rememberMe').checked = false;
                onRegPasswordInput();
                setBusy(false);
                switchTab('login');
                field('loginUsername').value = user.username || username;
                showMessage('loginSuccess', '注册成功，请使用刚设置的密码登录。', 'loginPassword');
            } catch (err) {
                setBusy(false);
                showMessage('registerError', err.message || '注册失败，请重试');
            }
        }

        switchTab(query.get('tab') === 'register' ? 'register' : 'login');
