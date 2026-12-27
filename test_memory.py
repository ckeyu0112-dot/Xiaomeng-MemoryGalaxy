"""Run with python test_memory.py, Python Playwright and system Chromium."""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).parent
assert 'generate_interceptor' not in json.loads((root / 'manifest.json').read_text())
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium')
    page = browser.new_page(timezone_id='Asia/Shanghai')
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
    page.click('summary')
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
    page.fill('input', '2025-01-02')
    view.click()
    expect(output).to_contain_text('晚')
    assert '早' not in output.text_content()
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
    expect(page.locator('p')).to_contain_text('合并完成')
    page.fill('input', '')
    merge(dict(k=backup['k'], items=['旧记录','补充']))
    expect(page.locator('p')).to_contain_text('合并完成')
    view.click()
    expect(output).to_contain_text('补充')
    assert output.text_content().count('早') == 2 and output.text_content().count('旧记录') == 1
    page.evaluate('c.characterId=1; events.change()')
    expect(output).to_be_empty()
    merge(backup)
    expect(page.locator('p')).to_contain_text('操作失败')
    view.click()
    expect(output).to_have_text('没有匹配记录')
    assert page.evaluate('calls.prompts') == 0
    browser.close()
    print('Timeline, date filter, legacy data, backup merge and role isolation passed')
