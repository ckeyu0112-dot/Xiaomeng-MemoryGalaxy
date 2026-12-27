(() => {
    'use strict';
    const context = () => SillyTavern.getContext();
    let account = 'local';
    function scope(c = context()) {
        if (c.groupId != null && c.groupId !== '') return '';
        const avatar = c.characters?.[c.characterId]?.avatar;
        return avatar ? JSON.stringify([c.user?.profile?.handle || account, avatar]) : '';
    }

    const levels = ['普通', '重要', '永久'];
    const unknown = Number.MAX_SAFE_INTEGER;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const formats = new Map();
    function stamp({ at, zone }) {
        if (at === null) return '时间未知';
        if (!formats.has(zone)) {
            formats.set(zone, new Intl.DateTimeFormat('sv-SE', {
                timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset',
            }));
        }
        return formats.get(zone).format(at) + ' · ' + zone;
    }

    // CRC-32 detects accidental damage, including on HTTP Android installations.
    const table = Array.from({ length: 256 }, (_, n) => {
        for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
        return n;
    });
    function checksum(value) {
        let crc = -1;
        for (const byte of new TextEncoder().encode(JSON.stringify(value))) {
            crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
        }
        return ((crc ^ -1) >>> 0).toString(16).padStart(8, '0');
    }

    function chunks(text) {
        const parts = [];
        for (let start = 0; start < text.length;) {
            let end = Math.min(start + 4096, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            parts.push(text.slice(start, end));
            start = end;
        }
        return parts;
    }
    const body = r => r.parts.join('');
    function make(k, id, text, at = null, tz = null, mood = '') {
        return { k, id, at, zone: tz, sort: at ?? unknown, parts: chunks(text),
            level: '普通', mood, locked: false, star: false, deleted: false, history: [] };
    }
    const key = r => [r.k, r.sort, r.id];
    const all = k => IDBKeyRange.bound([k], [k, []]);
    const result = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    function complete(tx) {
        return new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error || Error('事务取消'));
        });
    }

    let connection;
    function database() {
        if (!connection) {
            const request = indexedDB.open('xmMemory03', 1);
            request.onupgradeneeded = () => {
                for (const name of ['live', 'backup', 'upgrade']) request.result.createObjectStore(name);
            };
            connection = result(request).catch(e => { connection = null; throw e; });
        }
        return connection;
    }

    // Insert-only, even when importing the same file or receiving a duplicate event.
    async function insert(rows) {
        if (!rows.length) return;
        const db = await database();
        const tx = db.transaction(['live', 'backup'], 'readwrite');
        const done = complete(tx);
        for (const row of rows) {
            const request = tx.objectStore('live').add(row, key(row));
            request.onerror = e => {
                if (request.error.name === 'ConstraintError') e.preventDefault();
            };
            request.onsuccess = () => {
                const copy = { ...row, deleted: false };
                tx.objectStore('backup').put({ copy, crc: checksum(copy) }, key(row));
            };
        }
        await done;
    }

    function convert(k, data) {
        if (data.k !== k || !Array.isArray(data.items) ||
            !data.items.every(t => typeof t === 'string')) throw Error();
        if (data.version === 3) {
            const { crc, ...payload } = data;
            if (crc !== checksum(payload) || !Array.isArray(data.rows)) throw Error();
            if (data.rows.length !== data.items.length) throw Error();
            data.rows.forEach((r, i) => {
                validate(r, k);
                if (body(r) !== data.items[i] || r.deleted) throw Error();
            });
            return data.rows;
        }
        if ('version' in data) throw Error();
        if (!('records' in data)) return data.items.map(t => make(k, 'legacy:' + t, t));
        if (!Array.isArray(data.records) || data.records.length !== data.items.length) throw Error();
        return data.records.map((r, i) => {
            if (r.text !== data.items[i]) throw Error();
            const row = make(k, r.at === null ? 'legacy:' + r.text : r.id, r.text, r.at, r.zone);
            validate(row, k);
            return row;
        });
    }
    function validate(r, k) {
        if (r.k !== k || typeof r.id !== 'string' || !r.id || r.sort !== (r.at ?? unknown) ||
            !Array.isArray(r.history) || typeof r.deleted !== 'boolean') throw Error();
        if (r.at === null ? r.zone !== null :
            !Number.isSafeInteger(r.at) || typeof r.zone !== 'string' || !r.zone) throw Error();
        if (r.at !== null && !formats.has(r.zone)) stamp(r);
        if (r.at !== null && Math.abs(r.at) > 8640000000000000) throw Error();
        for (const v of [r, ...r.history]) {
            if (v !== r && (!Number.isSafeInteger(v.changed) || Math.abs(v.changed) > 8640000000000000)) throw Error();
            if (!Array.isArray(v.parts) || !v.parts.every(s => typeof s === 'string') ||
                !levels.includes(v.level) || typeof v.mood !== 'string' ||
                typeof v.star !== 'boolean' || typeof v.locked !== 'boolean') throw Error();
        }
    }

    // Never upgrade or write v1/v2 stores. Snapshot before conversion, only on demand.
    async function migrate(k) {
        const db = await database();
        const marker = ['ready', k];
        if (await result(db.transaction('upgrade').objectStore('upgrade').count(marker))) return;
        let source = await result(db.transaction('upgrade').objectStore('upgrade').get(k));
        if (!source) {
            const open = indexedDB.open('xmMemory01');
            open.onupgradeneeded = () => open.transaction.abort();
            const old = await result(open).catch(e => {
                if (e.name !== 'AbortError') throw e;
            });
            let card, events = [];
            if (old) {
                try {
                    const tx = old.transaction(Array.from(old.objectStoreNames));
                    [card, events] = await Promise.all([
                        result(tx.objectStore('cards').get(k)),
                        old.objectStoreNames.contains('events')
                            ? result(tx.objectStore('events').index('role').getAll(k)) : [],
                    ]);
                } finally { old.close(); }
            }
            source = { card, events };
            const tx = db.transaction('upgrade', 'readwrite');
            tx.objectStore('upgrade').put(source, k);
            await complete(tx);
        }
        const rows = convert(k, { k, items: source.card?.items ?? [] });
        const events = convert(k, { k, items: source.events.map(e => e.text), records: source.events });
        await insert(rows.concat(events));
        const tx = db.transaction('upgrade', 'readwrite');
        tx.objectStore('upgrade').put(true, marker);
        await complete(tx);
    }

    async function change(row, patch) {
        const db = await database();
        const tx = db.transaction(['live', 'backup'], 'readwrite');
        const store = tx.objectStore('live');
        const request = store.get(key(row));
        request.onsuccess = () => {
            const r = request.result;
            if (!r || r.history.length !== row.history.length || r.deleted ||
                (r.locked && patch.locked !== false) ||
                (r.level === '永久' && patch.deleted)) return tx.abort();
            const { parts, mood, level, locked, star } = r;
            r.history.push({ parts, mood, level, locked, star, changed: Date.now() });
            Object.assign(r, patch);
            store.put(r, key(r));
            if (!r.deleted) tx.objectStore('backup').put({ copy: r, crc: checksum(r) }, key(r));
        };
        await complete(tx);
        return request.result;
    }

    async function recover(k, restore) {
        const db = await database();
        const tx = db.transaction(['live', 'backup'], restore ? 'readwrite' : 'readonly');
        const live = tx.objectStore('live');
        const backup = tx.objectStore('backup');
        const countLive = live.count(all(k));
        const countBackup = backup.count(all(k));
        const cursor = backup.openCursor(all(k));
        let count = 0, missing = 0;
        cursor.onsuccess = () => {
            const item = cursor.result;
            if (!item) {
                if (countLive.result + missing !== countBackup.result) tx.abort();
                return;
            }
            const { copy, crc } = item.value;
            if (checksum(copy) !== crc || copy.k !== k) return tx.abort();
            const read = live.get(item.key);
            read.onsuccess = () => {
                const r = read.result;
                if (restore && (!r || r.deleted)) {
                    if (!r) missing++;
                    live.put(copy, item.key);
                    count++;
                } else if (!r || (!r.deleted && checksum(r) !== crc)) return tx.abort();
                item.continue();
            };
        };
        await complete(tx);
        return count;
    }

    const enabled = k => localStorage.getItem('xmMemory02:' + k) !== 'off';
    const analysis = k => localStorage.getItem('xmMood:' + k) === 'on';
    function feeling(text) {
        if (/难过|伤心|失落/.test(text)) return '低落';
        if (/生气|愤怒/.test(text)) return '生气';
        if (/开心|快乐|高兴/.test(text)) return '开心';
        return '';
    }
    const ids = new WeakMap();
    function record(index) {
        const c = context(), k = scope(c);
        const i = index ?? c.chat.length - 1;
        const m = c.chat[i];
        if (!k || !m?.is_user || m.is_system || typeof m.mes !== 'string' ||
            !m.mes.trim() || m.mes.trimStart().startsWith('/')) return;
        try {
            if (!enabled(k)) return;
            const raw = m.send_date;
            const epoch = typeof raw === 'number' ? raw :
                typeof raw === 'string' && /T\d\d:\d\d:\d\d.*(Z|[+-]\d\d:\d\d)$/.test(raw)
                    ? Date.parse(raw) : NaN;
            const at = Number.isFinite(new Date(epoch).getTime()) ? epoch : null;
            if (!ids.has(m)) ids.set(m, Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'));
            const id = at === null ? ids.get(m) : JSON.stringify([c.getCurrentChatId?.() ?? c.chatId ?? '', i, m.mes.length, checksum(m.mes), checksum(m.mes.split('').reverse().join(''))]);
            const row = make(k, id, m.mes, at, at === null ? null : zone, analysis(k) ? feeling(m.mes) : '');
            insert([row]).catch(() => failure(k));
        } catch { failure(k); }
    }

    // The compound primary key restricts reads to the current role and UTC window.
    // Allow a day either side for local date boundaries, then check exact local days.
    async function* timeline(k, { start, end, keyword, stars }, current) {
        const db = await database();
        let lower = start ? [k, Date.parse(start) - 86400000] : [k];
        const upper = end ? [k, Date.parse(end) + 172800000] : [k, []];
        let exclusive = false;
        while (current()) {
            const range = IDBKeyRange.bound(lower, upper, exclusive, true);
            const rows = await result(db.transaction('live').objectStore('live').getAll(range, 512));
            for (const row of rows) {
                if (!current()) return;
                if (row.deleted || (stars && !row.star)) continue;
                if (keyword && !body(row).toLowerCase().includes(keyword)) continue;
                if (start || end) {
                    if (row.at === null) continue;
                    const day = stamp(row).slice(0, 10);
                    if ((start && day < start) || (end && day > end)) continue;
                }
                yield row;
            }
            if (rows.length < 512) return;
            lower = key(rows.at(-1));
            exclusive = true;
        }
    }

    const panel = document.createElement('details');
    panel.id = 'xm-stars';
    panel.innerHTML = `<summary>✧ 晓梦 · 记忆星图 3.0</summary>
        <p role="status"></p>
        <div class="xm-grid">
        <label>起始日期<input type="date"></label><label>结束日期<input type="date"></label>
        </div>
        <input type="search" placeholder="当前角色关键词" aria-label="当前角色关键词">
        <label><input type="checkbox"> 仅收藏</label>
        <div class="xm-actions"></div><section></section>
        <details><summary>记录设置与备份</summary><div class="xm-actions"></div></details>`;
    const status = panel.querySelector('p'), output = panel.querySelector('section');
    const [start, end, query, stars] = panel.querySelectorAll('input');
    const [actions, tools] = panel.querySelectorAll('.xm-actions');
    let revision = 0;
    function failure(k) {
        if (scope() === k) status.textContent = '操作失败，请检查存储权限、角色、数据完整性或刷新后重试';
    }
    function reset() {
        revision++;
        output.replaceChildren();
        const k = scope();
        try {
            status.textContent = k ? JSON.parse(k)[1] + ' · 记录' + (enabled(k) ? '开启' : '暂停') +
                ' · 情绪分析' + (analysis(k) ? '开启' : '关闭') : '仅支持角色单聊';
        } catch { failure(k); }
    }
    function button(parent, label, fn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.onclick = async () => {
            const k = scope(), token = revision;
            const current = () => token === revision && scope() === k && panel.open;
            if (!k || !current()) return;
            try { await fn(k, current); } catch { failure(k); }
        };
        parent.append(b);
        return b;
    }
    function element(parent, tag, text) {
        const node = document.createElement(tag);
        node.textContent = text;
        parent.append(node);
        return node;
    }
    function draw(parent, r, current) {
        const card = element(parent, 'article', '');
        element(card, 'strong', stamp(r));
        element(card, 'div', [r.level, r.mood, r.star && '★', r.locked && '已锁定'].filter(Boolean).join(' · '));
        element(card, 'p', body(r));
        const bar = element(card, 'div', '');
        bar.className = 'xm-actions';
        async function save(patch) {
            if (!current()) return;
            const updated = await change(r, patch);
            if (!current()) return;
            if (patch.deleted) { card.remove(); return; }
            const holder = document.createDocumentFragment();
            draw(holder, updated, current);
            card.replaceWith(holder);
        }
        button(bar, r.locked ? '解锁' : '锁定', () => save({ locked: !r.locked }));
        if (!r.locked) {
            button(bar, r.star ? '取消收藏' : '收藏', () => save({ star: !r.star }));
            button(bar, '编辑', () => {
                if (card.querySelector('textarea')) return;
                const box = element(card, 'div', '');
                const text = element(box, 'textarea', body(r));
                text.rows = 5;
                const level = element(box, 'select', '');
                for (const name of levels) element(level, 'option', name);
                level.value = r.level;
                const mood = element(box, 'input', '');
                mood.placeholder = '情感标签（可选）';
                mood.value = r.mood;
                button(box, '保存版本', () => {
                    if (!text.value.trim()) return;
                    if (r.level === '永久' && !confirm('确认修改永久记忆？原版将保留。')) return;
                    return save({ parts: chunks(text.value), mood: mood.value, level: level.value });
                });
                button(box, '取消', () => box.remove());
            });
            if (r.level !== '永久') button(bar, '删除', () => {
                if (confirm('从时间线删除？本地备份仍可恢复。')) return save({ deleted: true });
            });
        }
        if (r.history.length) {
            const log = element(card, 'details', '');
            element(log, 'summary', '历史版本与情绪变化 · ' + r.history.length);
            log.ontoggle = () => {
                if (!log.open || log.children.length > 1 || !current()) return;
                for (const v of r.history) {
                    element(log, 'p', '修改前 · ' + stamp({ at: v.changed, zone }) + '\n' +
                        [v.level, v.mood || '无标签', v.locked ? '锁定' : '', v.star ? '★' : ''].join(' ') +
                        '\n' + body(v));
                }
            };
        }
    }
    async function search() {
        reset();
        const k = scope(), token = revision;
        const current = () => token === revision && scope() === k && panel.open;
        if (start.value && end.value && start.value > end.value) {
            status.textContent = '起始日期不能晚于结束日期';
            return;
        }
        await migrate(k);
        if (!current()) return;
        const iterator = timeline(k, { start: start.value, end: end.value,
            keyword: query.value.trim().toLowerCase(), stars: stars.checked }, current);
        let count = 0;
        async function more() {
            output.querySelector(':scope > button')?.remove();
            const fragment = document.createDocumentFragment();
            for (let i = 0; i < 30; i++) {
                const next = await iterator.next();
                if (!current()) return;
                if (next.done) { finished = true; break; }
                draw(fragment, next.value, current);
                count++;
            }
            output.append(fragment);
            if (!count) output.textContent = '没有匹配记录';
            else if (!finished) {
                button(output, '加载更多', more);
            }
        }
        let finished = false;
        await more();
    }
    button(actions, '查看回忆', search);
    button(actions, '隐藏', reset);
    button(tools, '暂停 / 恢复记录', k => {
        localStorage.setItem('xmMemory02:' + k, enabled(k) ? 'off' : 'on');
        reset();
    });
    button(tools, '切换本地情绪分析', k => {
        localStorage.setItem('xmMood:' + k, analysis(k) ? 'off' : 'on');
        reset();
    });
    button(tools, '导出本角色 JSON', async (k, current) => {
        await migrate(k);
        const rows = [];
        for await (const row of timeline(k, {}, current)) rows.push(row);
        if (!current()) return;
        const payload = { version: 3, k, items: rows.map(body), rows };
        const json = JSON.stringify({ ...payload, crc: checksum(payload) });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        a.download = 'Xiaomeng-' + Date.now() + '.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    });
    button(tools, '合并本角色 JSON 备份', (k, current) => {
        const file = document.createElement('input');
        file.type = 'file';
        file.accept = '.json';
        file.onchange = async () => {
            try {
                const rows = convert(k, JSON.parse(await file.files[0].text()));
                if (!current() || !confirm('仅追加缺失记录，共检查 ' + rows.length + ' 条？')) return;
                await migrate(k);
                if (!current()) return;
                await insert(rows);
                if (current()) { reset(); status.textContent += ' · 合并完成'; }
            } catch { failure(k); }
        };
        file.click();
    });
    for (const restore of [false, true]) {
        button(tools, restore ? '一键恢复' : '检查完整性', async (k, current) => {
            await migrate(k);
            if (!current()) return;
            const n = await recover(k, restore);
            if (current()) { reset(); status.textContent += restore ? ' · 已恢复 ' + n + ' 条' : ' · 校验通过'; }
        });
    }
    function switchRole() {
        start.value = end.value = query.value = '';
        stars.checked = false;
        reset();
    }
    for (const input of [start, end, query, stars]) input.oninput = reset;
    panel.ontoggle = switchRole;
    async function init() {
        const { eventSource, eventTypes, accountStorage } = context();
        if (accountStorage) {
            // SillyTavern 1.20 exposes the account through its user module.
            // Keep the historical local namespace only for the default account.
            const { getCurrentUserHandle } = await import('/scripts/user.js');
            const handle = getCurrentUserHandle();
            if (handle !== 'default-user') account = 'account:' + handle;
        }
        eventSource.on(eventTypes.MESSAGE_SENT, record);
        eventSource.on(eventTypes.CHAT_CHANGED, switchRole);
        mount();
    }
    function mount() {
        const host = document.querySelector('#extensions_settings2,#extensions_settings');
        if (!host) return setTimeout(mount, 1000);
        host.append(panel);
        reset();
    }
    // Reserved adapters expose capabilities only. No memory or prompt access.
    window.XiaomengMemory = Object.freeze({
        version: 3, targets: Object.freeze(['hub', 'pet', 'live2d', 'multi-model']),
        shared: false, connect: () => Object.freeze({ enabled: false }),
    });
    init().catch(() => {
        panel.replaceChildren('记忆星图未启动，请检查酒馆版本与账号接口');
        document.querySelector('#extensions_settings2,#extensions_settings')?.append(panel);
    });
})();
