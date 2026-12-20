/* 两个填写入口共用同一套题目、校验及序列化逻辑。只用原生表单控件，题干一律视作文本。 */
(function (global) {
    'use strict';

    const labels = { likert: '量表题', single_choice: '单选题', multiple_choice: '多选题', open_ended: '开放题' };
    const aliases = { radio: 'single_choice', single: 'single_choice', multiple: 'multiple_choice',
        checkbox: 'multiple_choice', text: 'open_ended' };
    const standard = ['非常不满意', '不满意', '一般', '满意', '非常满意'];
    let serial = 0;

    function newSubmissionId() {
        if (global.crypto?.randomUUID) return global.crypto.randomUUID();
        if (global.crypto?.getRandomValues) {
            return Array.from(global.crypto.getRandomValues(new Uint8Array(16)),
                b => b.toString(16).padStart(2, '0')).join('');
        }
        return 'batch-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    }

    function kind(question) {
        const raw = question.question_type || question.type || 'likert';
        return Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
    }

    function choices(question) {
        const values = question.scale_levels?.length ? question.scale_levels : question.options;
        if (!Array.isArray(values) || !values.length) return kind(question) === 'likert' ? standard : [];
        return values.map(option => typeof option === 'object' && option !== null
            ? String(option.label ?? option.text ?? '') : String(option));
    }

    const idOf = q => String(q.question_id ?? q.id ?? '');
    const titleOf = (q, i) => q.question_text || q.question || q.text || '问题 ' + (i + 1);
    function answerText(question, value) {
        if (!value) return '';
        if (kind(question) === 'open_ended') return value.text_answer ?? '';
        const options = choices(question);
        const indices = kind(question) === 'multiple_choice'
            ? value.selected_option_indices || [] : [value.selected_level_index];
        return indices.map(i => options[i] ?? '').join('、');
    }

    function node(type, className, text) {
        const element = document.createElement(type);
        if (className) element.className = className;
        if (text != null) element.textContent = String(text);
        return element;
    }

    function create(container, questions, options = {}) {
        if (!container || !Array.isArray(questions) || !questions.length) throw new Error('当前问卷没有题目');
        const initial = new Map((options.initialAnswers || []).map(a => [String(a.question_id), a]));
        const items = [];
        const prefix = 'pea-survey-' + (++serial) + '-';
        const area = node('div', 'pea-survey-body');
        const ids = new Set();
        let readonly = !!options.readOnly, disabled = false;

        function valueOf(item) {
            const value = { question_id: item.id, question_type: item.type };
            if (item.type === 'open_ended') {
                value.text_answer = item.controls[0].value.trim();
                return value.text_answer ? value : null;
            }
            const indices = item.controls.filter(input => input.checked).map(input => Number(input.value));
            if (indices.length === 0) return null;
            if (item.type === 'multiple_choice') value.selected_option_indices = indices;
            else value.selected_level_index = indices[0];
            return value;
        }

        function progress() {
            const result = { total: items.length, answered: 0, required: 0, requiredAnswered: 0 };
            for (const item of items) {
                if (item.required) result.required++;
                if (item.filled) {
                    result.answered++;
                    if (item.required) result.requiredAnswered++;
                }
            }
            return result;
        }

        questions.forEach((question, index) => {
            const id = idOf(question), type = kind(question), saved = initial.get(id);
            if (!id || ids.has(id)) throw new Error('问卷题目标识异常，请联系发布者');
            if (!Object.hasOwn(labels, type)) throw new Error('第 ' + (index + 1) + ' 题类型暂不支持');
            ids.add(id);
            const group = node('fieldset', 'pea-survey-item');
            const required = !!(question.required ?? question.is_required ?? false);
            const item = { id, type, group, required, controls: [], number: index + 1 };
            const legend = node('legend', 'pea-survey-heading');
            legend.append(node('span', 'pea-survey-number', String(index + 1).padStart(2, '0')),
                node('span', 'pea-survey-title', titleOf(question, index)));
            const meta = node('div', 'pea-survey-meta');
            meta.append(node('span', 'pea-survey-tag', labels[type]),
                node('span', required ? 'pea-survey-required' : '', required ? '必答' : '选答'));
            if (question.related_indicator_name) {
                meta.append(node('span', '', '关联指标 ' + question.related_indicator_name));
            }
            group.append(legend, meta);
            if (type === 'open_ended') {
                const input = node('textarea', 'pea-survey-text');
                input.rows = 3;
                input.maxLength = 5000;
                input.name = prefix + index;
                input.placeholder = '填写你的意见或建议';
                input.value = saved?.text_answer ?? '';
                input.setAttribute('aria-label', titleOf(question, index));
                if (required) input.setAttribute('aria-required', 'true');
                item.controls.push(input);
                group.append(input);
            } else {
                const list = choices(question);
                if (!list.length) throw new Error('第 ' + (index + 1) + ' 题缺少可选项');
                const choicesArea = node('div', 'pea-survey-choices');
                list.forEach((text, choiceIndex) => {
                    const label = node('label', 'pea-survey-option');
                    const input = node('input', 'pea-survey-input');
                    input.type = type === 'multiple_choice' ? 'checkbox' : 'radio';
                    input.name = prefix + index;
                    input.value = String(choiceIndex);
                    input.checked = type === 'multiple_choice'
                        ? (saved?.selected_option_indices || []).includes(choiceIndex)
                        : saved?.selected_level_index === choiceIndex;
                    item.controls.push(input);
                    label.append(input, node('span', '', text));
                    choicesArea.append(label);
                });
                group.append(choicesArea);
            }
            item.filled = !!valueOf(item);
            item.error = node('p', 'pea-survey-error');
            item.error.id = prefix + index + '-error';
            item.error.hidden = true;
            group.append(item.error);
            for (const input of item.controls) {
                input.setAttribute('aria-describedby', item.error.id);
                input.addEventListener(type === 'open_ended' ? 'input' : 'change', () => {
                    if (readonly || disabled) return;
                    item.filled = !!valueOf(item);
                    if (item.filled) {
                        item.error.hidden = true;
                        item.controls.forEach(el => el.removeAttribute('aria-invalid'));
                    }
                    options.onProgress?.(progress());
                    options.onChange?.();
                });
            }
            items.push(item);
            area.append(group);
        });

        function setDisabled(value) {
            disabled = !!value;
            for (const item of items) {
                for (const input of item.controls) {
                    input.disabled = disabled || readonly;
                }
            }
        }

        function validate() {
            if (readonly || disabled) return '问卷当前不可提交';
            const missing = items.find(item => item.required && !valueOf(item));
            const first = missing || (!items.some(valueOf) && items[0]);
            if (!first) return '';
            const message = missing ? '请完成第 ' + missing.number + ' 道必答题' : '请至少回答一道题';
            first.error.textContent = message;
            first.error.hidden = false;
            first.controls.forEach(el => el.setAttribute('aria-invalid', 'true'));
            first.controls[0].focus();
            return message;
        }

        container.replaceChildren(area);
        setDisabled(false);
        options.onProgress?.(progress());
        return {
            validate, progress, setDisabled,
            answers: () => items.map(valueOf).filter(Boolean),
            setReadOnly(value) { readonly = !!value; setDisabled(disabled); },
            destroy() { area.remove(); }
        };
    }

    global.QuestionnaireForm = { create, kind, idOf, titleOf, answerText, labels, newSubmissionId };
})(window);
