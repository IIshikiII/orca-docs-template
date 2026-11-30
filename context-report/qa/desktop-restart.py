"""Recover a full Orca Desktop from an interrupted context-report backfill on Linux."""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

APP = '/opt/orca/orca-ide'
CLI = '/opt/orca/resources/bin/orca-ide'
PLUGIN = 'local.context-report'
CALLS = 2048


def wait_for(probe, description, seconds=60, interval=.05):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(interval)
    raise RuntimeError(f'Timed out waiting for {description}')


def cli(*args, check=True):
    output = subprocess.run([CLI, *args, '--json'], capture_output=True, text=True, timeout=20)
    response = json.loads(output.stdout)
    if check and not response['ok']:
        raise RuntimeError(response['error']['message'])
    return response


def write_fixture(demo, native):
    date = datetime.date.today()
    directory = Path.home() / '.codex' / 'sessions' / date.strftime('%Y/%m/%d')
    directory.mkdir(parents=True)
    path = directory / f'rollout-desktop-restart-{native}.jsonl'
    staged = path.with_suffix('.pending')
    with staged.open('x') as file:
        def row(kind, payload):
            print(json.dumps({'timestamp': '2022-10-17T12:00:00Z', 'type': kind, 'payload': payload}, separators=(',', ':')), file=file)
        row('session_meta', {'id': native, 'cwd': str(demo)})
        row('event_msg', {'type': 'task_started', 'turn_id': 'desktop-turn'})
        row('response_item', {'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': 'Synthetic desktop restart input'}]})
        for i in range(CALLS):
            row('token_usage_record', {'thread_id': native, 'turn_id': 'desktop-turn', 'response_id': f'restart-{i}',
                'usage': {'input_tokens': 17, 'cached_input_tokens': 5, 'output_tokens': 7, 'total_tokens': 24},
                'padding': 'x' * 1536})
    return path, staged


def start_app(log):
    # PID 1 of this nested namespace is the actual Electron main process. Its
    # death kills the renderer, trusted worker and even detached helper processes.
    process = subprocess.Popen(['bwrap', '--unshare-pid', '--as-pid-1', '--die-with-parent', '--bind', '/', '/',
        '--dev', '/dev', '--proc', '/proc', APP, '--ozone-platform=x11', '--disable-gpu'], stdout=log, stderr=log)
    def ready():
        if process.poll() is not None:
            raise RuntimeError(f'Orca Desktop exited during startup ({process.returncode})')
        status = cli('status', check=False)
        if status.get('result', {}).get('app', {}).get('desktopWindowStatus') == 'available':
            return status['_meta']['runtimeId']
    try:
        return process, wait_for(ready, 'a live desktop window', interval=.2)
    except BaseException:
        process.kill()
        process.wait()
        raise


def kill_app(process):
    children = Path(f'/proc/{process.pid}/task/{process.pid}/children').read_text().split()
    [pid] = [int(child) for child in children if Path(f'/proc/{child}/exe').resolve() == Path(APP)]
    os.kill(pid, signal.SIGKILL)
    process.wait(timeout=10)
    assert not Path(f'/proc/{pid}').exists(), 'Previous desktop is still running'
    return pid


def run(demo):
    native = str(uuid.uuid4())
    path, staged = write_fixture(demo, native)
    size = staged.stat().st_size
    db_path = Path.home() / '.local/share/orca-context-report/statistics.sqlite'
    def checkpoint():
        with sqlite3.connect(f'{db_path.as_uri()}?mode=ro', uri=True) as db:
            row = db.execute('''SELECT s.checkpoint, t.sid, count(c.id), sum(c.total) FROM sources s
                JOIN streams t ON t.id=s.stream JOIN calls c ON c.stream=t.id WHERE s.path=? GROUP BY s.id''', (str(path),)).fetchone()
        if row:
            cp = json.loads(row[0])
            return {'offset': cp['offset'], 'line': cp['line'], 'generation': cp['generation'], 'session': row[1], 'calls': row[2], 'total': row[3]}

    def report():
        return cli('plugin', 'dev', 'request', PLUGIN, 'report.read', '--data', json.dumps({'nativeId': native, 'summaryOnly': True}))['result']['result']

    with open('/tmp/context-desktop.log', 'a') as log:
        app, first_runtime = start_app(log)
        try:
            project = cli('repo', 'add', '--path', str(demo))['result']['repo']['id']
            wait_for(lambda: cli('worktree', 'activate', '--worktree', 'path:' + str(demo), check=False)['ok'], 'the demo renderer to activate', interval=.25)
            load = ('plugin', 'dev', 'load', '/opt/context-report')
            pending = cli(*load, check=False)
            assert pending['error']['code'] == 'approval_required'
            fingerprint = re.search(r'ap1-[a-zA-Z0-9_-]+', pending['error']['message']).group()
            cli(*load, '--approve', fingerprint)
            content_hash = cli('plugin','inspect','/opt/context-report')['result']['contentHash']
            wait_for(lambda: (report()['project'] or {}).get('id') == project, 'the worker to bind to the demo')
            staged.rename(path)
            def interrupted():
                cp = checkpoint()
                return cp if cp and size // 3 <= cp['offset'] < size else None
            wait_for(interrupted, 'a committed partial checkpoint', interval=.01)
            first_pid = kill_app(app)
            app = None
            saved = checkpoint()
            assert 0 < saved['offset'] < size and 0 < saved['calls'] < CALLS
            assert saved['line'] == saved['calls'] + 3 and saved['total'] == saved['calls'] * 24

            app, second_runtime = start_app(log)
            assert first_runtime != second_runtime
            def finished():
                cp = checkpoint()
                return cp if cp['offset'] == size else None
            complete = wait_for(finished, 'the restarted desktop to finish the journal')
            assert complete['session'] == saved['session'] and complete['generation'] == saved['generation']
            assert complete['line'] == CALLS + 3 and complete['calls'] == CALLS and complete['total'] == CALLS * 24
            with sqlite3.connect(f'{db_path.as_uri()}?mode=ro', uri=True) as db:
                aliases = db.execute('SELECT a.native FROM aliases a JOIN streams t ON t.id=a.stream WHERE t.native=?', (native,))
                assert {a for a, in aliases} == {f'restart-{i}' for i in range(CALLS)}
            final = report()
            measured = final['diagnostics']
            assert final['project']['id'] == project and final['selectedSession']['id'] == saved['session']
            totals = final['selectedSession']['totals']
            assert totals['total'] == final['totals']['total'] == CALLS * 24
            assert (totals['input'], totals['cached'], totals['output']) == (CALLS * 12, CALLS * 5, CALLS * 7)
            assert measured['recordsRead'] == complete['line'] - saved['line'] and 0 < measured['bytesRead'] < size
            shot = cli('plugin', 'shot', PLUGIN, '--panel', 'summary', '--width', '340', '--out', '/tmp/result/restart-sidebar.png')['result']
            assert not shot.get('errors') and shot['settled'] and shot['width'] == 340
            Path('/tmp/result/metrics.json').write_text(json.dumps({'project': demo.name, 'desktop': subprocess.check_output([CLI, '--version'], text=True).strip(),
                'pluginHash': content_hash, 'newRuntime': True, 'terminatedDesktopPid': first_pid,
                'sourceBytes': size, 'fileLines': complete['line'], 'committedBeforeStop': saved['offset'],
                'committedLines': saved['line'], 'committedCalls': saved['calls'], 'committedTokens': saved['total'],
                'resumedRecordsRead': measured['recordsRead'], 'resumedBytesRead': measured['bytesRead'], 'finalCalls': complete['calls'],
                'finalTotals': totals, 'sameSession': True, 'sameSourceGeneration': True,
                'capture': {k: v for k, v in shot.items() if k in ('errors','settled','width','height','theme')}}, indent=2) + '\n')
        finally:
            if app and app.poll() is None:
                kill_app(app)


def sandbox(args):
    if not (args.demo / '.git').exists() or not (args.orca_dir / 'resources/bin/orca-ide').is_file():
        raise SystemExit('Supply the demo Git worktree and the matching extracted Orca application directory')
    xvfb = args.xvfb or shutil.which('Xvfb')
    if not xvfb:
        raise SystemExit('Install Xvfb or supply --xvfb /path/to/Xvfb')
    plugin = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix='context-desktop-') as directory:
        # No original home, runtime sockets, model endpoints or inherited Orca session variables are accessible to the test.
        command = ['bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev',
            '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/opt', '--tmpfs', str(Path.home()), '--dir', '/tmp/.X11-unix',
            '--perms', '0700', '--dir', '/run/qa', '--ro-bind', str(args.demo), str(args.demo), '--ro-bind', str(plugin), '/opt/context-report',
            '--ro-bind', str(args.orca_dir), '/opt/orca', '--ro-bind', str(xvfb), '/opt/Xvfb', '--bind', directory, '/tmp/result',
            '--clearenv', '--setenv', 'HOME', str(Path.home()), '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
            '--setenv', 'XDG_RUNTIME_DIR', '/run/qa', '--setenv', 'DISPLAY', ':93', '--setenv','LIBGL_ALWAYS_SOFTWARE','1',
            '--chdir', str(args.demo)]
        mesa = Path('/usr/share/glvnd/egl_vendor.d/50_mesa.json')
        if mesa.exists():
            command += ['--setenv', '__EGL_VENDOR_LIBRARY_FILENAMES', str(mesa)]
        command += ['dbus-run-session', '--', 'python3', '/opt/context-report/qa/desktop-restart.py', '--inside', str(args.demo)]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode:
            raise SystemExit(result.stderr[-4000:])
        print((Path(directory) / 'metrics.json').read_text(), end='')
        if args.capture:
            shutil.copyfile(Path(directory) / 'restart-sidebar.png', args.capture)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--inside']:
        with open('/tmp/xvfb.log', 'w') as log:
            display = subprocess.Popen(['/opt/Xvfb', ':93', '-screen', '0', '1440x900x24', '-nolisten', 'tcp', '-ac'], stderr=log)
            try:
                wait_for(lambda: Path('/tmp/.X11-unix/X93').exists(), 'the virtual display', seconds=10)
                run(Path(sys.argv[2]))
            finally:
                display.terminate()
                display.wait(timeout=5)
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('--orca-dir', type=lambda s: Path(s).resolve(), required=True)
        parser.add_argument('--demo', type=lambda s: Path(s).resolve(), required=True)
        parser.add_argument('--xvfb', type=lambda s: Path(s).resolve())
        parser.add_argument('--capture', type=Path, help='Copy the final sidebar PNG to this path')
        sandbox(parser.parse_args())
