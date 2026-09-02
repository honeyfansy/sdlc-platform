from app.process import ProcessLimits, ProcessTimeout, run_command

def test_normal_exit_code():
    r = run_command(["sh", "-c", "echo hello"], cwd="/tmp", env=None, limits=ProcessLimits())
    assert r.exit_code == 0
    assert "hello" in r.stdout
    assert r.timed_out is False

def test_nonzero_exit_code():
    r = run_command(["sh", "-c", "exit 42"], cwd="/tmp", env=None, limits=ProcessLimits())
    assert r.exit_code == 42

def test_timeout_kills_process_group():
    try:
        run_command(["sh", "-c", "sleep 700 & sleep 700"], cwd="/tmp", env=None, limits=ProcessLimits(timeout_s=1))
        assert False, "应抛 ProcessTimeout"
    except ProcessTimeout:
        pass

def test_output_truncation():
    limits = ProcessLimits(max_output_bytes=1024)
    r = run_command(
        ["python3", "-c", "print('x' * (2 * 1024 * 1024))"], cwd="/tmp", env=None, limits=limits
    )
    assert len(r.stdout) <= 1024

def test_stderr_truncation():
    limits = ProcessLimits(max_output_bytes=1024)
    r = run_command(
        ["python3", "-c", "import sys; print('x' * (2 * 1024 * 1024), file=sys.stderr)"],
        cwd="/tmp", env=None, limits=limits,
    )
    assert len(r.stderr) <= 1024
