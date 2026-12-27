(() => {
    const context = () => SillyTavern.getContext();
    function scope(c = context()) {
        if (c.groupId != null && c.groupId !== '') return '';
        const avatar = c.characters?.[c.characterId]?.avatar;
        return avatar ? JSON.stringify([c.user?.profile?.handle || 'local', avatar]) : '';
    }

    // Keep v1 cards intact. Only an explicit request opens them for reading.
    let opening;
    function database() {
        return opening ??= new Promise((resolve, reject) => {
            const request = indexedDB.open('xmMemory01', 2);
            request.onupgradeneeded = e => {
                const db = request.result;
                if (!e.oldVersion) db.createObjectStore('cards');
                db.createObjectStore('events', { keyPath: ['k', 'id'] }).createIndex('role', 'k');
            };
            request.onblocked = () => status.textContent = '请关闭其他旧版酒馆标签页';
            request.onerror = () => { opening = null; reject(request.error); };
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => { db.close(); opening = null; };
                resolve(db);
            };
        });
    }

    async function append(k, records) {
        const db = await database();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('events', 'readwrite');
            const store = tx.objectStore('events');
            for (const { id, text, at, zone } of records) {
                const request = store.add({ k, id, text, at, zone });
                request.onerror = e => {
                    if (request.error.name === 'ConstraintError') e.preventDefault();
                };
            }
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
        });
    }

    function legacy(text) {
        return { id: 'legacy:' + text, text, at: null, zone: null };
    }

    async function read(k) {
        const db = await database();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['cards', 'events']);
            const old = tx.objectStore('cards').get(k);
            const rows = tx.objectStore('events').index('role').getAll(k);
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => {
                const all = [...(old.result?.items ?? []).map(legacy), ...rows.result];
                const unique = [...new Map(all.map(r => [r.id, r])).values()];
                resolve(unique.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity)));
            };
        });
    }

    const enabled = k => localStorage.getItem('xmMemory02:' + k) !== 'off';
    function record(index) {
        const c = context(), k = scope(c);
        const m = c.chat[index ?? c.chat.length - 1];
        if (!k || !m?.is_user || m.is_system || typeof m.mes !== 'string') return;
        if (!m.mes.trim() || m.mes.trimStart().startsWith('/') || m.mes.length > 500) return;
        try {
            if (!enabled(k)) return;
            const sent = typeof m.send_date === 'number' ? m.send_date : Date.parse(m.send_date);
            const at = Number.isFinite(new Date(sent).getTime()) ? sent : Date.now();
            const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
            const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
            // Do not return a promise to the host's awaited event emitter.
            append(k, [{ id, text: m.mes, at, zone }]).catch(() => failure(k));
        } catch { failure(k); }
    }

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

    function parseBackup(data, k) {
        const valid = s => typeof s === 'string' && s.length <= 500;
        if (data.k !== k || !Array.isArray(data.items) || !data.items.every(valid)) throw Error();
        if (!('records' in data)) return data.items.map(legacy);
        if (!Array.isArray(data.records) || data.records.length !== data.items.length) throw Error();
        return data.records.map((r, i) => {
            if (r.text !== data.items[i]) throw Error();
            if (r.at === null) return legacy(r.text);
            if (!Number.isSafeInteger(r.at) || typeof r.zone !== 'string' || !r.zone ||
                typeof r.id !== 'string' || !/^\d+(-\d+){3}$/.test(r.id)) throw Error();
            stamp(r);
            return r;
        });
    }

    const panel = document.createElement('details');
    panel.innerHTML = `<summary>✧ 晓梦 · 记忆星海 0.2.0</summary>
        <p></p><label>记录当地日期（留空查看全部） <input type="date"></label>
        <div style="display:flex;flex-wrap:wrap;gap:6px"></div>
        <section style="max-height:45vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere"></section>`;
    const status = panel.querySelector('p'), date = panel.querySelector('input');
    const output = panel.querySelector('section');
    let revision = 0;
    function failure(k) {
        if (scope() === k) status.textContent = '操作失败，请检查存储权限或备份格式和角色';
    }
    function reset() {
        revision++;
        output.replaceChildren();
        const k = scope();
        try {
            status.textContent = k ? '后台记录' + (enabled(k) ? '已开启' : '已暂停') + ' · 仅本地查看' : '仅支持角色单聊';
        } catch { failure(k); }
    }
    function button(label, action) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'menu_button';
        b.textContent = label;
        b.onclick = async () => {
            const k = scope(), token = ++revision;
            if (!k) return;
            try { await action(k, () => token === revision && scope() === k && panel.open); }
            catch { failure(k); }
        };
        panel.querySelector('div').append(b);
    }
    button('查看回忆', async (k, current) => {
        const rows = await read(k);
        if (!current()) return;
        const lines = [];
        for (const r of rows) {
            const time = stamp(r), day = time.slice(0, 10);
            if (date.value && day !== date.value) continue;
            lines.push(time + '\n' + r.text);
        }
        output.textContent = lines.join('\n\n') || '没有匹配记录';
    });
    button('隐藏', reset);
    button('暂停 / 恢复记录', k => {
        localStorage.setItem('xmMemory02:' + k, enabled(k) ? 'off' : 'on');
        reset();
    });
    button('导出本角色 JSON', async (k, current) => {
        const records = await read(k);
        if (!current()) return;
        const json = JSON.stringify({ k, items: records.map(r => r.text), records });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        a.download = 'Xiaomeng-' + Date.now() + '.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    });
    button('合并本角色 JSON 备份', (k, current) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.onchange = async () => {
            try {
                const records = parseBackup(JSON.parse(await input.files[0].text()), k);
                if (!current() || !confirm('合并 ' + records.length + ' 条？')) return;
                await append(k, records);
                if (current()) { reset(); status.textContent += ' · 合并完成'; }
            } catch { failure(k); }
        };
        input.click();
    });

    date.oninput = reset;
    panel.ontoggle = reset;
    const { eventSource, eventTypes } = context();
    eventSource.on(eventTypes.MESSAGE_SENT, record);
    eventSource.on(eventTypes.CHAT_CHANGED, () => { date.value = ''; reset(); });
    function mount() {
        const host = document.querySelector('#extensions_settings2,#extensions_settings');
        if (!host) return setTimeout(mount, 1000);
        host.append(panel);
        reset();
    }
    mount();
})();
