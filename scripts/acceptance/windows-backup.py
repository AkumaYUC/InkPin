"""Run on the disposable Windows Actions VM with its installed WebView2 runtime."""
import hashlib
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import tempfile
import time

import psutil
from playwright.sync_api import Error, sync_playwright


def invoke(page, cmd, **args):
    return page.evaluate('([cmd,args]) => window.__TAURI_INTERNALS__.invoke(cmd,args)', [cmd, args])


def connect(chromium, endpoint):
    deadline = time.monotonic() + 60
    last = 'waiting for WebView2'
    while time.monotonic() < deadline:
        try:
            browser = chromium.connect_over_cdp(endpoint, timeout=2500)
            for page in browser.contexts[0].pages:
                if page.url.startswith(('http://tauri.localhost/center', 'https://tauri.localhost/center')):
                    page.locator('main').wait_for(state='attached', timeout=2500)
                    print('WebView2', browser.version, page.url, flush=True)
                    return page
            last = [p.url for p in browser.contexts[0].pages]
        except (Error, IndexError) as exc:
            last = str(exc)
        time.sleep(0.5)
    raise RuntimeError(f'No ready installed center at {endpoint}: {last}')


def installed_pid(exe):
    matches = [p.pid for p in psutil.process_iter(['exe']) if p.info['exe'] and Path(p.info['exe']) == exe]
    assert len(matches) == 1, f'Expected one installed process, found {matches}'
    return matches[0]


def run():
    if not __debug__ or os.name != 'nt' or os.environ.get('ACCEPTANCE_RUNNER') != 'github-hosted':
        raise RuntimeError('Run via the Windows acceptance workflow with assertions enabled')
    root = Path(os.environ['APPDATA']) / 'com.pinnote.acceptance'
    assert not root.exists(), f'Acceptance library already exists: {root}'
    work = Path(tempfile.mkdtemp(prefix='inkpin-08-', dir=os.environ['RUNNER_TEMP']))
    installer, = Path('src-tauri/target/release/bundle/nsis').glob('*-setup.exe')
    print(platform.platform(), installer, hashlib.sha256(installer.read_bytes()).hexdigest(), flush=True)
    install = work / 'installed'
    # NSIS requires /D as the last, unquoted argument (including when it contains spaces).
    subprocess.run(f'"{installer.resolve()}" /S /D={install}', check=True, timeout=180)
    exe, = [p for p in install.glob('*.exe') if 'uninstall' not in p.name.lower()]
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--remote-debugging-port={port}',
               WEBVIEW2_USER_DATA_FOLDER=str(work / 'webview'))
    proc = subprocess.Popen([exe], env=env, cwd=install, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    endpoint = f'http://127.0.0.1:{port}'
    with sync_playwright() as pw:
        page = connect(pw.chromium, endpoint)
        assert installed_pid(exe) == proc.pid
        assert Path(invoke(page, 'app_data_path')) == root
        png = bytes.fromhex('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
                            '0000000b49444154789c6360000200000500017a5eab3f0000000049454e44ae426082')
        asset = invoke(page, 'save_note_image', ext='png', bytes=list(png))
        content = f'第一行\n第二行\n\n    return 8\n\n![fixture]({asset})'

        def create(note_id, body):
            invoke(page, 'note_operation', request={'id': note_id, 'op': 'create', 'note': {
                'id': note_id, 'title': note_id, 'content': body, 'window': {}, 'placement': 'center'}})

        create('ci-source', content)
        create('ci-archive', '归档')
        invoke(page, 'note_operation', request={'id': 'ci-archive', 'op': 'archive', 'expectedRevision': 1})
        template = {'id': 'ci-template', 'title': '测试模板', 'content': '正文'}
        invoke(page, 'upsert_template', json=json.dumps(template))
        settings = {'defaultNote': {'theme': 'paper'}, 'acceptanceMarker': '08'}
        invoke(page, 'save_settings', json=json.dumps(settings))
        bundle = Path(invoke(page, 'export_bundle', dir=str(work)))
        preview = invoke(page, 'inspect_bundle', dir=str(bundle))
        print('Export', bundle, preview, flush=True)
        assert preview['assets'] == 1 and not preview['missing']
        assert (bundle / asset).read_bytes() == png

        create('ci-before', '恢复前保留')
        invoke(page, 'delete_template', id=template['id'])
        invoke(page, 'save_settings', json='{}')
        (root / asset).unlink()  # Ensure readback requires restoring attachment bytes.

        def notes():
            return json.loads(invoke(page, 'load_notes'))['notes']

        assert invoke(page, 'inspect_bundle', dir=str(bundle)) == preview
        assert notes()['ci-before']['content'] == '恢复前保留'
        (bundle / asset).write_bytes(b'corrupt')
        try:
            invoke(page, 'restore_bundle', dir=str(bundle), fingerprint=preview['fingerprint'])
        except Error as exc:
            assert '校验失败' in str(exc), str(exc)
            print('Corrupt bundle rejected:', exc, flush=True)
        else:
            raise AssertionError('Corrupt bundle accepted')
        assert notes()['ci-before']['content'] == '恢复前保留'
        (bundle / asset).write_bytes(png)

        def restore(directory, fingerprint):
            nonlocal page
            old = psutil.Process(installed_pid(exe))
            # Successful IPC terminates its caller. Observe the app's own relaunch.
            page.evaluate('args => { window.__TAURI_INTERNALS__.invoke("restore_bundle", args)'
                          '.catch(e => console.error(String(e))) }',
                          {'dir': str(directory), 'fingerprint': fingerprint})
            old.wait(timeout=60)
            page = connect(pw.chromium, endpoint)
            new_pid = installed_pid(exe)
            assert old.pid != new_pid
            print('Installed restart', old.pid, '->', new_pid, flush=True)
            assert Path(invoke(page, 'app_data_path')) == root
            assert invoke(page, 'bundle_restore_error') is None

        restore(bundle, preview['fingerprint'])
        restored = notes()
        assert 'ci-before' not in restored and restored['ci-source']['content'] == content
        assert restored['ci-archive']['lifecycle'] == 'archived'
        assert len(restored) == preview['notes']
        assert json.loads(invoke(page, 'load_templates'))['templates'][template['id']] == template
        assert json.loads(invoke(page, 'load_settings')) == settings
        assert (root / asset).read_bytes() == png
        before, = (root / 'backups').glob('InkPin-before-*')
        print('Restored PNG SHA-256', hashlib.sha256(png).hexdigest(), 'Recovery copy', before, flush=True)
        restore(before, invoke(page, 'inspect_bundle', dir=str(before))['fingerprint'])
        assert notes()['ci-before']['content'] == '恢复前保留'
        print('PASS: restored export and pre-restore library through installed IPC', flush=True)


if __name__ == '__main__':
    run()
