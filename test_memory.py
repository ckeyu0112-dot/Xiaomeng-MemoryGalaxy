"""Run with python test_memory.py, Python Playwright and system Chromium."""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).parent
assert 'generate_interceptor' not in json.loads((root / 'manifest.json').read_text())
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium')
    page = browser.new_page(has_touch=True, viewport={'width':360,'height':780}, timezone_id='Asia/Shanghai')
    page.set_default_timeout(4000)
    page.route('**/*', lambda route: route.fulfill(
        content_type='text/html', body='<div id="extensions_settings"></div>'))
    page.goto('https://test.invalid/')
    page.evaluate("""async () => {
        window.key = JSON.stringify(['local','a']);
        await new Promise(resolve => {
            const req = indexedDB.open('xmMemory01',1);
            req.onupgradeneeded = () => req.result.createObjectStore('cards')
                .put({save:true, send:true, items:['旧记录']}, key);
            req.onsuccess = () => { req.result.close(); resolve(); };
        });
        window.calls = {reads:0, prompts:0, writes:0};
        for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype]) {
            for (const name of ['get','getAll','openCursor']) {
                const original = proto[name];
                proto[name] = function(...args) {
                    calls.reads++;
                    return original.apply(this,args);
                };
            }
        }
        const add = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function(...args) {
            calls.writes++;
            return add.apply(this,args);
        };
        window.events = {};
        window.c = {characters:[{avatar:'a'},{avatar:'b'}],characterId:0,chat:[],
            eventTypes:{CHAT_CHANGED:'change', MESSAGE_SENT:'send', GENERATION_ENDED:'end'},
            eventSource:{on:(name,fn)=>events[name]=fn},
            setExtensionPrompt:()=>calls.prompts++};
        window.SillyTavern = {getContext:()=>c};
        window.send = (mes,send_date) => {
            const i = c.chat.push({is_user:true, mes, send_date})-1;
            if(events.send(i)!==undefined) throw Error('blocking listener');
            events.end?.();
        };
    }""")
    page.add_script_tag(path=root / 'index.js')
    page.add_style_tag(path=root / 'style.css')
    page.locator('#xm-stars > summary').tap()
    page.evaluate("""() => {
        events.change();
        send('晚','2025-01-01T16:05:00Z');
        send('早','2025-01-01T15:05:00Z');
        send('早','2025-01-01T15:06:00Z');
        send('/skip');
        c.groupId=1; send('群聊'); c.groupId=null;
    }""")
    page.wait_for_function('calls.writes===3')
    assert page.evaluate('calls') == dict(reads=0, prompts=0, writes=3)
    print('Normal chat: 0 memory reads, 0 prompt calls, 3 background writes')
    output = page.locator('section')
    expect(output).to_be_empty()
    view = page.get_by_text('查看回忆')
    view.click()
    expect(output).to_contain_text('旧记录')
    text = output.text_content()
    assert text.count('早') == 2 and text.index('早') < text.index('晚')
    assert 'Asia/Shanghai' in text and '23:05:00' in text and '时间未知' in text
    page.locator('input').first.fill( '2025-01-02')
    view.click()
    expect(output).to_contain_text('晚')
    assert '早' not in output.text_content()
    page.locator('details details > summary').last.tap()
    with page.expect_download() as download:
        page.get_by_text('导出本角色 JSON').click()
    backup = json.loads(download.value.path().read_text())
    assert backup['items'] == ['早','早','晚','旧记录']
    page.on('dialog', lambda dialog: dialog.accept())

    def merge(data):
        with page.expect_file_chooser() as chooser:
            page.get_by_text('合并本角色 JSON 备份').click()
        chooser.value.set_files(dict(name='test.json', mimeType='application/json',
                                     buffer=json.dumps(data).encode()))

    merge(backup)
    expect(page.locator('[role=status]')).to_contain_text('合并完成')
    page.locator('input').first.fill( '')
    merge(dict(k=backup['k'], items=['旧记录','补充']))
    expect(page.locator('[role=status]')).to_contain_text('合并完成')
    view.click()
    expect(output).to_contain_text('补充')
    assert output.text_content().count('早') == 2 and output.text_content().count('旧记录') == 1
    page.evaluate('c.characterId=1; events.change()')
    expect(output).to_be_empty()
    merge(backup)
    expect(page.locator('[role=status]')).to_contain_text('操作失败')
    view.click()
    expect(output).to_have_text('没有匹配记录')
    assert page.evaluate('calls.prompts') == 0
    print('Timeline, date filter, legacy data, backup merge and role isolation passed', flush=True)
    if __import__('os').getenv('STRESS'):
        import time
        page.set_default_timeout(240000)
        records = [dict(id=f'{i}-0-0-0', text=f'星图样本{i}', at=1704067200000+i*60000,
                        zone='Asia/Shanghai') for i in range(100000)]
        begin = time.monotonic()
        merge(dict(k='["local","b"]', items=[r['text'] for r in records], records=records))
        expect(page.locator('[role=status]')).to_contain_text('合并完成', timeout=240000)
        print('100k import seconds', time.monotonic()-begin, flush=True)
        page.get_by_role('searchbox').fill('星图样本99999')
        for day in ['', '2024-03-10']:
            page.locator('input').first.fill(day)
            page.locator('input').nth(1).fill(day)
            begin = time.monotonic()
            view.click()
            expect(output).to_contain_text('星图样本99999', timeout=120000)
            print('last-row keyword search', day or 'all', time.monotonic()-begin, flush=True)
        assert page.evaluate("""async () => {
            const db = await new Promise(res => indexedDB.open('xmMemory03').onsuccess=e=>res(e.target.result));
            return Promise.all(['live','backup'].map(name=>new Promise(res=>{
                db.transaction(name).objectStore(name).count(IDBKeyRange.bound(['["local","b"]'],
                    ['["local","b"]',[]])).onsuccess=e=>res(e.target.result);
            })));
        }""") == [100000,100000]
        print('100000 live and backup records verified', flush=True)
    else:
        status = page.locator('[role=status]')
        def click(name):
            page.get_by_role('button', name=name, exact=True).tap()

        page.evaluate("""() => {
            send('星'.repeat(4095)+'🌠'+'开心'.repeat(4000),'2026-05-10T12:20:45Z');
            events.send(c.chat.length-1);
            send('未知时刻');
        }""")
        view.tap()
        expect(output.locator('article')).to_have_count(2)
        first = output.locator('article').first
        assert first.locator('p').first.text_content() == '星'*4095+'🌠'+'开心'*4000
        assert '2026-05-10 20:20:45' in first.text_content()
        assert '时间未知' in output.locator('article').last.text_content()
        assert page.evaluate("document.documentElement.scrollWidth<=360")
        first.get_by_text('编辑').tap()
        expect(first.get_by_placeholder('情感标签（可选）')).to_have_value('')
        first.locator('textarea').fill('修订内容')
        first.locator('select').select_option(label='永久')
        first.get_by_placeholder('情感标签（可选）').fill('安心')
        click('保存版本')
        expect(first).to_contain_text('永久')
        expect(first.get_by_text('删除')).to_have_count(0)
        first.get_by_text('收藏', exact=True).tap()
        first.get_by_text('锁定', exact=True).tap()
        expect(first.get_by_text('解锁')).to_be_visible()
        expect(first.get_by_text('编辑')).to_have_count(0)
        first.locator('summary').tap()
        expect(first.locator('details')).to_contain_text('🌠')
        click('删除')
        expect(output.locator('article')).to_have_count(1)
        click('检查完整性')
        expect(status).to_contain_text('校验通过')
        click('一键恢复')
        expect(status).to_contain_text('已恢复 1 条')
        click('切换本地情绪分析')
        page.evaluate("send('我很开心','2026-05-11T10:00:00Z')")
        view.tap()
        expect(output.locator('article')).to_have_count(3)
        expect(output.locator('article').nth(1)).to_contain_text('普通 · 开心')
        page.locator('input[type=checkbox]').check()
        view.tap()
        expect(output.locator('article')).to_have_count(1)
        expect(first).to_contain_text('安心')
        with page.expect_download() as saved:
            click('导出本角色 JSON')
        bad = json.loads(saved.value.path().read_text())
        bad['rows'][0]['parts'] = ['篡改']
        merge(bad)
        expect(status).to_contain_text('操作失败')
        page.evaluate("c.characterId=0; events.change()")
        view.tap()
        expect(output).to_contain_text('旧记录')
        assert '修订内容' not in output.text_content()
        assert page.evaluate('calls.prompts') == 0
        print('Touch, long text, dedup, versions, protection, tags, recovery, CRC passed')
        page.evaluate("""async () => {
            await new Promise(resolve => {
                const req = indexedDB.open('xmMemory01',2);
                req.onupgradeneeded = () => {
                    const s=req.result.createObjectStore('events',{keyPath:['k','id']});
                    s.createIndex('role','k');
                    s.add({k:'["local","v2"]',id:'1-1-1-1',text:'V2样本',at:1710000000000,zone:'UTC'});
                };
                req.onsuccess=()=>{req.result.close(); resolve()};
            });
            c.characters.push({avatar:'v2'});
            c.characterId=2;
            events.change();
        }""")
        view.tap()
        expect(output).to_contain_text('V2样本')
        expect(output).to_contain_text('2024-03-09')
        assert page.evaluate("""async () => {
            const db = await new Promise(res=>indexedDB.open('xmMemory03').onsuccess=e=>res(e.target.result));
            const copy = await new Promise(res=>db.transaction('upgrade').objectStore('upgrade')
                .get('["local","v2"]').onsuccess=e=>res(e.target.result));
            return copy.events[0].text;
        }""") == 'V2样本'
        print('V2 source and snapshot verified')
        # A separate origin has no old database. Restore a real V3 export there.
        page.goto('https://fresh.invalid/')
        page.evaluate("""() => {
            window.c={characterId:0,characters:[{avatar:'b'}],chat:[],
                eventTypes:{MESSAGE_SENT:'send',CHAT_CHANGED:'change'},
                eventSource:{on:(name,fn)=>window[name]=fn}};
            window.SillyTavern={getContext:()=>c};
        }""")
        page.add_script_tag(path=root / 'index.js')
        page.locator('#xm-stars > summary').tap()
        page.locator('#xm-stars > details > summary').tap()
        merge(json.loads(saved.value.path().read_text()))
        expect(status).to_contain_text('合并完成')
        view.tap()
        expect(output.locator('article')).to_have_count(3)
        expect(first).to_contain_text('已锁定')
        click('暂停 / 恢复记录')
        page.evaluate("""() => {
            c.chat.push({is_user:true,mes:'暂停时发送'}); window.send(0);
        }""")
        click('暂停 / 恢复记录')
        page.evaluate("""() => {
            for (let i=0;i<35;i++) {
                c.chat.push({is_user:true,mes:'分页'+i,send_date:1700000000000+i});
                window.send(i+1);
            }
        }""")
        view.tap()
        expect(output.locator('article')).to_have_count(30)
        click('加载更多')
        expect(output.locator('article')).to_have_count(38)
        assert '暂停时发送' not in output.text_content()
        print('Clean V3 restore, pause and pagination passed')
    browser.close()
