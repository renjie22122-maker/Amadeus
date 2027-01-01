"""Run an approved local Python entry with a bounded, noninteractive trace."""
import json
import os
from pathlib import Path
import re
import runpy
import stat
import sys
import time
import tracemalloc


def arguments():
    if len(sys.argv) != 3:
        raise ValueError()
    entry, raw = Path(sys.argv[1]), sys.argv[2]
    if (not entry.is_absolute() or entry.suffix.lower() != '.py'
            or not re.fullmatch(r'0|[1-9][0-9]{0,6}(?:,[1-9][0-9]{0,6}){0,31}', raw)):
        raise ValueError()
    resolved, info = entry.resolve(strict=True), entry.lstat()
    if (not resolved.is_relative_to(Path.cwd().resolve()) or resolved != entry
            or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
        raise ValueError()
    lines = set() if raw == '0' else {int(n) for n in raw.split(',')}
    return str(resolved), sorted(lines)


def main():
    start, cpu = time.perf_counter_ns(), time.process_time_ns()
    hits, exceptions = {}, []
    status, code, truncated = 'invalid', 2, False
    seen, file_name = 0, ''
    allowed = (AssertionError, AttributeError, FileNotFoundError, ImportError,
               IndexError, KeyError, ModuleNotFoundError, NameError, OSError,
               OverflowError, RecursionError, RuntimeError, SyntaxError,
               TypeError, ValueError, ZeroDivisionError, KeyboardInterrupt)
    # Remember only line numbers in the approved source. Never access local variables.
    def stack(frame):
        result = []
        while frame and len(result) < 5:
            if frame.f_code.co_filename == file_name:
                result.append(frame.f_lineno or 0)
            frame = frame.f_back
        return result

    def note(kind, frames):
        nonlocal truncated
        item = {'kind': kind, 'line': frames[0] if frames else 0, 'frames': frames}
        if item not in exceptions:
            if len(exceptions) < 12:
                exceptions.append(item)
            else:
                truncated = True

    def category(cls):
        return next((e.__name__ for e in allowed if cls is e), 'Exception')

    def trace(frame, event, arg):
        nonlocal seen, truncated
        if frame.f_code.co_filename != file_name:
            return None
        if event == 'call':
            frame.f_trace_lines = bool(hits)
            return trace
        if event == 'line' and frame.f_lineno in hits:
            item = hits[frame.f_lineno]
            if not item['count']:
                item['frames'] = stack(frame)
            item['count'] += 1
        elif event == 'exception':
            kind, _, tb = arg
            if any(kind is e for e in (StopIteration, StopAsyncIteration, SystemExit, GeneratorExit)):
                return trace
            # Do not report the same exception for each unwound caller.
            if tb and tb.tb_next and tb.tb_next.tb_frame.f_code.co_filename == file_name:
                return trace
            note(category(kind), stack(frame))
        else:
            return trace
        seen += 1
        if seen >= 2048:
            truncated = True
            sys.settrace(None)
            return None
        return trace

    try:
        file_name, lines = arguments()
    except (OSError, ValueError, RuntimeError):
        pass
    else:
        hits = {line: {'line': line, 'count': 0, 'frames': []} for line in lines}
        sys.argv[:] = [file_name]
        sys.path.insert(0, os.path.dirname(file_name))
        tracemalloc.start(1)
        try:
            sys.settrace(trace)
            runpy.run_path(file_name, run_name='__main__')
            status, code = 'ok', 0
        except SystemExit as exc:
            status = 'exit'
            code = int(exc.code) if type(exc.code) in (bool, int) else int(exc.code is not None)
        except BaseException as exc:
            status, code = 'error', 130 if type(exc) is KeyboardInterrupt else 1
            tb, frames = exc.__traceback__, []
            while tb:
                if tb.tb_frame.f_code.co_filename == file_name:
                    frames.append(tb.tb_lineno)
                tb = tb.tb_next
            if not frames and type(exc) is SyntaxError and exc.filename == file_name:
                frames.append(exc.lineno or 0)
            note(category(type(exc)), frames[::-1][:5])
        finally:
            sys.settrace(None)
    peak = tracemalloc.get_traced_memory()[1]
    result = dict(version=1, runtime='python', status=status, exitCode=code,
                  elapsedMs=(time.perf_counter_ns() - start) // 1000000,
                  cpuMs=(time.process_time_ns() - cpu) // 1000000,
                  peakBytes=peak, memoryKind='tracemalloc', hits=list(hits.values()),
                  exceptions=exceptions, truncated=truncated)
    sys.stdout.flush()
    os.write(1, ('\nAMADEUS_PROBE=' + json.dumps(result, separators=(',', ':')) + '\n').encode('ascii'))
    return code


if __name__ == '__main__':
    raise SystemExit(main())
